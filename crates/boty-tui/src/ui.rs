use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph, Wrap};
use ratatui::Frame;

use crate::app::{AppState, MeterSnapshot, SessionStatus, ToolStatus, TranscriptItem};

const SPINNER_FRAMES: &[&str] = &["|", "/", "-", "\\"];

pub fn render(frame: &mut Frame, app: &mut AppState) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Min(5),
            Constraint::Length(1),
            Constraint::Length(3),
        ])
        .split(frame.area());

    render_header(frame, chunks[0], app);
    render_transcript(frame, chunks[1], app);
    render_meter(frame, chunks[2], app);
    render_input(frame, chunks[3], app);
}

fn render_header(frame: &mut Frame, area: Rect, app: &AppState) {
    let short_session = if app.session_id.len() > 8 {
        &app.session_id[..8]
    } else {
        &app.session_id
    };

    let (status_label, status_color) = match app.status {
        SessionStatus::Idle => ("IDLE", Color::Green),
        SessionStatus::Running => {
            let spinner = SPINNER_FRAMES[(app.tick as usize) % SPINNER_FRAMES.len()];
            return render_header_line(
                frame,
                area,
                app,
                short_session,
                &format!("RUNNING {spinner}"),
                Color::Yellow,
            );
        }
        SessionStatus::Cancelling => ("CANCELLING", Color::Magenta),
        SessionStatus::Error => ("ERROR", Color::Red),
    };

    render_header_line(frame, area, app, short_session, status_label, status_color);
}

fn render_header_line(
    frame: &mut Frame,
    area: Rect,
    app: &AppState,
    short_session: &str,
    status_label: &str,
    status_color: Color,
) {
    let conn = if app.stream_connected {
        Span::styled("SSE:connected", Style::default().fg(Color::Green))
    } else {
        Span::styled("SSE:disconnected", Style::default().fg(Color::Red))
    };

    let line = Line::from(vec![
        Span::styled(
            " boty-tui ",
            Style::default()
                .fg(Color::Black)
                .bg(Color::Cyan)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(" "),
        Span::styled(&app.gateway_url, Style::default().fg(Color::Gray)),
        Span::raw("  session:"),
        Span::styled(short_session, Style::default().fg(Color::White)),
        Span::raw("  "),
        conn,
        Span::raw("  "),
        Span::styled(
            format!("[{status_label}]"),
            Style::default()
                .fg(status_color)
                .add_modifier(Modifier::BOLD),
        ),
    ]);

    frame.render_widget(
        Paragraph::new(line).style(Style::default().bg(Color::DarkGray)),
        area,
    );
}

fn render_transcript(frame: &mut Frame, area: Rect, app: &mut AppState) {
    let lines = build_transcript_lines(app);

    let title = if app.auto_scroll {
        " Transcript "
    } else {
        " Transcript [scrolled - PgDn for latest] "
    };

    let block = Block::default().borders(Borders::ALL).title(title);
    let inner = block.inner(area);

    let total_lines = wrapped_line_count(&lines, inner.width);

    let paragraph = Paragraph::new(lines)
        .block(block)
        .wrap(Wrap { trim: false });
    let viewport_height = inner.height;
    let max_scroll = total_lines.saturating_sub(viewport_height);

    app.last_viewport_height = viewport_height;
    app.last_max_scroll = max_scroll;

    if app.auto_scroll || app.scroll_offset > max_scroll {
        app.scroll_offset = max_scroll;
    }

    frame.render_widget(paragraph.scroll((app.scroll_offset, 0)), area);
}

fn wrapped_line_count(lines: &[Line<'_>], width: u16) -> u16 {
    if width == 0 {
        return 0;
    }
    let w = width as usize;
    let total: usize = lines
        .iter()
        .map(|line| {
            let lw = line.width();
            if lw == 0 {
                1
            } else {
                lw.div_ceil(w)
            }
        })
        .sum();
    total.min(u16::MAX as usize) as u16
}

pub fn build_transcript_lines(app: &AppState) -> Vec<Line<'static>> {
    if app.items.is_empty() {
        return vec![Line::from(Span::styled(
            "Connected to cloud gateway. Type a prompt below and press Enter.",
            Style::default().fg(Color::DarkGray),
        ))];
    }

    let mut lines: Vec<Line<'static>> = Vec::new();

    for item in &app.items {
        match item {
            TranscriptItem::UserMessage(msg) => {
                if !lines.is_empty() {
                    lines.push(Line::default());
                }
                for (idx, part) in msg.lines().enumerate() {
                    let prefix = if idx == 0 { "> " } else { "  " };
                    lines.push(Line::from(vec![
                        Span::styled(
                            prefix.to_string(),
                            Style::default()
                                .fg(Color::Cyan)
                                .add_modifier(Modifier::BOLD),
                        ),
                        Span::styled(
                            part.to_string(),
                            Style::default()
                                .fg(Color::White)
                                .add_modifier(Modifier::BOLD),
                        ),
                    ]));
                }
            }
            TranscriptItem::AssistantText { text, .. } => {
                if !lines.is_empty() {
                    lines.push(Line::default());
                }
                for part in text.split('\n') {
                    lines.push(Line::from(Span::raw(part.to_string())));
                }
            }
            TranscriptItem::ToolBlock {
                tool,
                command,
                output,
                status,
                ..
            } => {
                lines.push(Line::default());
                let (badge, badge_color) = match status {
                    ToolStatus::Running => ("running...".to_string(), Color::Yellow),
                    ToolStatus::Finished {
                        exit_code,
                        timed_out,
                        cancelled,
                        duration_ms,
                        ..
                    } => {
                        if *cancelled {
                            (format!("cancelled, {duration_ms}ms"), Color::Magenta)
                        } else if *timed_out {
                            (format!("timed out, {duration_ms}ms"), Color::Red)
                        } else {
                            let code = exit_code.unwrap_or(-1);
                            let color = if code == 0 { Color::Green } else { Color::Red };
                            (format!("exit {code}, {duration_ms}ms"), color)
                        }
                    }
                };

                lines.push(Line::from(vec![
                    Span::styled(
                        format!("[{tool}] "),
                        Style::default()
                            .fg(Color::Blue)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(format!("$ {command} "), Style::default().fg(Color::Yellow)),
                    Span::styled(format!("({badge})"), Style::default().fg(badge_color)),
                ]));

                for chunk in output {
                    let style = if chunk.stream == "stderr" {
                        Style::default().fg(Color::LightRed)
                    } else {
                        Style::default().fg(Color::Gray)
                    };
                    for part in chunk.text.lines() {
                        lines.push(Line::from(vec![
                            Span::styled("  | ", Style::default().fg(Color::DarkGray)),
                            Span::styled(part.to_string(), style),
                        ]));
                    }
                }

                if let ToolStatus::Finished {
                    truncated,
                    output_path,
                    ..
                } = status
                {
                    if *truncated {
                        let note = match output_path {
                            Some(p) => format!("  [output truncated; full log: {p}]"),
                            None => "  [output truncated]".to_string(),
                        };
                        lines.push(Line::from(Span::styled(
                            note,
                            Style::default().fg(Color::DarkGray),
                        )));
                    }
                }
            }
            TranscriptItem::TranscriptEdited {
                turn,
                message_count,
                reverted,
                reason,
                ..
            } => {
                let (label, color) = if *reverted {
                    ("transcript edit reverted", Color::Yellow)
                } else {
                    ("transcript edited", Color::Cyan)
                };
                let detail = match reason {
                    Some(r) if !r.is_empty() => {
                        format!("[{label} · turn {turn} · {message_count} msgs · {r}]")
                    }
                    _ => format!("[{label} · turn {turn} · {message_count} msgs]"),
                };
                lines.push(Line::from(Span::styled(detail, Style::default().fg(color))));
            }
            TranscriptItem::TurnDone {
                stop_reason,
                turns,
                total_cost_usd,
                ..
            } => {
                lines.push(Line::default());
                lines.push(Line::from(Span::styled(
                    format!("[done · {stop_reason} · {turns} turn(s) · ${total_cost_usd:.4}]"),
                    Style::default()
                        .fg(Color::Green)
                        .add_modifier(Modifier::BOLD),
                )));
            }
            TranscriptItem::ErrorNotice(msg) => {
                lines.push(Line::default());
                lines.push(Line::from(Span::styled(
                    format!("[error] {msg}"),
                    Style::default().fg(Color::Red).add_modifier(Modifier::BOLD),
                )));
            }
        }
    }

    lines
}

fn render_meter(frame: &mut Frame, area: Rect, app: &AppState) {
    let text = match &app.meter {
        Some(m) => format_meter_bar(m),
        None => " turn 0 | ctx 0 | in 0 (cached 0) out 0 | $0.0000 | 0.0s".to_string(),
    };

    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            text,
            Style::default().fg(Color::Cyan),
        ))),
        area,
    );
}

