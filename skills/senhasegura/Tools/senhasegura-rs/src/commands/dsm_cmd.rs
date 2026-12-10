use anyhow::Result;
use reqwest::Method;

use crate::cli::DsmCommands;
use crate::client::SenhaseguraClient;
use crate::mcp::mask_json_fields;

pub async fn run(client: &SenhaseguraClient, action: DsmCommands) -> Result<()> {
    match action {
        DsmCommands::ListSecrets { application } => {
            let path = match application {
                Some(app) => {
                    let enc: String =
                        url::form_urlencoded::byte_serialize(app.trim().as_bytes()).collect();
                    format!("/api/dsm/secret?application={enc}")
                }
                None => "/api/dsm/secret".to_string(),
            };
            let res = client.request(Method::GET, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        DsmCommands::GetSecret {
            identifier,
            reveal_secret,
        } => {
            let enc: String =
                url::form_urlencoded::byte_serialize(identifier.trim().as_bytes()).collect();
            let path = format!("/api/dsm/secret/{enc}");
            let mut res = client.request(Method::GET, &path, None, &[]).await?;
            if !reveal_secret {
                mask_json_fields(
                    &mut res.body,
                    &["password", "secret", "client_secret", "private_key", "value"],
                );
            }
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
    }
    Ok(())
}
