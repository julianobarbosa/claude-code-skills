use anyhow::{Context, Result, bail};
use reqwest::Method;
use serde_json::Value;

use crate::client::SenhaseguraClient;
use crate::safety::SafetyPolicy;

pub async fn run(
    client: &SenhaseguraClient,
    method_str: &str,
    path: &str,
    body_str: Option<&str>,
    headers: &[String],
    allow_writes: bool,
    allow_delete: bool,
    confirm_id: Option<&str>,
) -> Result<()> {
    let method = Method::from_bytes(method_str.trim().to_ascii_uppercase().as_bytes())
        .with_context(|| format!("invalid HTTP method: {method_str}"))?;

    let policy = SafetyPolicy {
        allow_writes,
        allow_delete,
    };
    policy.check_http(&method, path, confirm_id)?;

    let body: Option<Value> = match body_str {
        Some(raw) if !raw.trim().is_empty() => {
            Some(serde_json::from_str(raw).context("--body must be valid JSON")?)
        }
        _ => None,
    };

    let mut parsed_headers = Vec::with_capacity(headers.len());
    for h in headers {
        let Some((k, v)) = h.split_once(':') else {
            bail!("--header must use 'Name:Value' format: got '{h}'");
        };
        parsed_headers.push((k.trim().to_string(), v.trim().to_string()));
    }

    let result = client
        .request(method, path, body.as_ref(), &parsed_headers)
        .await?;
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}