pub fn format_meter_bar(m: &MeterSnapshot) -> String {
    let ctx = match m.context_window {
        Some(win) => format!("{}/{}", m.context_tokens, win),
        None => format!("{}", m.context_tokens),
    };
    format!(
        " turn {} | ctx {} | in {} (cached {}) out {} | ${:.4} | {:.1}s",
        m.turn, ctx, m.input_tokens, m.cached_tokens, m.output_tokens, m.cost_usd, m.elapsed_s
    )
}

fn render_input(frame: &mut Frame, area: Rect, app: &AppState) {
    let title = if app.is_busy() {
        " Prompt (turn active · Ctrl+C: cancel · PgUp/PgDn: scroll) "
    } else {
        " Prompt (Enter: send · Ctrl+C: quit · PgUp/PgDn: scroll) "
    };

    let border_style = if app.is_busy() {
        Style::default().fg(Color::Yellow)
    } else {
        Style::default().fg(Color::Cyan)
    };

    let display_text = if app.input.is_empty() && app.is_busy() {
        Line::from(Span::styled(
            "Waiting for cloud agent turn to finish...",
            Style::default().fg(Color::DarkGray),
        ))
    } else {
        Line::from(app.input.as_str())
    };

    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(border_style)
        .title(title);

    let inner = block.inner(area);
    frame.render_widget(Paragraph::new(display_text).block(block), area);

    if !app.is_busy() && inner.width > 0 && inner.height > 0 {
        let cursor_x = inner
            .x
            .saturating_add((app.cursor_pos as u16).min(inner.width.saturating_sub(1)));
        frame.set_cursor_position((cursor_x, inner.y));
    }
}
