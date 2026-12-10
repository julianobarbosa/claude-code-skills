use anyhow::Result;
use reqwest::Method;
use senhasegura_sdk_samples::SenhaseguraSdk;

#[tokio::main]
async fn main() -> Result<()> {
    let sdk = SenhaseguraSdk::from_env()?;

    // Read PAM Core credentials using v2 canonical endpoint
    let v2_creds = sdk
        .request(Method::GET, "/api/v2/pam/credentials", None, None)
        .await?;
    println!(
        "v2 credentials (request_id={:?}): {}",
        v2_creds.request_id,
        serde_json::to_string_pretty(&v2_creds.body)?
    );
    Ok(())
}
