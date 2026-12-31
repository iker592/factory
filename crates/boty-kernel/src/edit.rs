//! Cheap edit tool: exact single-match search-and-replace, create-file and
//! unified-diff apply, confined to the workspace directory.

use std::fmt;
use std::path::{Component, Path, PathBuf};

/// The three argument shapes the edit tool accepts, spelled out in every
/// argument error so a caller can fix the call without guessing.
pub const VALID_ARGUMENT_SHAPES: &str = "valid shapes: replace {path, old_string, new_string}; \
     create {path, create: true, content}; unified diff {diff}";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditError {
    PathEscape(String),
    MissingFile(String),
    NoMatch(String),
    MultipleMatches { path: String, count: usize },
    InvalidArgs(String),
    Io(String),
}

impl fmt::Display for EditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EditError::PathEscape(p) => write!(f, "path escapes the workspace: {p}"),
            EditError::MissingFile(p) => write!(f, "file does not exist: {p}"),
            EditError::NoMatch(p) => write!(f, "old_string not found in {p}"),
            EditError::MultipleMatches { path, count } => {
                write!(
                    f,
                    "old_string matched {count} times in {path}; it must match exactly once"
                )
            }
            EditError::InvalidArgs(m) => {
                write!(f, "invalid edit arguments: {m} ({VALID_ARGUMENT_SHAPES})")
            }
            EditError::Io(m) => write!(f, "I/O error: {m}"),
        }
    }
}

impl std::error::Error for EditError {}

#[derive(Debug, Clone, Default)]
pub struct EditRequest {
    pub path: String,
    pub old_string: Option<String>,
    pub new_string: Option<String>,
    pub create: bool,
    pub content: Option<String>,
    pub diff: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EditOutcome {
    pub path: PathBuf,
    pub bytes_changed: usize,
    pub created: bool,
    pub replaced: usize,
}

/// Resolve `path` inside `workdir`, refusing anything that escapes it
/// lexically (`..`, absolute paths) or through a symlink.
pub fn resolve_in_workdir(workdir: &Path, path: &str) -> Result<PathBuf, EditError> {
    if path.trim().is_empty() {
        return Err(EditError::InvalidArgs("path must not be empty".to_string()));
    }
    let root = workdir
        .canonicalize()
        .map_err(|e| EditError::Io(format!("{}: {e}", workdir.display())))?;
    let raw = Path::new(path);
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        root.join(raw)
    };

    let mut stack: Vec<Component> = Vec::new();
    for comp in joined.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if stack.pop().is_none() {
                    return Err(EditError::PathEscape(path.to_string()));
                }
            }
            other => stack.push(other),
        }
    }
    let normalized: PathBuf = stack.iter().collect();
    if !normalized.starts_with(&root) {
        return Err(EditError::PathEscape(path.to_string()));
    }

    // Symlink check: canonicalize the deepest existing ancestor (or the file
    // itself) and require it to stay inside the workspace root.
    let mut probe = normalized.clone();
    loop {
        if probe.symlink_metadata().is_ok() {
            let canon = probe
                .canonicalize()
                .map_err(|_| EditError::PathEscape(path.to_string()))?;
            if !canon.starts_with(&root) {
                return Err(EditError::PathEscape(path.to_string()));
            }
            break;
        }
        match probe.parent() {
            Some(parent) if parent != probe => probe = parent.to_path_buf(),
            _ => break,
        }
    }
    Ok(normalized)
}

