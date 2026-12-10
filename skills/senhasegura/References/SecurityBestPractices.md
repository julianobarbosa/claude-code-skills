# Security Best Practices

**Contents:** Least-Privilege A2A Design · Custody Lifecycle Invariants · Rust Memory & Error Hygiene · Transport & TLS Hardening · CI/CD & Kubernetes Guardrails · Auditing & Segregation of Duties

Security architecture and operational controls derived from <https://docs.senhasegura.io/docs/about-senhasegura-apis> and hard-won PAM integration failures.

## Least-Privilege A2A Design

- **One A2A authorization per application/service:** Never reuse one `client_id`/`client_secret` across multiple apps or environments; isolated authorizations enable clean audit trails and single-service revocation.
- **One credential (or tight tag filter) per authorization:** Limit PAM Core authorizations via credential filters and separate `Read` vs `Read and Write` authorizations.
- **Strict IP allowlisting:** Bind each authorization to the exact egress NAT IP(s) of the calling runner or cluster.
- **Segregation of duties:** Separate the teams/identities that manage A2A authorizations and encryption policies from the applications consuming decrypted secrets.
- **Dynamic runtime retrieval:** Fetch secrets at execution time rather than persisting decrypted credentials in `.env` files, images, or git-tracked config.

## Custody Lifecycle Invariants

`GET /iso/coe/senha?credentialId={id}` **automatically locks the credential into custody**. Forgetting to release it deadlocks concurrent jobs and leaves the vault item locked until manual intervention.

- **Always wrap checkout + use + release in an RAII guard or `with_password` closure:** Never expose a naked `get_password()` without pairing it with `DELETE /iso/pam/credential/custody/{id}` (v1) or `POST /api/v2/pam/credentials/{id}/checkin` (v2).
- **Release even on error:** If your database connection or downstream step fails, custody MUST still be released before propagating the error.
- **Keep leases short:** Never hold custody across long batch jobs or sleep intervals; fetch, connect/use, and release immediately.

## Rust Memory & Error Hygiene

- **Zeroize secrets on drop:** Wrap `client_secret`, `access_token`, retrieved passwords, and SSH private keys in `zeroize::Zeroizing<String>` (as `SecretString` in `Tools/senhasegura-rs` and `Samples/rust-sdk/src/lib.rs`).
- **Redact `Debug` and `Display`:** Implement custom `Debug`/`Display` on secret wrappers printing `[REDACTED]`, and pass error bodies through `redact_secrets()` before logging or returning to callers.
- **Never put tokens or secrets in URLs:** Send `Authorization: Bearer <token>` headers only; disable automatic HTTP redirects (`reqwest::redirect::Policy::none()`) so bearer headers never leak across cross-host redirects.
- **Enforce HTTPS:** Reject `http://` base URLs for any non-loopback host (`127.0.0.1` / `localhost` allowed only for local mock test servers).
- **Restrict local cache/config files:** Store `~/.senhasegura/config.yaml` and token caches with `0600` permissions; never write secrets to world-readable `/tmp` files without `0600` mode and guaranteed cleanup.

## Transport & TLS Hardening

- **Mount enterprise CA bundles via `SENHASEGURA_CA_BUNDLE` (or ESO `ca` field):** Most internal senhasegura appliances use private PKI.
- **Never disable TLS verification in production:** `SENHASEGURA_INSECURE=true` / `ignoreSslCertificate: true` is strictly for local debugging and emits a loud stderr warning in `senhasegura-rs`.
- **Use `rustls-tls`:** Avoids system OpenSSL version drift across Linux/macOS/container builds.

## CI/CD & Kubernetes Guardrails

- **Run `dsm runb` inside an isolated temp directory:** `dsm runb` writes `.runb.vars` in the current working directory. Set `SENHASEGURA_SECRETS_FILE=/tmp/runb.$$.vars` or `cd` to a temp directory, and clean up in `if: always()` / `after_script` / `condition: always()`.
- **Match `--tool-name` to the CI runner:** Pass `github`, `azure-devops`, `gitlab`, or `linux` accurately; using `linux` on GitHub/Azure/GitLab disables runner secret masking and leaks secrets to CI logs.
- **Lock down Kubernetes `Secret` RBAC:** Grant `get` only on named `Secret` resources (`resourceNames: [...]`), never cluster-wide `list` or `ClusterSecretStore` without namespace selectors.

## Auditing & Segregation of Duties

- **Reports -> API Audit:** Verify caller source IP, client ID, HTTP status codes, and `429` throttling events.
- **Reports -> Access Logs:** Audit password checkouts and detect orphaned custody locks.
- **Correlate `X-Request-Id`:** Log `X-Request-Id` from v2 responses alongside application correlation IDs (never logging payloads or bearer headers).
