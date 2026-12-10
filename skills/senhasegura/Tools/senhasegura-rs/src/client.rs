use std::fs;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use rand::Rng;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, RETRY_AFTER};
use reqwest::{Certificate, Method, StatusCode};
use serde::Serialize;
use serde_json::Value;

use crate::auth::AuthManager;
use crate::config::Config;
use crate::safety::{redact_secrets, validate_endpoint_path};

#[derive(Debug, Clone, Serialize)]
pub struct ApiCallResult {
    pub status: u16,
    pub url: String,
    pub request_id: Option<String>,
    pub etag: Option<String>,
    pub rate_limit_remaining: Option<String>,
    pub body: Value,
}

#[derive(Clone)]
pub struct SenhaseguraClient {
    config: Config,
    http: reqwest::Client,
    auth: AuthManager,
}

impl SenhaseguraClient {
    pub fn new(config: Config) -> Result<Self> {
        let http = build_http_client(&config)?;
        let auth = AuthManager::new(config.clone(), http.clone());
        Ok(Self { config, http, auth })
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    pub fn auth(&self) -> &AuthManager {
        &self.auth
    }

    /// Executes an authenticated request with `429 Retry-After` and `5xx` exponential backoff with jitter.
    pub async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        extra_headers: &[(String, String)],
    ) -> Result<ApiCallResult> {
        validate_endpoint_path(path)?;
        let base_url = self
            .config
            .base_url
            .as_deref()
            .context("SENHASEGURA_URL is not set")?;
        let full_url = format!("{base_url}{path}");

        let max_attempts = self.config.max_retries.saturating_add(1);
        let mut refreshed_on_401 = false;

        for attempt in 0..max_attempts {
            let token = self.auth.get_token(refreshed_on_401 && attempt > 0).await?;

            let mut headers = HeaderMap::new();
            let auth_val = HeaderValue::from_str(&format!("Bearer {}", token.expose()))
                .context("invalid characters in bearer token")?;
            headers.insert(AUTHORIZATION, auth_val);
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

            for (k, v) in extra_headers {
                let name = HeaderName::from_bytes(k.trim().as_bytes())
                    .with_context(|| format!("invalid header name '{k}'"))?;
                let val = HeaderValue::from_str(v.trim())
                    .with_context(|| format!("invalid header value for '{k}'"))?;
                headers.insert(name, val);
            }

            let mut req = self.http.request(method.clone(), &full_url).headers(headers);
            if let Some(payload) = body {
                req = req.json(payload);
            }

            let resp = req
                .send()
                .await
                .with_context(|| format!("HTTP request failed: {method} {path}"))?;

            let status = resp.status();
            let req_id = header_str(resp.headers(), "x-request-id");
            let etag = header_str(resp.headers(), "etag");
            let rate_rem = header_str(resp.headers(), "x-ratelimit-remaining");
            let retry_after = resp
                .headers()
                .get(RETRY_AFTER)
                .and_then(|h| h.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok());

            let raw_text = resp.text().await.unwrap_or_default();

            if status == StatusCode::UNAUTHORIZED && !refreshed_on_401 {
                refreshed_on_401 = true;
                let _ = self.auth.get_token(true).await?;
                continue;
            }

            if (status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error())
                && attempt + 1 < max_attempts
            {
                let delay = compute_retry_delay(attempt, retry_after);
                tokio::time::sleep(delay).await;
                continue;
            }

            if !status.is_success() {
                let mut secrets = self.config.secrets_to_redact();
                secrets.push(token.expose().to_string());
                let safe_body = redact_secrets(&raw_text, &secrets);
                bail!(
                    "senhasegura API {method} {path} returned {status}: {safe_body}"
                );
            }

            let parsed_body = if raw_text.trim().is_empty() {
                Value::Null
            } else {
                serde_json::from_str(&raw_text).unwrap_or(Value::String(raw_text))
            };

            return Ok(ApiCallResult {
                status: status.as_u16(),
                url: full_url,
                request_id: req_id,
                etag,
                rate_limit_remaining: rate_rem,
                body: parsed_body,
            });
        }

        bail!("exhausted retries for {method} {path}")
    }
}

fn build_http_client(config: &Config) -> Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(config.timeout_secs))
        .redirect(reqwest::redirect::Policy::none());

    if let Some(ca_path) = config.ca_bundle.as_ref() {
        let pem = fs::read(ca_path)
            .with_context(|| format!("failed reading CA bundle {}", ca_path.display()))?;
        let certs = Certificate::from_pem_bundle(&pem)
            .or_else(|_| Certificate::from_pem(&pem).map(|c| vec![c]))
            .with_context(|| format!("invalid PEM CA certificate in {}", ca_path.display()))?;
        for cert in certs {
            builder = builder.add_root_certificate(cert);
        }
    }

    if config.insecure_tls {
        eprintln!(
            "WARNING: TLS certificate verification disabled (SENHASEGURA_INSECURE=true). Local debugging only; use SENHASEGURA_CA_BUNDLE in production."
        );
        builder = builder.danger_accept_invalid_certs(true);
    }

    builder.build().context("failed initializing HTTP client")
}

fn header_str(headers: &HeaderMap, key: &str) -> Option<String> {
    headers
        .get(key)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

fn compute_retry_delay(attempt: u32, retry_after_secs: Option<u64>) -> Duration {
    if let Some(secs) = retry_after_secs {
        return Duration::from_secs(secs.min(60));
    }
    let exp = 2u64.saturating_pow(attempt.min(5));
    let jitter_ms = rand::thread_rng().gen_range(100..900);
    Duration::from_millis((exp * 1000).min(60_000) + jitter_ms)
}