/// Apply one edit request. `diff` takes precedence over `old_string`.
pub fn apply_edit(workdir: &Path, req: &EditRequest) -> Result<EditOutcome, EditError> {
    if let Some(diff) = &req.diff {
        let mut outcomes = apply_unified_diff(workdir, diff)?;
        return outcomes
            .drain(..)
            .next()
            .ok_or_else(|| EditError::InvalidArgs("diff contained no file changes".to_string()));
    }
    let target = resolve_in_workdir(workdir, &req.path)?;
    let display = req.path.clone();

    if req.create {
        if target.exists() {
            return Err(EditError::InvalidArgs(format!(
                "file already exists: {display}"
            )));
        }
        let content = req
            .content
            .clone()
            .or_else(|| req.new_string.clone())
            .unwrap_or_default();
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| EditError::Io(e.to_string()))?;
        }
        std::fs::write(&target, content.as_bytes()).map_err(|e| EditError::Io(e.to_string()))?;
        return Ok(EditOutcome {
            path: target,
            bytes_changed: content.len(),
            created: true,
            replaced: 0,
        });
    }

    let old = req.old_string.as_deref().ok_or_else(|| {
        EditError::InvalidArgs(format!(
            "old_string is required to replace text in {display}"
        ))
    })?;
    if old.is_empty() {
        return Err(EditError::InvalidArgs(format!(
            "old_string must not be empty when replacing text in {display}"
        )));
    }
    let new = req.new_string.as_deref().unwrap_or("");
    if !target.exists() {
        return Err(EditError::MissingFile(display));
    }
    let original = std::fs::read_to_string(&target).map_err(|e| EditError::Io(e.to_string()))?;
    let count = count_overlapping_matches(&original, old);
    match count {
        0 => return Err(EditError::NoMatch(display)),
        1 => {}
        n => {
            return Err(EditError::MultipleMatches {
                path: display,
                count: n,
            })
        }
    }
    let updated = original.replacen(old, new, 1);
    std::fs::write(&target, updated.as_bytes()).map_err(|e| EditError::Io(e.to_string()))?;
    Ok(EditOutcome {
        path: target,
        bytes_changed: new.len(),
        created: false,
        replaced: 1,
    })
}

/// Count every occurrence of `needle` in `haystack`, including overlapping
/// ones (`aa` in `aaa` counts twice), so ambiguous edits are rejected.
fn count_overlapping_matches(haystack: &str, needle: &str) -> usize {
    if needle.is_empty() {
        return 0;
    }
    let mut count = 0usize;
    let mut from = 0usize;
    while let Some(pos) = haystack[from..].find(needle) {
        count += 1;
        // Advance by one character so overlapping matches are also counted.
        let step = haystack[from + pos..]
            .chars()
            .next()
            .map(|c| c.len_utf8())
            .unwrap_or(1);
        from += pos + step;
        if from >= haystack.len() {
            break;
        }
    }
    count
}

/// Apply a unified diff (one or more files) inside `workdir`.
pub fn apply_unified_diff(workdir: &Path, diff: &str) -> Result<Vec<EditOutcome>, EditError> {
    // Phase 1: validate every file in the diff and compute its new contents
    // without touching the filesystem. Nothing is written unless the whole
    // diff applies cleanly.
    let mut pending: Vec<(PathBuf, String, usize)> = Vec::new();
    let lines: Vec<&str> = diff.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        if !lines[i].starts_with("--- ") {
            i += 1;
            continue;
        }
        let old_header = lines[i].trim_start_matches("--- ").trim();
        i += 1;
        if i >= lines.len() || !lines[i].starts_with("+++ ") {
            return Err(EditError::InvalidArgs(
                "unified diff is missing a +++ header".to_string(),
            ));
        }
        let new_header = lines[i].trim_start_matches("+++ ").trim();
        i += 1;
        let raw_path = strip_diff_prefix(new_header);
        if raw_path == "/dev/null" {
            return Err(EditError::InvalidArgs(
                "file deletion is not supported".to_string(),
            ));
        }
        let _ = old_header;
        let target = resolve_in_workdir(workdir, raw_path)?;
        let original = std::fs::read_to_string(&target)
            .map_err(|_| EditError::MissingFile(raw_path.to_string()))?;
        let had_trailing_newline = original.ends_with('\n');
        let mut file_lines: Vec<String> = original.lines().map(|l| l.to_string()).collect();
        let mut offset: isize = 0;

        while i < lines.len() && lines[i].starts_with("@@") {
            let (old_start, old_len, new_len) = parse_hunk_header(lines[i])?;
            i += 1;
            let mut hunk: Vec<(char, String)> = Vec::new();
            while i < lines.len() {
                let l = lines[i];
                if l.starts_with("@@") || l.starts_with("--- ") || l.starts_with("diff ") {
                    break;
                }
                let (tag, text) = match l.chars().next() {
                    Some(c @ (' ' | '-' | '+')) => (c, l[1..].to_string()),
                    Some('\\') => {
                        i += 1;
                        continue;
                    }
                    _ => break,
                };
                hunk.push((tag, text));
                i += 1;
            }
            // A hunk whose body is shorter (or longer) than its header claims
            // means the diff was truncated or is malformed: refuse it instead
            // of applying a partial change.
            let old_seen = hunk.iter().filter(|(t, _)| *t != '+').count();
            let new_seen = hunk.iter().filter(|(t, _)| *t != '-').count();
            if old_seen != old_len || new_seen != new_len {
                return Err(EditError::InvalidArgs(format!(
                    "{raw_path}: hunk at line {old_start} declares -{old_len} +{new_len} \
                     but contains -{old_seen} +{new_seen} (truncated or malformed diff)"
                )));
            }
            let start = (old_start as isize - 1 + offset).max(0) as usize;
            if start > file_lines.len() {
                return Err(EditError::InvalidArgs(format!(
                    "{raw_path}: hunk starts at line {} but the file has only {} lines",
                    start + 1,
                    file_lines.len()
                )));
            }
            let mut cursor = start;
            let mut out: Vec<String> = Vec::new();
            for (tag, text) in &hunk {
                match tag {
                    ' ' => {
                        if file_lines.get(cursor).map(|s| s.as_str()) != Some(text.as_str()) {
                            return Err(EditError::NoMatch(format!(
                                "{raw_path}: hunk context does not match at line {}",
                                cursor + 1
                            )));
                        }
                        out.push(text.clone());
                        cursor += 1;
                    }
                    '-' => {
                        if file_lines.get(cursor).map(|s| s.as_str()) != Some(text.as_str()) {
                            return Err(EditError::NoMatch(format!(
                                "{raw_path}: hunk removal does not match at line {}",
                                cursor + 1
                            )));
                        }
                        cursor += 1;
                    }
                    '+' => out.push(text.clone()),
                    _ => {}
                }
            }
            let removed = cursor - start;
            file_lines.splice(start..cursor, out.iter().cloned());
            offset += out.len() as isize - removed as isize;
        }

        let mut updated = file_lines.join("\n");
        if had_trailing_newline {
            updated.push('\n');
        }
        pending.push((target, updated, original.len()));
    }
    if pending.is_empty() {
        return Err(EditError::InvalidArgs(
            "diff contained no file changes".to_string(),
        ));
    }

    // Phase 2: every file validated, so write them all.
    let mut outcomes = Vec::with_capacity(pending.len());
    for (target, updated, original_len) in pending {
        std::fs::write(&target, updated.as_bytes()).map_err(|e| EditError::Io(e.to_string()))?;
        outcomes.push(EditOutcome {
            path: target,
            bytes_changed: updated.len().abs_diff(original_len),
            created: false,
            replaced: 1,
        });
    }
    Ok(outcomes)
}

