use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::config::{Config, SecretString};
use crate::safety::redact_secrets;

const TOKEN_REFRESH_BUFFER_SECS: i64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedToken {
    pub access_token: String,
    pub expires_at: DateTime<Utc>,
    pub token_type: String,
}

#[derive(Debug, Deserialize)]
struct TokenApiResponse {
    access_token: String,
    #[serde(default = "default_token_type")]
    token_type: String,
    #[serde(default = "default_expires_in")]
    expires_in: i64,
}

fn default_token_type() -> String {
    "Bearer".to_string()
}

fn default_expires_in() -> i64 {
    3600
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthStatus {
    pub configured: bool,
    pub base_url: Option<String>,
    pub client_id_masked: Option<String>,
    pub token_path: String,
    pub has_cached_token: bool,
    pub token_valid: bool,
    pub expires_at: Option<DateTime<Utc>>,
    pub remaining_seconds: Option<i64>,
    pub cache_path: String,
    pub cache_enabled: bool,
    pub warnings: Vec<String>,
}

/// Manages OAuth 2.0 `client_credentials` tokens with `expires_in - 60s` refresh buffering.
#[derive(Clone)]
pub struct AuthManager {
    config: Config,
    http: reqwest::Client,
    in_memory: Arc<Mutex<Option<CachedToken>>>,
}

impl AuthManager {
    pub fn new(config: Config, http: reqwest::Client) -> Self {
        Self {
            config,
            http,
            in_memory: Arc::new(Mutex::new(None)),
        }
    }

    /// Returns a valid Bearer token, refreshing proactively when within 60s of expiry.
    pub async fn get_token(&self, force_refresh: bool) -> Result<SecretString> {
        let mut guard = self.in_memory.lock().await;

        if !force_refresh {
            if let Some(tok) = guard.as_ref() {
                if !is_expiring_soon(tok.expires_at) {
                    return Ok(SecretString::new(tok.access_token.clone()));
                }
            }
            if !self.config.no_token_cache {
                if let Some(disk_tok) = self.read_disk_cache()? {
                    if !is_expiring_soon(disk_tok.expires_at) {
                        *guard = Some(disk_tok.clone());
                        return Ok(SecretString::new(disk_tok.access_token));
                    }
                }
            }
        }

        let fresh = self.fetch_new_token().await?;
        if !self.config.no_token_cache {
            self.write_disk_cache(&fresh)?;
        }
        let secret = SecretString::new(fresh.access_token.clone());
        *guard = Some(fresh);
        Ok(secret)
    }

    pub async fn status(&self) -> Result<AuthStatus> {
        let guard = self.in_memory.lock().await;
        let cached = if let Some(tok) = guard.as_ref() {
            Some(tok.clone())
        } else if !self.config.no_token_cache {
            self.read_disk_cache().ok().flatten()
        } else {
            None
        };

        let now = Utc::now();
        let (has_cached_token, token_valid, expires_at, remaining_seconds) = match cached {
            Some(tok) => {
                let rem = (tok.expires_at - now).num_seconds();
                (true, !is_expiring_soon(tok.expires_at), Some(tok.expires_at), Some(rem))
            }
            None => (false, false, None, None),
        };

        let configured = self.config.base_url.is_some()
            && self.config.client_id.is_some()
            && self
                .config
                .client_secret
                .as_ref()
                .is_some_and(|s| !s.is_empty());

        Ok(AuthStatus {
            configured,
            base_url: self.config.base_url.clone(),
            client_id_masked: self.config.client_id.as_deref().map(mask_id),
            token_path: self.config.token_path.clone(),
            has_cached_token,
            token_valid,
            expires_at,
            remaining_seconds,
            cache_path: self.config.token_cache_path.display().to_string(),
            cache_enabled: !self.config.no_token_cache,
            warnings: self.config.warnings.clone(),
        })
    }

    pub async fn clear_cache(&self) -> Result<bool> {
        let mut guard = self.in_memory.lock().await;
        *guard = None;
        if self.config.no_token_cache || !self.config.token_cache_path.exists() {
            return Ok(false);
        }
        let key = self.cache_key();
        let raw = fs::read_to_string(&self.config.token_cache_path).unwrap_or_default();
        if raw.trim().is_empty() {
            return Ok(false);
        }
        let mut map: HashMap<String, CachedToken> = serde_json::from_str(&raw).unwrap_or_default();
        let removed = map.remove(&key).is_some();
        if removed {
            self.save_cache_map(&map)?;
        }
        Ok(removed)
    }

    async fn fetch_new_token(&self) -> Result<CachedToken> {
        let (base_url, client_id, client_secret) = self.config.require_auth()?;
        let token_path = if self.config.token_path.starts_with('/') {
            self.config.token_path.as_str()
        } else {
            "/iso/oauth2/token"
        };
        let url = format!("{base_url}{token_path}");

        let mut form: Vec<(&str, &str)> = vec![
            ("grant_type", "client_credentials"),
            ("client_id", client_id),
            ("client_secret", client_secret.expose()),
        ];
        if let Some(tenant) = self.config.tenant.as_deref() {
            form.push(("tenant", tenant));
        }

        let resp = self
            .http
            .post(&url)
            .form(&form)
            .send()
            .await
            .with_context(|| format!("OAuth 2.0 token request failed against {url}"))?;

        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            let safe_body = redact_secrets(&body, &self.config.secrets_to_redact());
            bail!("OAuth 2.0 authentication failed ({status}) at {token_path}: {safe_body}");
        }

        let parsed: TokenApiResponse = serde_json::from_str(&body)
            .context("failed parsing OAuth 2.0 token JSON response")?;
        if parsed.access_token.trim().is_empty() {
            bail!("OAuth 2.0 response contained an empty access_token");
        }

        let ttl = parsed.expires_in.max(1);
        Ok(CachedToken {
            access_token: parsed.access_token,
            expires_at: Utc::now() + Duration::seconds(ttl),
            token_type: parsed.token_type,
        })
    }

    fn cache_key(&self) -> String {
        format!(
            "{}::{}",
            self.config.base_url.as_deref().unwrap_or("unset"),
            self.config.client_id.as_deref().unwrap_or("unset")
        )
    }

    fn read_disk_cache(&self) -> Result<Option<CachedToken>> {
        let path = &self.config.token_cache_path;
        if !path.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(path)
            .with_context(|| format!("failed reading token cache {}", path.display()))?;
        if raw.trim().is_empty() {
            return Ok(None);
        }
        let map: HashMap<String, CachedToken> = match serde_json::from_str(&raw) {
            Ok(m) => m,
            Err(_) => return Ok(None),
        };
        Ok(map.get(&self.cache_key()).cloned())
    }

    fn write_disk_cache(&self, token: &CachedToken) -> Result<()> {
        let path = &self.config.token_cache_path;
        let mut map: HashMap<String, CachedToken> = if path.exists() {
            fs::read_to_string(path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        } else {
            HashMap::new()
        };
        map.insert(self.cache_key(), token.clone());
        self.save_cache_map(&map)
    }

    fn save_cache_map(&self, map: &HashMap<String, CachedToken>) -> Result<()> {
        let path = &self.config.token_cache_path;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("failed creating cache dir {}", parent.display()))?;
        }
        let json = serde_json::to_string_pretty(map)?;
        write_restricted_file(path, json.as_bytes())
    }
}

