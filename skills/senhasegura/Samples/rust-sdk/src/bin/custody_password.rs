use anyhow::Result;
use senhasegura_sdk_samples::SenhaseguraSdk;

#[tokio::main]
async fn main() -> Result<()> {
    let credential_id = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "123".to_string());
    let sdk = SenhaseguraSdk::from_env()?;

    // Automatically releases custody via DELETE /iso/pam/credential/custody/{id}
    sdk.with_password(&credential_id, |secret| async move {
        // `secret` implements Debug/Display as "[REDACTED]" and zeroizes on drop.
        println!(
            "Checked out secret (debug={secret:?}, len={}) — using inside scoped closure",
            secret.expose().len()
        );
        Ok(())
    })
    .await?;

    println!("Custody released cleanly for credential {credential_id}.");
    Ok(())
}