fn strip_diff_prefix(header: &str) -> &str {
    let h = header.split('\t').next().unwrap_or(header).trim();
    h.strip_prefix("a/")
        .or_else(|| h.strip_prefix("b/"))
        .unwrap_or(h)
}

/// Parse `@@ -old_start,old_len +new_start,new_len @@` into
/// `(old_start, old_len, new_len)`.
fn parse_hunk_header(line: &str) -> Result<(usize, usize, usize), EditError> {
    let inner = line
        .trim_start_matches("@@")
        .split("@@")
        .next()
        .unwrap_or("")
        .trim();
    let mut fields = inner.split_whitespace();
    let old = fields
        .next()
        .and_then(|s| s.strip_prefix('-'))
        .ok_or_else(|| EditError::InvalidArgs(format!("bad hunk header: {line}")))?;
    let new = fields
        .next()
        .and_then(|s| s.strip_prefix('+'))
        .ok_or_else(|| EditError::InvalidArgs(format!("bad hunk header: {line}")))?;
    let (start, len) = parse_range(old, line)?;
    let (_new_start, new_len) = parse_range(new, line)?;
    Ok((start, len, new_len))
}

fn parse_range(range: &str, line: &str) -> Result<(usize, usize), EditError> {
    let mut parts = range.split(',');
    let start: usize = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| EditError::InvalidArgs(format!("bad hunk header: {line}")))?;
    let len: usize = match parts.next() {
        Some(v) => v
            .parse()
            .map_err(|_| EditError::InvalidArgs(format!("bad hunk header: {line}")))?,
        None => 1,
    };
    Ok((start, len))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workdir() -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    #[test]
    fn search_and_replace_succeeds() {
        let dir = workdir();
        std::fs::write(dir.path().join("a.txt"), "hello world\n").unwrap();
        let out = apply_edit(
            dir.path(),
            &EditRequest {
                path: "a.txt".to_string(),
                old_string: Some("world".to_string()),
                new_string: Some("boty".to_string()),
                ..Default::default()
            },
        )
        .expect("edit should succeed");
        assert_eq!(out.replaced, 1);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "hello boty\n"
        );
    }

    #[test]
    fn search_and_replace_fails_on_no_match() {
        let dir = workdir();
        std::fs::write(dir.path().join("a.txt"), "hello world\n").unwrap();
        let err = apply_edit(
            dir.path(),
            &EditRequest {
                path: "a.txt".to_string(),
                old_string: Some("nope".to_string()),
                new_string: Some("x".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, EditError::NoMatch(_)), "got {err:?}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "hello world\n"
        );
    }

    #[test]
    fn search_and_replace_fails_on_multiple_matches() {
        let dir = workdir();
        std::fs::write(dir.path().join("a.txt"), "x\nx\n").unwrap();
        let err = apply_edit(
            dir.path(),
            &EditRequest {
                path: "a.txt".to_string(),
                old_string: Some("x".to_string()),
                new_string: Some("y".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(
            matches!(err, EditError::MultipleMatches { count: 2, .. }),
            "got {err:?}"
        );
    }

    #[test]
    fn missing_file_is_reported() {
        let dir = workdir();
        let err = apply_edit(
            dir.path(),
            &EditRequest {
                path: "nope.txt".to_string(),
                old_string: Some("a".to_string()),
                new_string: Some("b".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, EditError::MissingFile(_)), "got {err:?}");
    }

    #[test]
    fn path_escape_is_refused() {
        let dir = workdir();
        let outside = dir.path().parent().unwrap().join("escape-target.txt");
        let err = apply_edit(
            dir.path(),
            &EditRequest {
                path: "../escape-target.txt".to_string(),
                old_string: Some("a".to_string()),
                new_string: Some("b".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, EditError::PathEscape(_)), "got {err:?}");
        assert!(!outside.exists());

        let abs = apply_edit(
            dir.path(),
            &EditRequest {
                path: "/etc/passwd".to_string(),
                old_string: Some("a".to_string()),
                new_string: Some("b".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(abs, EditError::PathEscape(_)), "got {abs:?}");
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_refused() {
        let dir = workdir();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "secret\n").unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
        let err = apply_edit(
            dir.path(),
            &EditRequest {
                path: "link/secret.txt".to_string(),
                old_string: Some("secret".to_string()),
                new_string: Some("pwned".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, EditError::PathEscape(_)), "got {err:?}");
        assert_eq!(
            std::fs::read_to_string(outside.path().join("secret.txt")).unwrap(),
            "secret\n"
        );
    }

    #[test]
    fn create_file_and_unified_diff_apply() {
        let dir = workdir();
        let created = apply_edit(
            dir.path(),
            &EditRequest {
                path: "new.txt".to_string(),
                create: true,
                content: Some("one\ntwo\n".to_string()),
                ..Default::default()
            },
        )
        .expect("create");
        assert!(created.created);

        let diff = "--- a/new.txt\n+++ b/new.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n";
        let outcomes = apply_unified_diff(dir.path(), diff).expect("diff");
        assert_eq!(outcomes.len(), 1);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("new.txt")).unwrap(),
            "one\nthree\n"
        );
    }

    #[test]
    fn truncated_diff_is_rejected() {
        let dir = workdir();
        std::fs::write(dir.path().join("t.txt"), "one\ntwo\nthree\n").unwrap();
        // Header claims 3 old / 3 new lines but the body stops after two.
        let diff = "--- a/t.txt\n+++ b/t.txt\n@@ -1,3 +1,3 @@\n one\n-two\n";
        let err = apply_unified_diff(dir.path(), diff).unwrap_err();
        assert!(matches!(err, EditError::InvalidArgs(_)), "got {err:?}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("t.txt")).unwrap(),
            "one\ntwo\nthree\n"
        );
    }

    #[test]
    fn insertion_past_eof_is_an_error() {
        let dir = workdir();
        std::fs::write(dir.path().join("t.txt"), "one\ntwo\n").unwrap();
        let diff = "--- a/t.txt\n+++ b/t.txt\n@@ -10,0 +11,1 @@\n+ten\n";
        let err = apply_unified_diff(dir.path(), diff).unwrap_err();
        assert!(matches!(err, EditError::InvalidArgs(_)), "got {err:?}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("t.txt")).unwrap(),
            "one\ntwo\n"
        );
    }

    #[test]
    fn multi_file_diff_is_atomic_when_second_file_fails() {
        let dir = workdir();
        std::fs::write(dir.path().join("one.txt"), "alpha\nbeta\n").unwrap();
        std::fs::write(dir.path().join("two.txt"), "gamma\ndelta\n").unwrap();
        // File one applies cleanly; file two's context does not match.
        let diff = "--- a/one.txt\n+++ b/one.txt\n@@ -1,2 +1,2 @@\n alpha\n-beta\n+ALPHA\n\
                    --- a/two.txt\n+++ b/two.txt\n@@ -1,2 +1,2 @@\n nope\n-delta\n+DELTA\n";
        let err = apply_unified_diff(dir.path(), diff).unwrap_err();
        assert!(matches!(err, EditError::NoMatch(_)), "got {err:?}");
        assert!(err.to_string().contains("two.txt"), "got {err}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("one.txt")).unwrap(),
            "alpha\nbeta\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("two.txt")).unwrap(),
            "gamma\ndelta\n"
        );
    }

    #[test]
    fn multi_file_diff_is_atomic_when_second_file_is_missing() {
        let dir = workdir();
        std::fs::write(dir.path().join("one.txt"), "alpha\nbeta\n").unwrap();
        let diff = "--- a/one.txt\n+++ b/one.txt\n@@ -1,2 +1,2 @@\n alpha\n-beta\n+ALPHA\n\
                    --- a/ghost.txt\n+++ b/ghost.txt\n@@ -1,1 +1,1 @@\n-x\n+y\n";
        let err = apply_unified_diff(dir.path(), diff).unwrap_err();
        assert!(matches!(err, EditError::MissingFile(_)), "got {err:?}");
        assert!(err.to_string().contains("ghost.txt"), "got {err}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("one.txt")).unwrap(),
            "alpha\nbeta\n"
        );
        assert!(!dir.path().join("ghost.txt").exists());
    }

    #[test]
    fn multi_file_diff_applies_all_files_when_valid() {
        let dir = workdir();
        std::fs::write(dir.path().join("one.txt"), "alpha\nbeta\n").unwrap();
        std::fs::write(dir.path().join("two.txt"), "gamma\ndelta\n").unwrap();
        let diff = "--- a/one.txt\n+++ b/one.txt\n@@ -1,2 +1,2 @@\n alpha\n-beta\n+ALPHA\n\
                    --- a/two.txt\n+++ b/two.txt\n@@ -1,2 +1,2 @@\n gamma\n-delta\n+DELTA\n";
        let outcomes = apply_unified_diff(dir.path(), diff).expect("diff");
        assert_eq!(outcomes.len(), 2);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("one.txt")).unwrap(),
            "alpha\nALPHA\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("two.txt")).unwrap(),
            "gamma\nDELTA\n"
        );
    }

    #[test]
    fn missing_old_string_error_spells_out_the_valid_argument_shapes() {
        let dir = workdir();
        std::fs::write(dir.path().join("a.txt"), "hello world\n").unwrap();
        let err = apply_edit(
            dir.path(),
            &EditRequest {
                path: "a.txt".to_string(),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, EditError::InvalidArgs(_)), "got {err:?}");
        let msg = err.to_string();
        assert!(msg.contains("old_string is required"), "got {msg}");
        // Replace shape.
        assert!(msg.contains("{path, old_string, new_string}"), "got {msg}");
        // Create shape.
        assert!(msg.contains("{path, create: true, content}"), "got {msg}");
        // Unified diff shape.
        assert!(msg.contains("{diff}"), "got {msg}");
    }

    #[test]
    fn empty_old_string_error_spells_out_the_valid_argument_shapes() {
        let dir = workdir();
        std::fs::write(dir.path().join("a.txt"), "hello world\n").unwrap();
        let err = apply_edit(
            dir.path(),
            &EditRequest {
                path: "a.txt".to_string(),
                old_string: Some(String::new()),
                new_string: Some("x".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("old_string must not be empty"), "got {msg}");
        assert!(msg.contains("{path, old_string, new_string}"), "got {msg}");
        assert!(msg.contains("{path, create: true, content}"), "got {msg}");
        assert!(msg.contains("{diff}"), "got {msg}");
    }

    #[test]
    fn overlapping_matches_count_as_multiple() {
        let dir = workdir();
        std::fs::write(dir.path().join("a.txt"), "aaa\n").unwrap();
        let err = apply_edit(
            dir.path(),
            &EditRequest {
                path: "a.txt".to_string(),
                old_string: Some("aa".to_string()),
                new_string: Some("b".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(
            matches!(err, EditError::MultipleMatches { count, .. } if count >= 2),
            "got {err:?}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "aaa\n"
        );
    }
}
