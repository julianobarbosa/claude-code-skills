use anyhow::Result;
use reqwest::Method;

use crate::cli::CertCommands;
use crate::client::SenhaseguraClient;

pub async fn run(client: &SenhaseguraClient, action: CertCommands) -> Result<()> {
    match action {
        CertCommands::RequestStatus { request_id } => {
            let enc: String =
                url::form_urlencoded::byte_serialize(request_id.trim().as_bytes()).collect();
            let path = format!("/api/certificate/request/status/{enc}");
            let res = client.request(Method::GET, &path, None, &[]).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
    }
    Ok(())
}
