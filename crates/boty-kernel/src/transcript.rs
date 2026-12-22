use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCallFunction {
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ToolCallFunction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl Message {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: "system".to_string(),
            content: Some(content.into()),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: "user".to_string(),
            content: Some(content.into()),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        }
    }

    pub fn assistant(content: Option<String>, tool_calls: Option<Vec<ToolCall>>) -> Self {
        Self {
            role: "assistant".to_string(),
            content,
            tool_calls: tool_calls.filter(|v| !v.is_empty()),
            tool_call_id: None,
            name: None,
        }
    }

    pub fn tool(tool_call_id: impl Into<String>, name: impl Into<String>, content: String) -> Self {
        Self {
            role: "tool".to_string(),
            content: Some(content),
            tool_calls: None,
            tool_call_id: Some(tool_call_id.into()),
            name: Some(name.into()),
        }
    }
}

#[derive(Debug, Error)]
pub enum TranscriptError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization/deserialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid transcript: {0}")]
    Validation(String),
}

#[derive(Debug, Clone)]
pub enum SyncOutcome {
    Unchanged,
    Adopted {
        previous_sha256: String,
        new_sha256: String,
        message_count: usize,
    },
    RevertedInvalid {
        previous_sha256: String,
        bad_sha256: String,
        reason: String,
    },
}

pub struct TranscriptStore {
    transcript_path: PathBuf,
    last_good_path: PathBuf,
    sha256_path: PathBuf,
    last_known_sha256: String,
}

impl TranscriptStore {
    pub fn new(session_dir: &Path) -> Result<Self, TranscriptError> {
        let state_dir = session_dir.join(".state");
        std::fs::create_dir_all(&state_dir)?;
        let transcript_path = session_dir.join("transcript.json");
        let last_good_path = state_dir.join("transcript.last_good.json");
        let sha256_path = state_dir.join("transcript.sha256");

        let last_known_sha256 = if sha256_path.exists() {
            std::fs::read_to_string(&sha256_path)?.trim().to_string()
        } else {
            String::new()
        };

        Ok(Self {
            transcript_path,
            last_good_path,
            sha256_path,
            last_known_sha256,
        })
    }

    pub fn transcript_path(&self) -> &Path {
        &self.transcript_path
    }

    pub fn last_good_path(&self) -> &Path {
        &self.last_good_path
    }

    pub fn last_known_sha256(&self) -> &str {
        &self.last_known_sha256
    }

    pub fn load_existing(&mut self) -> Result<Option<Vec<Message>>, TranscriptError> {
        if !self.transcript_path.exists() {
            return Ok(None);
        }
        let bytes = std::fs::read(&self.transcript_path)?;
        let messages: Vec<Message> = serde_json::from_slice(&bytes)?;
        validate_messages(&messages)?;
        let digest = sha256_hex(&bytes);
        self.last_known_sha256 = digest.clone();
        std::fs::write(&self.sha256_path, &digest)?;
        if !self.last_good_path.exists() {
            std::fs::write(&self.last_good_path, &bytes)?;
        }
        Ok(Some(messages))
    }

    /// Persist transcript and also snapshot `.state/transcript.last_good.json`.
    pub fn persist_good(&mut self, messages: &[Message]) -> Result<String, TranscriptError> {
        let bytes = serde_json::to_vec_pretty(messages)?;
        let digest = sha256_hex(&bytes);
        std::fs::write(&self.transcript_path, &bytes)?;
        std::fs::write(&self.last_good_path, &bytes)?;
        std::fs::write(&self.sha256_path, &digest)?;
        self.last_known_sha256 = digest.clone();
        Ok(digest)
    }

    /// Snapshot only `.state/transcript.last_good.json` without overwriting a
    /// model-edited `transcript.json` on disk.
    pub fn persist_last_good_only(&self, messages: &[Message]) -> Result<(), TranscriptError> {
        let bytes = serde_json::to_vec_pretty(messages)?;
        std::fs::write(&self.last_good_path, &bytes)?;
        Ok(())
    }

    /// Returns true if `transcript.json` on disk differs from `last_known_sha256`.
    pub fn is_disk_modified(&self) -> Result<bool, TranscriptError> {
        if !self.transcript_path.exists() {
            return Ok(false);
        }
        let bytes = std::fs::read(&self.transcript_path)?;
        Ok(sha256_hex(&bytes) != self.last_known_sha256)
    }

    /// Check whether `transcript.json` was edited on disk since last persist.
    /// If edited and valid, adopts the new messages without yet overwriting
    /// `transcript.last_good.json` (which is only updated after provider acceptance).
    /// If edited and invalid, reverts `transcript.json` from `transcript.last_good.json`.
    pub fn sync_before_llm_call(
        &mut self,
        messages: &mut Vec<Message>,
    ) -> Result<SyncOutcome, TranscriptError> {
        if !self.transcript_path.exists() {
            return Ok(SyncOutcome::Unchanged);
        }

        let bytes = std::fs::read(&self.transcript_path)?;
        let current_sha = sha256_hex(&bytes);
        if current_sha == self.last_known_sha256 {
            return Ok(SyncOutcome::Unchanged);
        }

        let previous_sha256 = self.last_known_sha256.clone();

        match parse_and_validate(&bytes) {
            Ok(edited) => {
                let message_count = edited.len();
                *messages = edited;
                self.last_known_sha256 = current_sha.clone();
                std::fs::write(&self.sha256_path, &current_sha)?;
                Ok(SyncOutcome::Adopted {
                    previous_sha256,
                    new_sha256: current_sha,
                    message_count,
                })
            }
            Err(err) => {
                let reason = err.to_string();
                let restored = self.revert_to_last_good()?;
                *messages = restored;
                Ok(SyncOutcome::RevertedInvalid {
                    previous_sha256,
                    bad_sha256: current_sha,
                    reason,
                })
            }
        }
    }

    /// Revert `transcript.json` from `.state/transcript.last_good.json` and return
    /// the restored message list.
    pub fn revert_to_last_good(&mut self) -> Result<Vec<Message>, TranscriptError> {
        let bytes = std::fs::read(&self.last_good_path)?;
        let messages: Vec<Message> = serde_json::from_slice(&bytes)?;
        let digest = sha256_hex(&bytes);
        std::fs::write(&self.transcript_path, &bytes)?;
        std::fs::write(&self.sha256_path, &digest)?;
        self.last_known_sha256 = digest;
        Ok(messages)
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn parse_and_validate(bytes: &[u8]) -> Result<Vec<Message>, TranscriptError> {
    let messages: Vec<Message> = serde_json::from_slice(bytes)?;
    validate_messages(&messages)?;
    Ok(messages)
}

fn validate_messages(messages: &[Message]) -> Result<(), TranscriptError> {
    if messages.is_empty() {
        return Err(TranscriptError::Validation(
            "transcript must contain at least one message".to_string(),
        ));
    }
    for (idx, msg) in messages.iter().enumerate() {
        match msg.role.as_str() {
            "system" | "user" | "assistant" | "tool" => {}
            other => {
                return Err(TranscriptError::Validation(format!(
                    "message[{idx}] has invalid role '{other}'"
                )));
            }
        }
        if msg.role == "tool" && msg.tool_call_id.as_deref().unwrap_or("").is_empty() {
            return Err(TranscriptError::Validation(format!(
                "message[{idx}] has role 'tool' without tool_call_id"
            )));
        }
    }
    Ok(())
}
