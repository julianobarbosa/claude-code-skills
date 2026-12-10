use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use url::Url;
use zeroize::Zeroizing;

/// Memory-zeroized secret string that never prints its inner value in `Debug` or `Display`.
#[derive(Clone)]
pub struct SecretString(Zeroizing<String>);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(Zeroizing::new(value.into()))
    }

    pub fn expose(&self) -> &str {
        self.0.as_str()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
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

#[derive(Debug, Deserialize, Default)]
struct YamlConfig {
    #[serde(rename = "SENHASEGURA_URL")]
    url: Option<String>,
    #[serde(rename = "SENHASEGURA_CLIENT_ID")]
    client_id: Option<String>,
    #[serde(rename = "SENHASEGURA_CLIENT_SECRET")]
    client_secret: Option<String>,
    #[serde(rename = "SENHASEGURA_TENANT")]
    tenant: Option<String>,
    #[serde(rename = "SENHASEGURA_CA_BUNDLE")]
    ca_bundle: Option<String>,
    #[serde(rename = "SENHASEGURA_TIMEOUT")]
    timeout: Option<u64>,
    #[serde(rename = "SENHASEGURA_INSECURE")]
    insecure: Option<bool>,
}

/// Runtime configuration resolved from environment variables and optional YAML config file.
/// Precedence: environment variables > explicit `SENHASEGURA_CONFIG_FILE` > `~/.senhasegura/config.yaml`.
#[derive(Debug, Clone)]
pub struct Config {
    pub base_url: Option<String>,
    pub client_id: Option<String>,
    pub client_secret: Option<SecretString>,
    pub tenant: Option<String>,
    pub token_path: String,
    pub ca_bundle: Option<PathBuf>,
    pub insecure_tls: bool,
    pub timeout_secs: u64,
    pub max_retries: u32,
    pub data_dir: PathBuf,
    pub token_cache_path: PathBuf,
    pub no_token_cache: bool,
    pub warnings: Vec<String>,
}

impl Config {
    pub fn load() -> Result<Self> {
        let mut warnings = Vec::new();
        let data_dir = resolve_data_dir();
        let token_cache_path = env_nonempty("SENHASEGURA_TOKEN_CACHE_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("token-cache.json"));

        let yaml_cfg = load_yaml_config(&mut warnings)?;

        let raw_url = env_nonempty("SENHASEGURA_URL").or(yaml_cfg.url);
        let base_url = match raw_url {
            Some(u) => Some(normalize_base_url(&u)?),
            None => None,
        };

        let client_id = env_nonempty("SENHASEGURA_CLIENT_ID").or(yaml_cfg.client_id);
        let client_secret = env_nonempty("SENHASEGURA_CLIENT_SECRET")
            .or(yaml_cfg.client_secret)
            .map(SecretString::new);
        let tenant = env_nonempty("SENHASEGURA_TENANT").or(yaml_cfg.tenant);
        let token_path = env_nonempty("SENHASEGURA_TOKEN_PATH")
            .unwrap_or_else(|| "/iso/oauth2/token".to_string());

        let ca_bundle = env_nonempty("SENHASEGURA_CA_BUNDLE")
            .or(yaml_cfg.ca_bundle)
            .map(PathBuf::from);

        let insecure_tls = env_bool("SENHASEGURA_INSECURE")
            .or(yaml_cfg.insecure)
            .unwrap_or(false);

        let timeout_secs = env_nonempty("SENHASEGURA_TIMEOUT_SECS")
            .or_else(|| env_nonempty("SENHASEGURA_TIMEOUT"))
            .and_then(|v| v.parse::<u64>().ok())
            .or(yaml_cfg.timeout)
            .unwrap_or(30)
            .max(1);

        let max_retries = env_nonempty("SENHASEGURA_MAX_RETRIES")
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(4);

        let no_token_cache = env_bool("SENHASEGURA_NO_TOKEN_CACHE").unwrap_or(false);

        Ok(Self {
            base_url,
            client_id,
            client_secret,
            tenant,
            token_path,
            ca_bundle,
            insecure_tls,
            timeout_secs,
            max_retries,
            data_dir,
            token_cache_path,
            no_token_cache,
            warnings,
        })
    }

    pub fn require_auth(&self) -> Result<(&str, &str, &SecretString)> {
        let url = self
            .base_url
            .as_deref()
            .context("SENHASEGURA_URL is not set")?;
        let client_id = self
            .client_id
            .as_deref()
            .context("SENHASEGURA_CLIENT_ID is not set")?;
        let client_secret = self
            .client_secret
            .as_ref()
            .filter(|s| !s.is_empty())
            .context("SENHASEGURA_CLIENT_SECRET is not set")?;
        Ok((url, client_id, client_secret))
    }

    pub fn secrets_to_redact(&self) -> Vec<String> {
        self.client_secret
            .iter()
            .map(|s| s.expose().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    }
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn env_bool(name: &str) -> Option<bool> {
    env_nonempty(name).map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

fn resolve_data_dir() -> PathBuf {
    if let Some(dir) = env_nonempty("SENHASEGURA_DATA_DIR") {
        return PathBuf::from(dir);
    }
    if let Some(xdg) = env_nonempty("XDG_DATA_HOME") {
        return PathBuf::from(xdg).join("senhasegura-rs");
    }
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("senhasegura-rs")
}

fn load_yaml_config(warnings: &mut Vec<String>) -> Result<YamlConfig> {
    let explicit = env_nonempty("SENHASEGURA_CONFIG_FILE").map(PathBuf::from);
    let path = match explicit {
        Some(p) => {
            if !p.exists() {
                bail!("SENHASEGURA_CONFIG_FILE does not exist: {}", p.display());
            }
            p
        }
        None => {
            let Some(home) = dirs::home_dir() else {
                return Ok(YamlConfig::default());
            };
            let default_path = home.join(".senhasegura").join("config.yaml");
            if !default_path.exists() {
                return Ok(YamlConfig::default());
            }
            default_path
        }
    };

    check_config_permissions(&path, warnings);
    let content = fs::read_to_string(&path)
        .with_context(|| format!("failed reading config file {}", path.display()))?;
    let parsed: YamlConfig = serde_yaml_ng::from_str(&content)
        .with_context(|| format!("invalid YAML in {}", path.display()))?;
    Ok(parsed)
}

#[cfg(unix)]
fn check_config_permissions(path: &Path, warnings: &mut Vec<String>) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = fs::metadata(path) {
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            warnings.push(format!(
                "config file {} has permissive mode {:04o}; recommend chmod 600",
                path.display(),
                mode
            ));
        }
    }
}

#[cfg(not(unix))]
fn check_config_permissions(_path: &Path, _warnings: &mut Vec<String>) {}

/// Validates and normalizes `SENHASEGURA_URL`.
/// Enforces HTTPS for non-loopback hosts and strips embedded credentials, queries, and trailing slashes.
pub fn normalize_base_url(raw: &str) -> Result<String> {
    let parsed = Url::parse(raw.trim()).with_context(|| format!("invalid SENHASEGURA_URL: {raw}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        bail!("SENHASEGURA_URL must not contain embedded userinfo credentials");
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        bail!("SENHASEGURA_URL must not contain query parameters or fragments");
    }
    let host = parsed
        .host_str()
        .context("SENHASEGURA_URL must include a hostname")?;
    let is_loopback = matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]");
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        "http" => bail!("refusing plaintext http:// for non-loopback host {host}; use https://"),
        other => bail!("unsupported SENHASEGURA_URL scheme: {other}"),
    }

    let trimmed = parsed.as_str().trim_end_matches('/').to_string();
    Ok(trimmed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_string_never_leaks_in_debug_or_display() {
        let secret = SecretString::new("super-secret-value-123");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(format!("{secret}"), "[REDACTED]");
        assert_eq!(secret.expose(), "super-secret-value-123");
    }

    #[test]
    fn normalize_url_rejects_remote_http_and_userinfo() {
        assert!(normalize_base_url("http://vault.example.com").is_err());
        assert!(normalize_base_url("https://user:pass@vault.example.com").is_err());
        assert!(normalize_base_url("https://vault.example.com/?token=123").is_err());
        assert_eq!(
            normalize_base_url("https://vault.example.com/").unwrap(),
            "https://vault.example.com"
        );
        assert_eq!(
            normalize_base_url("http://127.0.0.1:8080/").unwrap(),
            "http://127.0.0.1:8080"
        );
    }
}
