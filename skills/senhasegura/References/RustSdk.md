# Rust SDK & Integration Guide

**Contents:** Crate Stack · Singleton Client & Token Cache · RAII Custody Guard · Optimistic Concurrency (`ETag` / `If-Match`) · Throttling & Retries · Runnable Samples

Idiomatic async Rust patterns for integrating with Senhasegura (Segura) A2A, PAM Core v1/v2, DSM, MySafe, and Certificate Manager APIs, matching `Samples/rust-sdk/` and `Tools/senhasegura-rs/`.

## Crate Stack

```toml
[dependencies]
anyhow = "1"
chrono = { version = "0.4", features = ["serde"] }
rand = "0.8"
reqwest = { version = "0.12", default-features = false, features = ["rustls-tls", "json"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1", features = ["full"] }
url = "2"
zeroize = { version = "1", features = ["derive"] }
```

Use `reqwest` with `rustls-tls` and `reqwest::redirect::Policy::none()` so containers require no system OpenSSL and bearer headers are never forwarded across cross-origin redirects.

## Singleton Client & Token Cache

Construct `SenhaseguraSdk` once at startup (wrapping `reqwest::Client` connection pool + `Arc<Mutex<Option<(String, DateTime<Utc>)>>>`) and clone it across async tasks. Refresh tokens when `expires_at <= Utc::now() + Duration::seconds(60)` rather than issuing a new token per request.

## RAII Custody Guard

Wrap `/iso/coe/senha?credentialId={id}` inside an async closure (`with_password`) or an explicit `CustodyLease` whose `Drop` implementation flags unreleased leases on `stderr`, always running `DELETE /iso/pam/credential/custody/{id}` (v1) or `POST /api/v2/pam/credentials/{id}/checkin` (v2) even when downstream DB/SSH operations fail.

## Optimistic Concurrency (`ETag` / `If-Match`)

When updating v2 resources such as `/api/v2/pam/access-policies/{id}`, read the `ETag` response header from `GET` first and send `If-Match: <etag>` on `PUT` or `PATCH` so concurrent policy edits never silently clobber each other.

## Throttling & Retries

Retry `429 Too Many Requests` and transient `5xx` responses with `Retry-After` (capped at 60s) or exponential backoff + jitter (`2^attempt` seconds + random jitter, bounded to 4-5 attempts).

## Runnable Samples

Build and check all sample binaries in `Samples/rust-sdk/`:

- `Samples/rust-sdk/src/lib.rs` — Reusable `SenhaseguraSdk` with `SecretString`, `0600`/HTTPS checks, token cache, `with_password`, and `429` backoff.
- `Samples/rust-sdk/src/bin/auth_and_list.rs` — OAuth 2.0 `client_credentials` + `GET /api/v2/pam/credentials`.
- `Samples/rust-sdk/src/bin/custody_password.rs` — Custody-safe `/iso/coe/senha` checkout + `DELETE /iso/pam/credential/custody/{id}`.
- `Samples/rust-sdk/src/bin/ssh_key_rotate.rs` — Async `POST /api/v2/pam/ssh-keys/{id}/rotate` + polling `/api/v2/pam/jobs/{job-id}`.
- `Samples/rust-sdk/src/bin/dsm_and_mysafe.rs` — Reading DSM secrets, MySafe notes, and MySafe API secrets.
- `Samples/rust-sdk/src/bin/cert_and_audit.rs` — Auditing `/api/v2/pam/sessions`, `ETag`/`If-Match` policy update, and Certificate Manager status check.
