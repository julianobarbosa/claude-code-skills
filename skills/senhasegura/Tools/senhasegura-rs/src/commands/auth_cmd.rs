use anyhow::Result;
use serde_json::json;

use crate::cli::AuthCommands;
use crate::client::SenhaseguraClient;

pub async fn run(client: &SenhaseguraClient, action: AuthCommands) -> Result<()> {
    match action {
        AuthCommands::Status => {
            let status = client.auth().status().await?;
            println!("{}", serde_json::to_string_pretty(&status)?);
        }
        AuthCommands::Token { refresh, raw } => {
            let token = client.auth().get_token(refresh).await?;
            if raw {
                println!("{}", token.expose());
            } else {
                let status = client.auth().status().await?;
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": true,
                        "token_acquired": true,
                        "token_preview": "[REDACTED - pass --raw to print]",
                        "expires_at": status.expires_at,
                        "remaining_seconds": status.remaining_seconds
                    }))?
                );
            }
        }
        AuthCommands::Clear => {
            let cleared = client.auth().clear_cache().await?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "cleared": cleared
                }))?
            );
        }
    }
    Ok(())
}
