use clap::Parser;
use senhasegura_rs::cli::{Cli, Commands};
use senhasegura_rs::client::SenhaseguraClient;
use senhasegura_rs::commands;
use senhasegura_rs::config::Config;
use senhasegura_rs::safety::redact_secrets;
use serde_json::json;

#[tokio::main]
async fn main() {
    let cfg = Config::load();
    let secrets = cfg
        .as_ref()
        .map(Config::secrets_to_redact)
        .unwrap_or_default();

    if let Err(err) = run(cfg).await {
        let msg = redact_secrets(&format!("{err:#}"), &secrets);
        eprintln!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "ok": false,
                "error": msg,
            }))
            .unwrap_or_else(|_| format!(r#"{{"ok":false,"error":"{}"}}"#, msg.replace('"', "\\\"")))
        );
        std::process::exit(1);
    }
}

async fn run(cfg_res: anyhow::Result<Config>) -> anyhow::Result<()> {
    let cli = Cli::parse();

    if let Commands::CatalogSearch {
        query,
        module,
        method,
        api_version,
        limit,
        output,
    } = cli.command
    {
        return commands::catalog_cmd::run(
            query.as_deref(),
            module.as_deref(),
            method.as_deref(),
            api_version.as_deref(),
            limit,
            output,
        );
    }

    let cfg = cfg_res?;
    let client = SenhaseguraClient::new(cfg)?;

    match cli.command {
        Commands::CatalogSearch { .. } => unreachable!(),
        Commands::Auth { action } => commands::auth_cmd::run(&client, action).await,
        Commands::Call {
            method,
            path,
            body,
            headers,
            allow_writes,
            allow_delete,
            confirm_id,
        } => {
            commands::call_cmd::run(
                &client,
                &method,
                &path,
                body.as_deref(),
                &headers,
                allow_writes,
                allow_delete,
                confirm_id.as_deref(),
            )
            .await
        }
        Commands::Pam { action } => commands::pam_cmd::run(&client, action).await,
        Commands::Dsm { action } => commands::dsm_cmd::run(&client, action).await,
        Commands::Mysafe { action } => commands::mysafe_cmd::run(&client, action).await,
        Commands::Cert { action } => commands::cert_cmd::run(&client, action).await,
        Commands::Mcp { allow_writes } => commands::mcp_cmd::run(client, allow_writes).await,
    }
}
