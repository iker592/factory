use std::collections::VecDeque;
use std::pin::Pin;

use futures_util::{stream, Stream, StreamExt};
use reqwest::header::{ACCEPT, AUTHORIZATION};
use reqwest::{Client, RequestBuilder, StatusCode};
use thiserror::Error;

use crate::events::{
    ActionResponse, CreateSessionResponse, SseParser, StreamEvent, SubmitMessageRequest,
};

#[derive(Debug, Error)]
pub enum ClientError {
    #[error("http request failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("gateway returned HTTP {status}: {body}")]
    GatewayStatus { status: StatusCode, body: String },
    #[error("failed to decode SSE event payload: {source} (payload: {payload})")]
    DecodeEvent {
        payload: String,
        #[source]
        source: serde_json::Error,
    },
}

pub type EventStream = Pin<Box<dyn Stream<Item = Result<StreamEvent, ClientError>> + Send>>;

#[derive(Debug, Clone)]
pub struct GatewayClient {
    base_url: String,
    auth_token: Option<String>,
    http: Client,
}

impl GatewayClient {
    pub fn new(base_url: impl Into<String>, auth_token: Option<String>) -> Self {
        let base_url = base_url.into().trim().trim_end_matches('/').to_string();
        let auth_token = auth_token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        Self {
            base_url,
            auth_token,
            http: Client::new(),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn resolve_stream_url(&self, session: &CreateSessionResponse) -> String {
        let raw = session.stream_url.trim();
        if raw.starts_with("http://") || raw.starts_with("https://") {
            return raw.to_string();
        }
        if raw.starts_with('/') {
            return format!("{}{}", self.base_url, raw);
        }
        format!(
            "{}/api/sessions/{}/stream?ticket={}",
            self.base_url, session.session_id, session.ticket
        )
    }

    fn apply_auth(&self, req: RequestBuilder) -> RequestBuilder {
        if let Some(token) = &self.auth_token {
            req.header(AUTHORIZATION, format!("Bearer {token}"))
        } else {
            req
        }
    }

    pub async fn create_session(
        &self,
        body: Option<serde_json::Value>,
    ) -> Result<CreateSessionResponse, ClientError> {
        let url = format!("{}/api/sessions", self.base_url);
        let payload = body.unwrap_or_else(|| serde_json::json!({}));
        let resp = self
            .apply_auth(self.http.post(&url).json(&payload))
            .send()
            .await?;

        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(ClientError::GatewayStatus { status, body });
        }

        Ok(resp.json::<CreateSessionResponse>().await?)
    }

    pub async fn submit_message(
        &self,
        session_id: &str,
        content: &str,
    ) -> Result<ActionResponse, ClientError> {
        let url = format!("{}/api/sessions/{session_id}/messages", self.base_url);
        let req = SubmitMessageRequest {
            content: content.to_string(),
        };
        let resp = self
            .apply_auth(self.http.post(&url).json(&req))
            .send()
            .await?;

        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(ClientError::GatewayStatus { status, body });
        }

        Ok(resp.json::<ActionResponse>().await?)
    }

    pub async fn cancel_session(&self, session_id: &str) -> Result<ActionResponse, ClientError> {
        let url = format!("{}/api/sessions/{session_id}/cancel", self.base_url);
        let resp = self.apply_auth(self.http.post(&url)).send().await?;

        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(ClientError::GatewayStatus { status, body });
        }

        Ok(resp.json::<ActionResponse>().await?)
    }

    pub async fn connect_stream(
        &self,
        session: &CreateSessionResponse,
    ) -> Result<EventStream, ClientError> {
        let url = self.resolve_stream_url(session);
        let resp = self
            .apply_auth(self.http.get(&url).header(ACCEPT, "text/event-stream"))
            .send()
            .await?;

        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(ClientError::GatewayStatus { status, body });
        }

        struct UnfoldState<S> {
            bytes_stream: S,
            parser: SseParser,
            pending: VecDeque<String>,
            eof: bool,
        }

        let state = UnfoldState {
            bytes_stream: resp.bytes_stream(),
            parser: SseParser::new(),
            pending: VecDeque::new(),
            eof: false,
        };

        let event_stream = stream::unfold(state, |mut st| async move {
            loop {
                if let Some(payload) = st.pending.pop_front() {
                    let parsed = serde_json::from_str::<StreamEvent>(&payload).map_err(|source| {
                        ClientError::DecodeEvent {
                            payload: payload.clone(),
                            source,
                        }
                    });
                    return Some((parsed, st));
                }

                if st.eof {
                    return None;
                }

                match st.bytes_stream.next().await {
                    Some(Ok(chunk)) => {
                        for ev in st.parser.push_bytes(&chunk) {
                            st.pending.push_back(ev);
                        }
                    }
                    Some(Err(err)) => {
                        st.eof = true;
                        return Some((Err(ClientError::Http(err)), st));
                    }
                    None => {
                        st.eof = true;
                        for ev in st.parser.finish() {
                            st.pending.push_back(ev);
                        }
                    }
                }
            }
        });

        Ok(Box::pin(event_stream))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_stream_url_handles_relative_and_absolute() {
        let client = GatewayClient::new("https://gw.example.com/", None);
        let rel = CreateSessionResponse {
            session_id: "s1".to_string(),
            ticket: "t1".to_string(),
            stream_url: "/api/sessions/s1/stream?ticket=t1".to_string(),
            expires_at_ms: 0,
        };
        assert_eq!(
            client.resolve_stream_url(&rel),
            "https://gw.example.com/api/sessions/s1/stream?ticket=t1"
        );

        let abs = CreateSessionResponse {
            stream_url: "https://other.example.com/stream?ticket=t1".to_string(),
            ..rel.clone()
        };
        assert_eq!(
            client.resolve_stream_url(&abs),
            "https://other.example.com/stream?ticket=t1"
        );

        let empty = CreateSessionResponse {
            stream_url: String::new(),
            ..rel
        };
        assert_eq!(
            client.resolve_stream_url(&empty),
            "https://gw.example.com/api/sessions/s1/stream?ticket=t1"
        );
    }
}
