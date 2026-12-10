use anyhow::Result;
use reqwest::Method;
use senhasegura_sdk_samples::SenhaseguraSdk;

#[tokio::main]
async fn main() -> Result<()> {
    let sdk = SenhaseguraSdk::from_env()?;

    let dsm = sdk.request(Method::GET, "/api/dsm/secret", None, None).await?;
    println!("DSM secrets count/payload: {}", serde_json::to_string_pretty(&dsm.body)?);

    let notes = sdk.request(Method::GET, "/api/mysafe/note", None, None).await?;
    println!("MySafe notes: {}", serde_json::to_string_pretty(&notes.body)?);

    let apis = sdk
        .request(Method::GET, "/api/mysafe/secretapi", None, None)
        .await?;
    println!("MySafe API secrets: {}", serde_json::to_string_pretty(&apis.body)?);
    Ok(())
}
