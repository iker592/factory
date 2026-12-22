use clap::Parser;

use boty_tui::client::GatewayClient;
use boty_tui::headless;
use boty_tui::tui;

#[derive(Debug, Parser)]
#[command(
    name = "boty-tui",
    version,
    about = "Cloud-only terminal UI client for boty-gateway"
)]
struct Cli {
    /// Remote boty-gateway base URL (e.g. https://boty-gateway-xxxx.run.app).
    #[arg(long, env = "BOTY_GATEWAY_URL")]
    gateway_url: String,

    /// Optional bearer token (e.g. Cloud Run IAM ID token) sent as Authorization: Bearer <token>.
    #[arg(long, env = "BOTY_GATEWAY_TOKEN")]
    auth_token: Option<String>,

    /// Stream a single cloud session to stdout without a TTY.
    #[arg(long, alias = "non-interactive")]
    headless: bool,

    /// Prompt to execute (required with --headless; optional initial prompt in TUI mode).
    #[arg(long)]
    task: Option<String>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    let client = GatewayClient::new(cli.gateway_url, cli.auth_token);

    if cli.headless {
        let task = cli
            .task
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .ok_or("--task <prompt> is required when --headless is set")?;
        headless::run_headless(&client, task).await?;
    } else {
        tui::run_tui(client, cli.task).await?;
    }

    Ok(())
}
