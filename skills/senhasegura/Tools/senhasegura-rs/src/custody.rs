use anyhow::{Result, bail};
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;

use crate::client::SenhaseguraClient;
use crate::config::SecretString;

/// Represents an active PAM Core credential custody checkout.
/// Drops with a warning if dropped before `release()` is awaited.
pub struct CustodyLease {
    credential_id: String,
    password: SecretString,
    expiration: Option<String>,
    use_v2_checkin: bool,
    released: bool,
}

#[derive(Debug, Serialize)]
pub struct CustodyOutcome<T> {
    pub credential_id: String,
    pub custody_released: bool,
    pub release_error: Option<String>,
    pub result: T,
}

impl CustodyLease {
    pub async fn checkout(
        client: &SenhaseguraClient,
        credential_id: &str,
        use_v2_checkin: bool,
    ) -> Result<Self> {
        let trimmed_id = credential_id.trim();
        if trimmed_id.is_empty() {
            bail!("credential_id must not be empty");
        }
        let encoded = url::form_urlencoded::byte_serialize(trimmed_id.as_bytes()).collect::<String>();
        let path = format!("/iso/coe/senha?credentialId={encoded}");
        let res = client.request(Method::GET, &path, None, &[]).await?;

        let (password, expiration) = extract_password_and_expiration(&res.body)?;
        Ok(Self {
            credential_id: trimmed_id.to_string(),
            password,
            expiration,
            use_v2_checkin,
            released: false,
        })
    }

    pub fn password(&self) -> &SecretString {
        &self.password
    }

    pub fn expiration(&self) -> Option<&str> {
        self.expiration.as_deref()
    }

    pub async fn release(mut self, client: &SenhaseguraClient) -> Result<()> {
        let res = release_custody_raw(client, &self.credential_id, self.use_v2_checkin).await;
        self.released = true;
        res
    }
}

impl Drop for CustodyLease {
    fn drop(&mut self) {
        if !self.released {
            eprintln!(
                "WARNING: CustodyLease for credential '{}' dropped without calling release(); custody may remain locked in PAM Core!",
                self.credential_id
            );
        }
    }
}

/// Checks out a PAM Core credential password (`/iso/coe/senha`), runs `op`, and ALWAYS releases custody
/// (`DELETE /iso/pam/credential/custody/{id}` or `POST /api/v2/pam/credentials/{id}/checkin`), even if `op` fails.
pub async fn with_password<T, F, Fut>(
    client: &SenhaseguraClient,
    credential_id: &str,
    use_v2_checkin: bool,
    op: F,
) -> Result<CustodyOutcome<T>>
where
    F: FnOnce(SecretString, Option<String>) -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let lease = CustodyLease::checkout(client, credential_id, use_v2_checkin).await?;
    let secret = lease.password().clone();
    let expiration = lease.expiration().map(str::to_string);

    let op_result = op(secret, expiration).await;
    let release_res = lease.release(client).await;

    match (op_result, release_res) {
        (Ok(val), Ok(())) => Ok(CustodyOutcome {
            credential_id: credential_id.to_string(),
            custody_released: true,
            release_error: None,
            result: val,
        }),
        (Ok(val), Err(rel_err)) => Ok(CustodyOutcome {
            credential_id: credential_id.to_string(),
            custody_released: false,
            release_error: Some(format!("{rel_err:#}")),
            result: val,
        }),
        (Err(op_err), Ok(())) => Err(op_err),
        (Err(op_err), Err(rel_err)) => Err(op_err.context(format!(
            "additionally failed releasing custody for credential {credential_id}: {rel_err:#}"
        ))),
    }
}

pub async fn release_custody_raw(
    client: &SenhaseguraClient,
    credential_id: &str,
    use_v2_checkin: bool,
) -> Result<()> {
    let encoded = url::form_urlencoded::byte_serialize(credential_id.trim().as_bytes())
        .collect::<String>();
    if use_v2_checkin {
        let path = format!("/api/v2/pam/credentials/{encoded}/checkin");
        client.request(Method::POST, &path, None, &[]).await?;
    } else {
        let path = format!("/iso/pam/credential/custody/{encoded}");
        client.request(Method::DELETE, &path, None, &[]).await?;
    }
    Ok(())
}

fn extract_password_and_expiration(body: &Value) -> Result<(SecretString, Option<String>)> {
    let cred_obj = body
        .pointer("/response/credential")
        .or_else(|| body.get("credential"))
        .unwrap_or(body);

    let pwd = cred_obj
        .get("password")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            anyhow::anyhow!("unexpected /iso/coe/senha response shape: missing credential.password")
        })?;

    let exp = cred_obj
        .get("expiration")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    Ok((SecretString::new(pwd), exp))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_v1_password_envelope() {
        let sample = json!({
            "response": {
                "status": 200,
                "credential": {
                    "id": "42",
                    "password": "s3cr3t-value",
                    "expiration": "2026-12-31T00:00:00Z"
                }
            }
        });
        let (pw, exp) = extract_password_and_expiration(&sample).unwrap();
        assert_eq!(pw.expose(), "s3cr3t-value");
        assert_eq!(exp.as_deref(), Some("2026-12-31T00:00:00Z"));
    }
}
