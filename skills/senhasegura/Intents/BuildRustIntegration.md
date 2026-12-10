# BuildRustIntegration

Production-grade Rust client code for Senhasegura (Segura) using `reqwest` (`rustls-tls`), `zeroize`-backed secret wrappers, `expires_in - 60s` OAuth 2.0 token caching, RAII custody release, and `429 Retry-After` backoff.

## Ideal State

- Generated or reviewed Rust code constructs a single shared HTTP/auth client (`Arc`/app state), caches OAuth 2.0 tokens with a `60s` pre-expiry refresh buffer, disables cross-origin redirects (`Policy::none()`), enforces HTTPS + enterprise CA support (`SENHASEGURA_CA_BUNDLE`), and handles `429 Retry-After` / `5xx` exponential backoff with jitter.
- Every PAM Core `/iso/coe/senha` checkout uses an RAII `CustodyLease` / `with_password` closure that releases custody (`DELETE /iso/pam/credential/custody/{id}` or `POST /api/v2/pam/credentials/{id}/checkin`) on both `Ok` and `Err` paths, wraps secrets in `Zeroizing<String>` with `[REDACTED]` `Debug`/`Display`, and compiles cleanly (`cargo check`).

## Anti-criteria

- Never builds a structurally wrong Rust integration on speculation: when target API version (`v1` vs `v2`), module (`PAM Core`, `DSM`, `MySafe`, `Certificate Manager`), or TLS setup is unclear, asks at most three clarifying questions (with a `proceed` override) before editing project files; when workable yet ambiguous, ships best-effort with `"⚠️ Picking X over Y because R; redirect if wrong."`.
- Never writes a naked `get_password()` without pairing guaranteed custody release, never passes tokens in URLs, never disables TLS verification by default, and never logs or prints unredacted secrets in `Debug` or error chains.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Tool contract

Verify exact endpoint paths locally before generating Rust client calls, and verify sample builds offline:

```bash
bun skills/Senhasegura/Tools/Senhasegura.ts catalog-search --query "<operation>"
CARGO_TARGET_DIR=$HOME/.local/share/senhasegura-rs/target cargo check --offline --manifest-path skills/Senhasegura/Samples/rust-sdk/Cargo.toml --bins
```

### Intent-to-Flag Mapping

| User says | Sample / Module | Effect |
|---|---|---|
| "authenticate and list credentials in Rust" | `Samples/rust-sdk/src/bin/auth_and_list.rs` | Uses `SenhaseguraSdk` singleton + `/api/v2/pam/credentials` |
| "fetch PAM password safely in Rust" | `Samples/rust-sdk/src/bin/custody_password.rs` | Uses `with_password` RAII closure + `SecretString` (`zeroize`) |
| "rotate SSH key and poll async job" | `Samples/rust-sdk/src/bin/ssh_key_rotate.rs` | Triggers `/api/v2/pam/ssh-keys/{id}/rotate` and polls `/api/v2/pam/jobs/{job-id}` |
| "read DSM or MySafe secrets in Rust" | `Samples/rust-sdk/src/bin/dsm_and_mysafe.rs` | Calls `/api/dsm/secret`, `/api/mysafe/note`, `/api/mysafe/secretapi` |
| "audit sessions or update policy with ETag" | `Samples/rust-sdk/src/bin/cert_and_audit.rs` | Queries `/api/v2/pam/sessions` and sends `If-Match` on `PATCH` |

## References

- `References/RustSdk.md` — Crate stack, `SecretString`, RAII custody guard, `ETag`/`If-Match`, and retry design.
- `References/SecurityBestPractices.md` — Memory zeroization, error redaction, and TLS CA pinning.
- `Samples/rust-sdk/` — Compiling Rust SDK crate and five runnable binaries.
