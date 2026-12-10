use anyhow::{Result, bail};
use reqwest::Method;
use serde_json::json;

use crate::cli::PamCommands;
use crate::client::SenhaseguraClient;
use crate::custody::{release_custody_raw, with_password};
use crate::mcp::mask_json_fields;

pub async fn run(client: &SenhaseguraClient, action: PamCommands) -> Result<()> {
    match action {
        PamCommands::ListCredentials { v2 } => {
            let path = if v2 {
                "/api/v2/pam/credentials"
            } else {
                "/api/pam/credential"
            };
            let res = client.request(Method::GET, path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        PamCommands::GetCredential { id, v2 } => {
            let enc = enc(&id);
            let path = if v2 {
                format!("/api/v2/pam/credentials/{enc}")
            } else {
                format!("/api/pam/credential/{enc}")
            };
            let res = client.request(Method::GET, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        PamCommands::WithPassword {
            id,
            reveal_secret,
            v2_checkin,
        } => {
            let outcome = with_password(client, &id, v2_checkin, |secret, expiration| async move {
                let password_out = if reveal_secret {
                    secret.expose().to_string()
                } else {
                    "[REDACTED - pass --reveal-secret to print]".to_string()
                };
                Ok(json!({
                    "password": password_out,
                    "expiration": expiration,
                    "secret_length": secret.expose().len()
                }))
            })
            .await?;
            println!("{}", serde_json::to_string_pretty(&outcome)?);
        }
        PamCommands::ReleaseCustody { id, v2_checkin } => {
            release_custody_raw(client, &id, v2_checkin).await?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "credential_id": id,
                    "custody_released": true,
                    "mode": if v2_checkin { "v2-checkin" } else { "v1-delete" }
                }))?
            );
        }
        PamCommands::RotateCredential {
            id,
            v2,
            allow_writes,
        } => {
            if !allow_writes {
                bail!("rotate-credential requires --allow-writes after explicit user confirmation");
            }
            let enc = enc(&id);
            let path = if v2 {
                format!("/api/v2/pam/credentials/{enc}/rotate")
            } else {
                format!("/api/pam/credential/{enc}/rotate")
            };
            let res = client.request(Method::POST, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        PamCommands::ListSshKeys { v2 } => {
            let path = if v2 {
                "/api/v2/pam/ssh-keys"
            } else {
                "/api/pam/sshkey"
            };
            let res = client.request(Method::GET, path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        PamCommands::GetSshKey {
            id,
            v2,
            reveal_secret,
        } => {
            let enc = enc(&id);
            let path = if v2 {
                format!("/api/v2/pam/ssh-keys/{enc}")
            } else {
                format!("/api/pam/sshkey/{enc}")
            };
            let mut res = client.request(Method::GET, &path, None, &[]).await?;
            if !reveal_secret {
                mask_json_fields(&mut res.body, &["private_key", "passphrase"]);
            }
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        PamCommands::RotateSshKey {
            id,
            v2,
            allow_writes,
        } => {
            if !allow_writes {
                bail!("rotate-ssh-key requires --allow-writes after explicit user confirmation");
            }
            let enc = enc(&id);
            let path = if v2 {
                format!("/api/v2/pam/ssh-keys/{enc}/rotate")
            } else {
                format!("/api/pam/sshkey/{enc}/rotate")
            };
            let res = client.request(Method::POST, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        PamCommands::ListSessions => {
            let res = client
                .request(Method::GET, "/api/v2/pam/sessions", None, &[])
                .await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        PamCommands::GetJob { job_id } => {
            let path = format!("/api/v2/pam/jobs/{}", enc(&job_id));
            let res = client.request(Method::GET, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
    }
    Ok(())
}

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.trim().as_bytes()).collect()
}
