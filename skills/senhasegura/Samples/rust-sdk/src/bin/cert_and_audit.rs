use anyhow::Result;
use reqwest::Method;
use senhasegura_sdk_samples::SenhaseguraSdk;
use serde_json::json;

#[tokio::main]
async fn main() -> Result<()> {
    let sdk = SenhaseguraSdk::from_env()?;

    // 1. Audit remote sessions (v2 canonical endpoint)
    let sessions = sdk
        .request(Method::GET, "/api/v2/pam/sessions", None, None)
        .await?;
    println!("Sessions: {}", serde_json::to_string_pretty(&sessions.body)?);

    // 2. Optimistic concurrency update on an access policy using ETag / If-Match
    let policy_id = std::env::args().nth(1).unwrap_or_else(|| "1".to_string());
    let policy = sdk
        .request(
            Method::GET,
            &format!("/api/v2/pam/access-policies/{policy_id}"),
            None,
            None,
        )
        .await?;
    if let Some(etag) = policy.etag.as_deref() {
        let patch = json!({ "description": "Updated with If-Match optimistic concurrency" });
        let updated = sdk
            .request(
                Method::PATCH,
                &format!("/api/v2/pam/access-policies/{policy_id}"),
                Some(&patch),
                Some(etag),
            )
            .await?;
        println!("Updated policy: {}", serde_json::to_string_pretty(&updated.body)?);
    }

    // 3. Check Certificate Manager request status
    if let Some(req_id) = std::env::args().nth(2) {
        let cert_status = sdk
            .request(
                Method::GET,
                &format!("/api/certificate/request/status/{req_id}"),
                None,
                None,
            )
            .await?;
        println!(
            "Certificate request status: {}",
            serde_json::to_string_pretty(&cert_status.body)?
        );
    }

    Ok(())
}
