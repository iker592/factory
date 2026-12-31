use std::net::SocketAddr;
use std::path::PathBuf;

use clap::{Parser, Subcommand};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::Layer;
use uuid::Uuid;

use boty_kernel::config::RunConfig;
use boty_kernel::kernel::Kernel;
use boty_kernel::server::{self, DEFAULT_TICKET_TTL_SECS};
use boty_kernel::telemetry::Telemetry;

#[derive(Debug, Parser)]
#[command(name = "boty-kernel", version, about = "Minimalist ReAct agent kernel")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run a single-shot headless session (Harbor / GKE pod compatible).
    Run {
        /// Session state directory (transcript.json, .state/, log/).
        #[arg(long)]
        session: PathBuf,
        /// Working directory for bash tool execution.
        #[arg(long)]
        workdir: PathBuf,
        /// Path to a JSON RunConfig file or an inline JSON object string.
        #[arg(long)]
        config: String,
        /// Path to the task prompt file.
        #[arg(long)]
        task: PathBuf,
    },
    /// Run the HTTP + SSE + WebSocket session server.
    Serve {
        /// Socket address to bind, e.g. 0.0.0.0:8080. Defaults to 0.0.0.0:$PORT when PORT is set, or 127.0.0.1:8080.
        #[arg(long)]
        bind: Option<SocketAddr>,
        /// Root directory where session folders are stored.
        #[arg(long, default_value = "./sessions")]
        sessions_dir: PathBuf,
        /// Default TTL in seconds for short-lived stream tickets.
        #[arg(long, default_value_t = DEFAULT_TICKET_TTL_SECS)]
        ticket_ttl_secs: u64,
    },
}

fn load_config(raw: &str) -> Result<RunConfig, Box<dyn std::error::Error>> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{') {
        Ok(serde_json::from_str(trimmed)?)
    } else {
        let content = std::fs::read_to_string(trimmed)?;
        Ok(serde_json::from_str(&content)?)
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let telemetry = Telemetry::from_env().await;
    telemetry.install_global();

    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let fmt_layer = tracing_subscriber::fmt::layer()
        .with_writer(std::io::stderr)
        .with_filter(filter);
    let otel_layer = tracing_opentelemetry::layer()
        .with_tracer(telemetry.tracer().clone())
        .with_filter(EnvFilter::new("boty_kernel=info"));
    tracing_subscriber::registry()
        .with(fmt_layer)
        .with(otel_layer)
        .init();

    let cli = Cli::parse();

    match cli.command {
        Commands::Run {
            session,
            workdir,
            config,
            task,
        } => {
            let run_config = load_config(&config)?;
            let task_text = std::fs::read_to_string(&task)?;
            let session_id = session
                .file_name()
                .and_then(|s| s.to_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| Uuid::new_v4().to_string());

            let cancel = CancellationToken::new();
            let cancel_sig = cancel.clone();
            tokio::spawn(async move {
                let _ = tokio::signal::ctrl_c().await;
                cancel_sig.cancel();
            });

            let kernel = Kernel::new().with_telemetry(telemetry.clone());
            let output = kernel
                .run_task(
                    session_id,
                    &session,
                    &workdir,
                    &run_config,
                    &task_text,
                    cancel,
                    |event| {
                        if let Ok(line) = serde_json::to_string(&event) {
                            println!("{line}");
                        }
                    },
                )
                .await?;

            tracing::info!(
                turns = output.meta.turns,
                cost_usd = output.meta.total_cost_usd,
                stop_reason = ?output.meta.stop_reason,
                result_path = %output.result_path.display(),
                "boty-kernel run finished"
            );
        }
        Commands::Serve {
            bind,
            sessions_dir,
            ticket_ttl_secs,
        } => {
            let bind_addr = server::resolve_bind_addr(bind, std::env::var("PORT").ok().as_deref())
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
            server::serve(bind_addr, sessions_dir, ticket_ttl_secs).await?;
            telemetry.shutdown().await;
        }
    }

    Ok(())
}
