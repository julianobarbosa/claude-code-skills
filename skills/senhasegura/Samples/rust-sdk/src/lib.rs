use std::fmt;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Utc};
use rand::Rng;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue, RETRY_AFTER};
use reqwest::{Certificate, Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Mutex;
use url::Url;
use zeroize::Zeroizing;

/// Memory-zeroized secret string that prints `[REDACTED]` in `Debug`/`Display`.
#[derive(Clone)]
pub struct SecretString(Zeroizing<String>);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(Zeroizing::new(value.into()))
    }
    pub fn expose(&self) -> &str {
        self.0.as_str()
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

#[derive(Clone)]
pub struct SenhaseguraSdk {
    base_url: String,
    client_id: String,
    client_secret: SecretString,
    token_path: String,
    http: reqwest::Client,
    token: Arc<Mutex<Option<(String, DateTime<Utc>)>>>,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default = "default_expires")]
    expires_in: i64,
}

fn default_expires() -> i64 {
    3600
}

#[derive(Debug, Serialize)]
pub struct HttpResponse {
    pub status: u16,
    pub etag: Option<String>,
    pub request_id: Option<String>,
    pub body: Value,
}

impl SenhaseguraSdk {
    /// Constructs a singleton SDK client from `SENHASEGURA_*` environment variables.
    pub fn from_env() -> Result<Self> {
        let base_url = std::env::var("SENHASEGURA_URL").context("SENHASEGURA_URL required")?;
        let client_id =
            std::env::var("SENHASEGURA_CLIENT_ID").context("SENHASEGURA_CLIENT_ID required")?;
        let client_secret = std::env::var("SENHASEGURA_CLIENT_SECRET")
            .context("SENHASEGURA_CLIENT_SECRET required")?;
        let ca_bundle = std::env::var("SENHASEGURA_CA_BUNDLE").ok();
        let token_path = std::env::var("SENHASEGURA_TOKEN_PATH")
            .unwrap_or_else(|_| "/iso/oauth2/token".to_string());

        Self::new(
            &base_url,
            &client_id,
            &client_secret,
            &token_path,
            ca_bundle.as_deref().map(Path::new),
        )
    }

    pub fn new(
        base_url: &str,
        client_id: &str,
        client_secret: &str,
        token_path: &str,
        ca_bundle: Option<&Path>,
    ) -> Result<Self> {
        let parsed = Url::parse(base_url.trim())?;
        let host = parsed.host_str().context("missing host")?;
        let is_loopback = matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]");
        if parsed.scheme() != "https" && !(parsed.scheme() == "http" && is_loopback) {
            bail!("https:// is required for non-loopback host {host}");
        }

        let mut builder = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none());

        if let Some(ca) = ca_bundle {
            let pem = fs::read(ca)?;
            for cert in Certificate::from_pem_bundle(&pem)? {
                builder = builder.add_root_certificate(cert);
            }
        }

        Ok(Self {
            base_url: parsed.as_str().trim_end_matches('/').to_string(),
            client_id: client_id.to_string(),
            client_secret: SecretString::new(client_secret),
            token_path: token_path.to_string(),
            http: builder.build()?,
            token: Arc::new(Mutex::new(None)),
        })
    }

    /// Returns a cached OAuth 2.0 Bearer token, refreshing at `expires_in - 60s`.
    pub async fn access_token(&self) -> Result<String> {
        let mut guard = self.token.lock().await;
        if let Some((tok, exp)) = guard.as_ref() {
            if *exp > Utc::now() + chrono::Duration::seconds(60) {
                return Ok(tok.clone());
            }
        }

        let url = format!("{}{}", self.base_url, self.token_path);
        let resp = self
            .http
            .post(&url)
            .form(&[
                ("grant_type", "client_credentials"),
                ("client_id", self.client_id.as_str()),
                ("client_secret", self.client_secret.expose()),
            ])
            .send()
            .await?;

        if !resp.status().is_success() {
            bail!("OAuth2 token request failed with HTTP {}", resp.status());
        }
        let parsed: TokenResponse = resp.json().await?;
        let exp = Utc::now() + chrono::Duration::seconds(parsed.expires_in.max(1));
        *guard = Some((parsed.access_token.clone(), exp));
        Ok(parsed.access_token)
    }

    /// Performs an authenticated request with `429 Retry-After` and `5xx` exponential backoff.
    pub async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        if_match: Option<&str>,
    ) -> Result<HttpResponse> {
        if !path.starts_with('/') || path.contains("..") {
            bail!("invalid relative API path: {path}");
        }
        let url = format!("{}{}", self.base_url, path);

        for attempt in 0..4u32 {
            let tok = self.access_token().await?;
            let mut headers = HeaderMap::new();
            headers.insert(
                AUTHORIZATION,
                HeaderValue::from_str(&format!("Bearer {tok}"))?,
            );
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            if let Some(etag) = if_match {
                headers.insert("If-Match", HeaderValue::from_str(etag)?);
            }

            let mut req = self.http.request(method.clone(), &url).headers(headers);
            if let Some(b) = body {
                req = req.json(b);
            }
            let resp = req.send().await?;
            let status = resp.status();
            let etag = resp
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let request_id = resp
                .headers()
                .get("x-request-id")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let retry_after = resp
                .headers()
                .get(RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok());

            let text = resp.text().await.unwrap_or_default();

            if (status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error()) && attempt < 3
            {
                let secs = retry_after.unwrap_or(2u64.pow(attempt)).min(60);
                let jitter = rand::thread_rng().gen_range(50..400);
                tokio::time::sleep(Duration::from_secs(secs) + Duration::from_millis(jitter)).await;
                continue;
            }
            if !status.is_success() {
                bail!("API error {} on {} {}: {}", status, method, path, text);
            }
            let parsed = serde_json::from_str(&text).unwrap_or(Value::String(text));
            return Ok(HttpResponse {
                status: status.as_u16(),
                etag,
                request_id,
                body: parsed,
            });
        }
        bail!("exhausted retries on {method} {path}")
    }

    /// Custody-safe PAM Core password helper: fetches `/iso/coe/senha` and ALWAYS releases custody.
    pub async fn with_password<T, F, Fut>(&self, credential_id: &str, f: F) -> Result<T>
    where
        F: FnOnce(SecretString) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        let enc: String =
            url::form_urlencoded::byte_serialize(credential_id.as_bytes()).collect();
        let resp = self
            .request(Method::GET, &format!("/iso/coe/senha?credentialId={enc}"), None, None)
            .await?;
        let pw = resp
            .body
            .pointer("/response/credential/password")
            .and_then(Value::as_str)
            .context("missing response.credential.password")?;
        let secret = SecretString::new(pw);
        let outcome = f(secret).await;
        let release = self
            .request(
                Method::DELETE,
                &format!("/iso/pam/credential/custody/{enc}"),
                None,
                None,
            )
            .await;
        match (outcome, release) {
            (Ok(v), Ok(_)) => Ok(v),
            (Ok(_), Err(e)) => Err(e.context("custody release failed")),
            (Err(e), _) => Err(e),
        }
    }
}
