use anyhow::Result;
use reqwest::Method;

use crate::cli::MysafeCommands;
use crate::client::SenhaseguraClient;
use crate::mcp::mask_json_fields;

pub async fn run(client: &SenhaseguraClient, action: MysafeCommands) -> Result<()> {
    match action {
        MysafeCommands::ListPasswords { tag, name } => {
            let mut qp = Vec::new();
            if let Some(t) = tag {
                qp.push(format!("tag={}", enc(&t)));
            }
            if let Some(n) = name {
                qp.push(format!("name={}", enc(&n)));
            }
            let path = if qp.is_empty() {
                "/api/mysafe/password".to_string()
            } else {
                format!("/api/mysafe/password?{}", qp.join("&"))
            };
            let res = client.request(Method::GET, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        MysafeCommands::GetPassword { id, reveal_secret } => {
            let path = format!("/api/mysafe/password/{}", enc(&id));
            let mut res = client.request(Method::GET, &path, None, &[]).await?;
            if !reveal_secret {
                mask_json_fields(&mut res.body, &["password", "secret_key"]);
            }
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        MysafeCommands::ListNotes { tag } => {
            let path = match tag {
                Some(t) => format!("/api/mysafe/note?tag={}", enc(&t)),
                None => "/api/mysafe/note".to_string(),
            };
            let res = client.request(Method::GET, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        MysafeCommands::ListSecrets { tag } => {
            let path = match tag {
                Some(t) => format!("/api/mysafe/secretapi?tag={}", enc(&t)),
                None => "/api/mysafe/secretapi".to_string(),
            };
            let res = client.request(Method::GET, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
    }
    Ok(())
}

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.trim().as_bytes()).collect()
}
