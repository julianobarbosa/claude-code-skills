use anyhow::{Result, bail};
use reqwest::Method;

/// Controls which HTTP methods and endpoints may run through `call` or MCP tools.
#[derive(Debug, Clone, Copy)]
pub struct SafetyPolicy {
    pub allow_writes: bool,
    pub allow_delete: bool,
}

impl SafetyPolicy {
    pub fn check_http(
        &self,
        method: &Method,
        path: &str,
        confirm_id: Option<&str>,
    ) -> Result<()> {
        validate_endpoint_path(path)?;

        match *method {
            Method::GET | Method::HEAD | Method::OPTIONS => Ok(()),
            Method::POST | Method::PUT | Method::PATCH => {
                if !self.allow_writes {
                    bail!(
                        "write blocked: {method} {path} requires --allow-writes after explicit user confirmation"
                    );
                }
                Ok(())
            }
            Method::DELETE => {
                if !self.allow_writes || !self.allow_delete {
                    bail!(
                        "delete blocked: DELETE {path} requires both --allow-writes and --allow-delete with --confirm-id <id>"
                    );
                }
                let expected = confirm_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "delete blocked: DELETE {path} requires --confirm-id matching the target resource identifier"
                        )
                    })?;
                let segments: Vec<&str> = path
                    .split('?')
                    .next()
                    .unwrap_or(path)
                    .trim_end_matches('/')
                    .split('/')
                    .filter(|s| !s.is_empty())
                    .collect();
                if segments.last().copied() != Some(expected) {
                    bail!(
                        "delete blocked: --confirm-id '{expected}' does not match final path segment of '{path}'"
                    );
                }
                Ok(())
            }
            _ => bail!("unsupported HTTP method: {method}"),
        }
    }
}

/// Validates an API endpoint path against path-traversal, scheme injection, and header injection.
pub fn validate_endpoint_path(path: &str) -> Result<()> {
    let trimmed = path.trim();
    if !trimmed.starts_with('/') {
        bail!("endpoint path must start with '/': got '{trimmed}'");
    }
    if trimmed.contains("://") || trimmed.starts_with("//") {
        bail!("endpoint path must be relative, not a full URL: '{trimmed}'");
    }
    if trimmed.contains('\r') || trimmed.contains('\n') || trimmed.contains('\0') {
        bail!("endpoint path contains invalid control characters");
    }
    let path_only = trimmed.split('?').next().unwrap_or(trimmed);
    for seg in path_only.split('/') {
        if seg == ".." || seg.eq_ignore_ascii_case("%2e%2e") {
            bail!("endpoint path traversal ('..') is forbidden: '{trimmed}'");
        }
    }
    Ok(())
}

/// Replaces any known secret strings with `[REDACTED]` before emitting logs or error details.
pub fn redact_secrets(input: &str, secrets: &[String]) -> String {
    let mut out = input.to_string();
    for secret in secrets {
        if !secret.is_empty() && secret.len() >= 4 {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_only_by_default_blocks_writes_and_deletes() {
        let ro = SafetyPolicy {
            allow_writes: false,
            allow_delete: false,
        };
        assert!(ro.check_http(&Method::GET, "/api/v2/pam/credentials", None).is_ok());
        assert!(ro.check_http(&Method::POST, "/api/pam/credential", None).is_err());
        assert!(ro.check_http(&Method::PUT, "/api/v2/pam/access-policies/1", None).is_err());
        assert!(ro.check_http(&Method::DELETE, "/api/pam/credential/12", Some("12")).is_err());
    }

    #[test]
    fn delete_requires_both_flags_and_matching_confirm_id() {
        let writes_only = SafetyPolicy {
            allow_writes: true,
            allow_delete: false,
        };
        assert!(writes_only.check_http(&Method::DELETE, "/api/pam/credential/12", Some("12")).is_err());

        let del_policy = SafetyPolicy {
            allow_writes: true,
            allow_delete: true,
        };
        assert!(del_policy.check_http(&Method::DELETE, "/api/pam/credential/12", None).is_err());
        assert!(del_policy.check_http(&Method::DELETE, "/api/pam/credential/12", Some("99")).is_err());
        assert!(del_policy.check_http(&Method::DELETE, "/api/pam/credential/12", Some("12")).is_ok());
    }

    #[test]
    fn path_validation_rejects_traversal_and_absolute_urls() {
        assert!(validate_endpoint_path("https://evil.example.com/api").is_err());
        assert!(validate_endpoint_path("//evil.example.com/api").is_err());
        assert!(validate_endpoint_path("/api/../etc/passwd").is_err());
        assert!(validate_endpoint_path("/api/v2/pam/credentials?page=1").is_ok());
    }

    #[test]
    fn redact_secrets_masks_tokens_and_passwords() {
        let redacted = redact_secrets(
            "failed calling with tok=abc123xyz and secret=my-pass-99",
            &["abc123xyz".into(), "my-pass-99".into()],
        );
        assert_eq!(redacted, "failed calling with tok=[REDACTED] and secret=[REDACTED]");
    }
}
