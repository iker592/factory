use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

pub const MIN_TIMEOUT_S: u64 = 1;
pub const MAX_TIMEOUT_S: u64 = 86_400;

#[derive(Debug, Clone)]
pub struct BashRequest {
    pub call_id: String,
    pub turn: u32,
    pub command: String,
    pub timeout_s: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct BashResult {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
    pub output_path: Option<PathBuf>,
    pub duration_ms: u64,
    pub formatted_output: String,
    pub stdout: String,
    pub stderr: String,
}

pub fn clamp_timeout_s(timeout_s: Option<u64>, default_timeout_s: u64) -> u64 {
    timeout_s
        .unwrap_or(default_timeout_s)
        .clamp(MIN_TIMEOUT_S, MAX_TIMEOUT_S)
}

pub async fn run_bash<F>(
    req: BashRequest,
    workdir: &Path,
    session_dir: &Path,
    default_timeout_s: u64,
    max_output_bytes: usize,
    cancel: CancellationToken,
    on_output: F,
) -> std::io::Result<BashResult>
where
    F: Fn(&str, &str) + Send + Sync + 'static,
{
    let timeout_s = clamp_timeout_s(req.timeout_s, default_timeout_s);
    let started = Instant::now();

    let mut cmd = Command::new("bash");
    cmd.arg("-c")
        .arg(&req.command)
        .current_dir(workdir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        // SAFETY: `setsid()` is async-signal-safe and runs in the forked child
        // process before `exec`, creating a new session and process group with
        // `pgid == pid` so timeouts/cancels can kill the entire process tree.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    let mut child = cmd.spawn()?;
    let pid = child.id();

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stdout_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let stderr_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let on_output = Arc::new(on_output);

    let stdout_handle = {
        let buf = Arc::clone(&stdout_buf);
        let cb = Arc::clone(&on_output);
        tokio::spawn(async move {
            if let Some(mut reader) = stdout {
                let mut chunk = [0u8; 4096];
                while let Ok(n) = reader.read(&mut chunk).await {
                    if n == 0 {
                        break;
                    }
                    let slice = &chunk[..n];
                    buf.lock().await.extend_from_slice(slice);
                    let text = String::from_utf8_lossy(slice);
                    cb("stdout", &text);
                }
            }
        })
    };

    let stderr_handle = {
        let buf = Arc::clone(&stderr_buf);
        let cb = Arc::clone(&on_output);
        tokio::spawn(async move {
            if let Some(mut reader) = stderr {
                let mut chunk = [0u8; 4096];
                while let Ok(n) = reader.read(&mut chunk).await {
                    if n == 0 {
                        break;
                    }
                    let slice = &chunk[..n];
                    buf.lock().await.extend_from_slice(slice);
                    let text = String::from_utf8_lossy(slice);
                    cb("stderr", &text);
                }
            }
        })
    };

    let mut timed_out = false;
    let mut cancelled = false;
    let mut exit_code = None;

    tokio::select! {
        status_res = child.wait() => {
            if let Ok(status) = status_res {
                exit_code = status.code();
            }
        }
        _ = tokio::time::sleep(Duration::from_secs(timeout_s)) => {
            timed_out = true;
            kill_process_group(pid, &mut child).await;
        }
        _ = cancel.cancelled() => {
            cancelled = true;
            kill_process_group(pid, &mut child).await;
        }
    }

    // Drain any remaining buffered pipe output briefly without hanging if a
    // detached background job inherited an unredirected file descriptor.
    let drain_window = Duration::from_millis(100);
    if tokio::time::timeout(drain_window, stdout_handle)
        .await
        .is_err()
    {
        // Handle was dropped/detached; pipe read won't block foreground return.
    }
    if tokio::time::timeout(drain_window, stderr_handle)
        .await
        .is_err()
    {
        // Same for stderr.
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    let stdout_bytes = stdout_buf.lock().await.clone();
    let stderr_bytes = stderr_buf.lock().await.clone();

    let raw_combined = combine_streams(&stdout_bytes, &stderr_bytes);

    let outputs_dir = session_dir.join("log").join("outputs");
    std::fs::create_dir_all(&outputs_dir)?;
    let safe_id: String = req
        .call_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let output_file = outputs_dir.join(format!("turn_{:04}_{}.log", req.turn, safe_id));

    let (body, truncated, output_path) = if raw_combined.len() > max_output_bytes {
        std::fs::write(&output_file, raw_combined.as_bytes())?;
        let truncated_text = middle_truncate(&raw_combined, max_output_bytes, &output_file);
        (truncated_text, true, Some(output_file))
    } else if !raw_combined.is_empty() {
        std::fs::write(&output_file, raw_combined.as_bytes())?;
        (raw_combined, false, Some(output_file))
    } else {
        (String::new(), false, None)
    };

    let status_header = if timed_out {
        format!("[bash] timed out after {timeout_s}s (process group killed)")
    } else if cancelled {
        "[bash] cancelled (process group killed)".to_string()
    } else {
        match exit_code {
            Some(code) => format!("[bash] exit_code={code}"),
            None => "[bash] terminated by signal".to_string(),
        }
    };

    let formatted_output = if body.is_empty() {
        status_header
    } else {
        format!("{status_header}\n{body}")
    };

    Ok(BashResult {
        exit_code,
        timed_out,
        cancelled,
        truncated,
        output_path,
        duration_ms,
        formatted_output,
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
    })
}

fn combine_streams(stdout: &[u8], stderr: &[u8]) -> String {
    let out = String::from_utf8_lossy(stdout);
    let err = String::from_utf8_lossy(stderr);
    match (out.is_empty(), err.is_empty()) {
        (true, true) => String::new(),
        (false, true) => out.into_owned(),
        (true, false) => format!("[stderr]\n{err}"),
        (false, false) => format!("{out}\n[stderr]\n{err}"),
    }
}

pub fn middle_truncate(input: &str, max_bytes: usize, saved_path: &Path) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let half = max_bytes / 2;
    let head_end = floor_char_boundary(input, half);
    let tail_start = ceil_char_boundary(input, input.len().saturating_sub(half));
    let omitted = tail_start.saturating_sub(head_end);
    format!(
        "{}\n\n... [truncated {omitted} bytes; full output saved to {}] ...\n\n{}",
        &input[..head_end],
        saved_path.display(),
        &input[tail_start..]
    )
}

fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

#[cfg(unix)]
async fn kill_process_group(pid: Option<u32>, child: &mut tokio::process::Child) {
    if let Some(pid) = pid {
        let pgid = pid as libc::pid_t;
        // SAFETY: `pgid` is the child's session/process group ID created via `setsid`.
        unsafe {
            libc::killpg(pgid, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_millis(150);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                // Direct child exited; still send SIGKILL to the process group
                // so any lingering grandchild processes are guaranteed killed.
                unsafe {
                    libc::killpg(pgid, libc::SIGKILL);
                }
                return;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        unsafe {
            libc::killpg(pgid, libc::SIGKILL);
        }
    } else {
        let _ = child.kill().await;
    }
    // Reap the direct child to prevent zombies.
    let _ = child.wait().await;
}

#[cfg(not(unix))]
async fn kill_process_group(_pid: Option<u32>, child: &mut tokio::process::Child) {
    let _ = child.kill().await;
    let _ = child.wait().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_timeout_enforces_bounds() {
        assert_eq!(clamp_timeout_s(None, 120), 120);
        assert_eq!(clamp_timeout_s(Some(0), 120), 1);
        assert_eq!(clamp_timeout_s(Some(500_000), 120), 86_400);
        assert_eq!(clamp_timeout_s(Some(45), 120), 45);
    }

    #[test]
    fn middle_truncation_preserves_head_tail_and_utf8() {
        let text = "hello-😀-".repeat(500);
        let path = Path::new("/tmp/out.log");
        let truncated = middle_truncate(&text, 200, path);
        assert!(truncated.starts_with("hello-"));
        assert!(truncated.contains("full output saved to /tmp/out.log"));
        assert!(truncated.ends_with("hello-😀-"));
    }
}