pub fn is_expiring_soon(expires_at: DateTime<Utc>) -> bool {
    expires_at <= Utc::now() + Duration::seconds(TOKEN_REFRESH_BUFFER_SECS)
}

fn mask_id(id: &str) -> String {
    let chars: Vec<char> = id.chars().collect();
    if chars.len() <= 6 {
        return "***".to_string();
    }
    let prefix: String = chars.iter().take(4).collect();
    let suffix: String = chars.iter().skip(chars.len() - 2).collect();
    format!("{prefix}…{suffix}")
}

#[cfg(unix)]
fn write_restricted_file(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let mut file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("failed opening {} with 0600 permissions", path.display()))?;
    file.write_all(bytes)?;
    Ok(())
}

#[cfg(not(unix))]
fn write_restricted_file(path: &Path, bytes: &[u8]) -> Result<()> {
    fs::write(path, bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_buffer_triggers_within_60_seconds() {
        let soon = Utc::now() + Duration::seconds(45);
        let safe = Utc::now() + Duration::seconds(120);
        assert!(is_expiring_soon(soon));
        assert!(!is_expiring_soon(safe));
    }

    #[test]
    fn mask_id_hides_middle() {
        assert_eq!(mask_id("1234567890"), "1234…90");
        assert_eq!(mask_id("abc"), "***");
    }
}
