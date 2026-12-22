use std::io::{self, Stdout};
use std::time::Duration;

use crossterm::event::{
    Event as CrosstermEvent, EventStream as CrosstermEventStream, KeyCode, KeyEvent, KeyEventKind,
    KeyModifiers,
};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use futures_util::StreamExt;
use ratatui::backend::CrosstermBackend;
use ratatui::Terminal;
use thiserror::Error;
use tokio::sync::mpsc;

use crate::app::{AppState, SessionStatus};
use crate::client::{ClientError, GatewayClient};
use crate::ui;

#[derive(Debug, Error)]
pub enum TuiError {
    #[error(transparent)]
    Client(#[from] ClientError),
    #[error("terminal i/o error: {0}")]
    Io(#[from] io::Error),
}

enum ActionResult {
    SubmitErr(String),
    CancelErr(String),
}

struct TerminalGuard {
    terminal: Terminal<CrosstermBackend<Stdout>>,
}

impl TerminalGuard {
    fn enter() -> io::Result<Self> {
        enable_raw_mode()?;
        let mut stdout = io::stdout();
        if let Err(err) = execute!(stdout, EnterAlternateScreen) {
            let _ = disable_raw_mode();
            return Err(err);
        }
        let backend = CrosstermBackend::new(stdout);
        match Terminal::new(backend) {
            Ok(terminal) => Ok(Self { terminal }),
            Err(err) => {
                let _ = disable_raw_mode();
                let _ = execute!(io::stdout(), LeaveAlternateScreen);
                Err(err)
            }
        }
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let _ = disable_raw_mode();
        let _ = execute!(self.terminal.backend_mut(), LeaveAlternateScreen);
        let _ = self.terminal.show_cursor();
    }
}

pub async fn run_tui(client: GatewayClient, initial_task: Option<String>) -> Result<(), TuiError> {
    let session = client.create_session(None).await?;
    let mut sse_stream = client.connect_stream(&session).await?;

    let mut app = AppState::new(client.base_url().to_string(), session.session_id.clone());
    app.stream_connected = true;

    let (action_tx, mut action_rx) = mpsc::unbounded_channel::<ActionResult>();

    if let Some(task) = initial_task.filter(|t| !t.trim().is_empty()) {
        app.push_user_message(task.clone());
        spawn_submit(
            client.clone(),
            session.session_id.clone(),
            task,
            action_tx.clone(),
        );
    }

    let mut guard = TerminalGuard::enter()?;
    let mut term_events = CrosstermEventStream::new();
    let mut tick_interval = tokio::time::interval(Duration::from_millis(120));

    loop {
        guard.terminal.draw(|frame| ui::render(frame, &mut app))?;

        tokio::select! {
            _ = tick_interval.tick() => {
                if app.is_busy() {
                    app.tick = app.tick.wrapping_add(1);
                }
            }
            maybe_term = term_events.next() => {
                match maybe_term {
                    Some(Ok(CrosstermEvent::Key(key))) if key.kind == KeyEventKind::Press => {
                        if handle_key(key, &mut app, &client, &session.session_id, &action_tx) {
                            break;
                        }
                    }
                    Some(Ok(CrosstermEvent::Resize(_, _))) => {}
                    Some(Err(err)) => return Err(TuiError::Io(err)),
                    None => break,
                    _ => {}
                }
            }
            maybe_sse = sse_stream.next(), if app.stream_connected => {
                match maybe_sse {
                    Some(Ok(event)) => app.apply_event(event),
                    Some(Err(err)) => {
                        app.stream_connected = false;
                        app.push_error(format!("stream error: {err}"));
                    }
                    None => {
                        app.stream_connected = false;
                        if app.is_busy() {
                            app.push_error("SSE stream closed by gateway".to_string());
                        }
                    }
                }
            }
            maybe_action = action_rx.recv() => {
                if let Some(result) = maybe_action {
                    match result {
                        ActionResult::SubmitErr(msg) => app.push_error(format!("submit failed: {msg}")),
                        ActionResult::CancelErr(msg) => app.push_error(format!("cancel failed: {msg}")),
                    }
                }
            }
        }
    }

    Ok(())
}

fn handle_key(
    key: KeyEvent,
    app: &mut AppState,
    client: &GatewayClient,
    session_id: &str,
    action_tx: &mpsc::UnboundedSender<ActionResult>,
) -> bool {
    if key.modifiers.contains(KeyModifiers::CONTROL) {
        match key.code {
            KeyCode::Char('c') => {
                if app.status == SessionStatus::Running {
                    app.status = SessionStatus::Cancelling;
                    spawn_cancel(client.clone(), session_id.to_string(), action_tx.clone());
                    return false;
                }
                return true;
            }
            KeyCode::Char('d') if !app.is_busy() && app.input.is_empty() => {
                return true;
            }
            KeyCode::Char('u') => {
                app.clear_input();
                return false;
            }
            KeyCode::Char('a') => {
                app.move_cursor_home();
                return false;
            }
            KeyCode::Char('e') => {
                app.move_cursor_end();
                return false;
            }
            KeyCode::Up => {
                app.scroll_up_line();
                return false;
            }
            KeyCode::Down => {
                app.scroll_down_line();
                return false;
            }
            _ => {}
        }
    }

    match key.code {
        KeyCode::PageUp => app.scroll_page_up(),
        KeyCode::PageDown => app.scroll_page_down(),
        KeyCode::Up if app.input.is_empty() => app.scroll_up_line(),
        KeyCode::Down if app.input.is_empty() => app.scroll_down_line(),
        KeyCode::Enter => {
            if !app.is_busy() {
                let prompt = app.take_input();
                if !prompt.trim().is_empty() {
                    app.push_user_message(prompt.clone());
                    spawn_submit(
                        client.clone(),
                        session_id.to_string(),
                        prompt,
                        action_tx.clone(),
                    );
                }
            }
        }
        KeyCode::Backspace => {
            if !app.is_busy() {
                app.backspace();
            }
        }
        KeyCode::Delete => {
            if !app.is_busy() {
                app.delete_char();
            }
        }
        KeyCode::Left => app.move_cursor_left(),
        KeyCode::Right => app.move_cursor_right(),
        KeyCode::Home => app.move_cursor_home(),
        KeyCode::End => app.move_cursor_end(),
        KeyCode::Char(c) if !app.is_busy() => app.insert_char(c),
        _ => {}
    }

    false
}

fn spawn_submit(
    client: GatewayClient,
    session_id: String,
    prompt: String,
    action_tx: mpsc::UnboundedSender<ActionResult>,
) {
    tokio::spawn(async move {
        if let Err(err) = client.submit_message(&session_id, &prompt).await {
            let _ = action_tx.send(ActionResult::SubmitErr(err.to_string()));
        }
    });
}

fn spawn_cancel(
    client: GatewayClient,
    session_id: String,
    action_tx: mpsc::UnboundedSender<ActionResult>,
) {
    tokio::spawn(async move {
        if let Err(err) = client.cancel_session(&session_id).await {
            let _ = action_tx.send(ActionResult::CancelErr(err.to_string()));
        }
    });
}
