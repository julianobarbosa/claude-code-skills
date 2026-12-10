use anyhow::Result;
use reqwest::Method;
use senhasegura_sdk_samples::SenhaseguraSdk;

#[tokio::main]
async fn main() -> Result<()> {
    let key_id = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "456".to_string());
    let sdk = SenhaseguraSdk::from_env()?;

    // 1. Trigger asynchronous v2 SSH key rotation (returns 202 Accepted + job ID)
    let rot = sdk
        .request(
            Method::POST,
            &format!("/api/v2/pam/ssh-keys/{key_id}/rotate"),
            None,
            None,
        )
        .await?;
    println!("Rotation queued: {}", serde_json::to_string_pretty(&rot.body)?);

    // 2. If a job_id is returned, poll GET /api/v2/pam/jobs/{job-id}
    if let Some(job_id) = rot.body.get("job_id").and_then(|v| v.as_str()) {
        let job = sdk
            .request(Method::GET, &format!("/api/v2/pam/jobs/{job_id}"), None, None)
            .await?;
        println!("Job status: {}", serde_json::to_string_pretty(&job.body)?);
    }
    Ok(())
}
