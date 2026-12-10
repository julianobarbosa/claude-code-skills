---
name: senhasegura
version: 1.0.0
description: "Senhasegura (Segura) PAM, A2A, DSM, MySafe, and Certificate Manager API integration with Rust CLI, offline API catalog, Rust MCP server, workflows, samples, and security best practices. USE WHEN senhasegura, segura, A2A API, PAM Core, DSM CLI, runb, MySafe, ExternalSecret senhasegura, /iso/coe/senha, /api/v2/pam, custody release, senhasegura-rs, senhasegura MCP, SCIM. NOT FOR HashiCorp Vault, AWS Secrets Manager, Azure Key Vault, 1Password, or generic OAuth 2.0."
metadata:
  short-description: "Senhasegura (Segura) API integration in Rust: offline API catalog, custody-safe CLI, MCP server, workflows, and samples."
evals:
  deterministic:
    - command: "bun test ./skills/Senhasegura/Tools/Senhasegura.test.ts"
      falsifier: "any senhasegura-rs offline catalog search, HTTPS check, or write/delete safety gate test fails"
    - command: "CARGO_TARGET_DIR=$HOME/.local/share/senhasegura-rs/target cargo test --offline --manifest-path skills/Senhasegura/Tools/senhasegura-rs/Cargo.toml"
      falsifier: "any Rust unit or loopback mock integration test (token cache, 429 retry, custody release, MCP stdio) fails"
    - command: "bun LIFEOS/TOOLS/IntentLint.ts skills/Senhasegura --strict"
      falsifier: "IntentLint exits nonzero for missing routes, invalid intent anatomy, or missing contents lines"
---

# Senhasegura

**Skill Type:** Library/API Reference (Type 1) + Data Fetching (Type 3).

Rust-first integration suite for the **Senhasegura (Segura)** Privileged Access Management platform based on <https://docs.senhasegura.io/docs/about-senhasegura-apis>. Pairs a compiled Rust CLI and native stdio MCP server (`Tools/senhasegura-rs`, invoked via `Tools/Senhasegura.ts`) with an offline v1/v2 API catalog, custody-safe PAM operations, OAuth 2.0 token caching, runnable Rust SDK examples (`Samples/rust-sdk/`), and CI/CD + Kubernetes ESO workflows.

## Ideal State

- Every Senhasegura API endpoint (`/iso/*`, `/api/*`, `/api/v2/*`), required A2A authorization scope, and custody rule is verified against `Tools/Senhasegura.ts catalog-search` and `References/ApiCatalog.md` before calling or writing code.
- Live calls and generated Rust/CI/Kubernetes artifacts enforce read-only defaults, explicit write/delete gates, automatic PAM custody release (`DELETE /iso/pam/credential/custody/{id}` or v2 `checkin`), `expires_in - 60s` token caching, `zeroize`-backed secret masking, and production TLS CA verification.

## Intent Routing

| Intent | Trigger | File |
|---|---|---|
| **DiscoverApi** | "find senhasegura endpoint", "catalog-search", "v2 PAM API", "MySafe/DSM/Cert endpoint" | `Intents/DiscoverApi.md` |
| **CallApi** | "call senhasegura", "get password", "release custody", "list credentials", "auth status" | `Intents/CallApi.md` |
| **ManageSecrets** | "setup A2A", "sync secrets to Kubernetes", "ESO", "dsm runb", "rotate password/SSH key" | `Intents/ManageSecrets.md` |
| **BuildRustIntegration** | "integrate senhasegura in Rust", "custody guard in Rust", "senhasegura Rust SDK" | `Intents/BuildRustIntegration.md` |
| **RunMcpServer** | "senhasegura MCP", "run MCP server", "configure Claude Code MCP for senhasegura" | `Intents/RunMcpServer.md` |

| Resource / Reference | Read when | File |
|---|---|---|
| **API Catalog (v1 & v2)** | Checking A2A, PAM Core v1/v2, Platform, DSM, MySafe, Certificate Manager, SCIM, and Dashboards endpoints | `References/ApiCatalog.md` |
| **Authentication** | Setting up OAuth 2.0, token caching, A2A IP egress rules, AWS Signature, or migrating OAuth 1.0 | `References/Authentication.md` |
| **Security Best Practices** | Reviewing least-privilege A2A scoping, RAII custody invariants, Rust memory zeroization, TLS pinning, and audit logs | `References/SecurityBestPractices.md` |
| **DSM & Kubernetes (ESO)** | Running `dsm runb`, configuring `mapping.json`, or deploying `SecretStore` / `ExternalSecret` | `References/DsmAndKubernetes.md` |
| **Rust SDK Guide** | Writing async Rust clients (`reqwest` + `rustls`, `zeroize`, `with_password`, `ETag`/`If-Match`, `429` backoff) | `References/RustSdk.md` |
| **Troubleshooting** | Diagnosing `401`/`403`/`IP not allowed`, custody deadlocks, ESO errors, or `429` throttling | `References/Troubleshooting.md` |
| **CLI Reference** | Inspecting subcommands, safety flags, env vars, and exit codes of `Tools/Senhasegura.ts` | `Tools/Senhasegura.help.md` |
| **Skill Setup** | Building `senhasegura-rs` and configuring `SENHASEGURA_*` env vars | `Setup.md` |
| **Samples Library** | Adapting runnable Rust SDK binaries (`Samples/rust-sdk/`), CI/CD pipelines (`Samples/ci-cd/`), Kubernetes ESO manifests (`Samples/kubernetes/`), or DSM configs (`Samples/dsm/`) | `Samples/` |

## Data & Config

Personal config and non-secret environment defaults live in `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Senhasegura/` (read at run time), while Cargo build artifacts (`target/`), compiled `senhasegura-rs` binary (`bin/`), and `0600` token cache (`token-cache.json`) stay outside git under `$XDG_DATA_HOME/senhasegura-rs` (`$SENHASEGURA_DATA_DIR`). Credentials (`SENHASEGURA_URL`, `SENHASEGURA_CLIENT_ID`, `SENHASEGURA_CLIENT_SECRET`) stay in `~/.claude/.env`, CI secret stores, or a `chmod 600` `~/.senhasegura/config.yaml` — never inside the skill directory.

## Gotchas

- **2026-07-03 — `/iso/coe/senha` auto-locks custody:** `GET /iso/coe/senha?credentialId=N` puts the credential into custody; failing to call `DELETE /iso/pam/credential/custody/N` (or v2 `POST /api/v2/pam/credentials/N/checkin`) deadlocks concurrent jobs. Always use `pam with-password` or `with_password(...)`.
- **2026-07-03 — Token TTL & scope freezing:** OAuth 2.0 tokens (`3600s` TTL) freeze A2A permissions at issuance and should refresh at `expires_in - 60s` rather than on `401` retry storms; run `auth token --refresh` after changing console A2A permissions.
- **2026-07-03 — Mixed `/iso/`, `/api/`, and `/api/v2/` paths:** `/iso/coe/senha` and `/iso/oauth2/token` use `/iso/`, `/api/pam/credential/{id}` returns metadata only (no password), Certificate Manager uses `/api/certificate/*`, and Segura 4.2+ canonical resources use `/api/v2/pam/*` and `/api/v2/platform/devices`.
- **2026-07-03 — Egress NAT IP allowlisting:** A2A IP restrictions evaluate the HTTP source IP arriving at senhasegura (Kubernetes cluster NAT or CI runner egress, not pod IP). Mismatches cause `IP not allowed` or ESO `could not get provider client`.
- **2026-07-03 — `dsm runb` `.runb.vars` and `--tool-name`:** `dsm runb` writes `.runb.vars` in `cwd` (run inside `mktemp -d` or set `SENHASEGURA_SECRETS_FILE`), and `--tool-name` (`github`, `azure-devops`, `gitlab`, `linux`) must match the CI runner or log masking fails.
- **2026-07-03 — ESO exact provider casing:** In `SecretStore`/`ClusterSecretStore`, provider key `senhasegura` must be lowercase and `module: DSM` must be uppercase, or ESO fails silently with `provider not found`.

## Examples

**Example 1: Offline endpoint discovery and custody-safe password check**
```
User: "Find the PAM custody checkout endpoint and safely verify credential 123"
→ DiscoverApi runs `bun skills/Senhasegura/Tools/Senhasegura.ts catalog-search --query "custody senha" --module pam`
→ CallApi runs `bun skills/Senhasegura/Tools/Senhasegura.ts pam with-password 123`
→ Checks out `/iso/coe/senha`, immediately releases custody via `DELETE /iso/pam/credential/custody/123`, and reports `[REDACTED]` + `custody_released: true`
```

**Example 2: Build a Rust service with OAuth 2.0 caching and RAII custody release**
```
User: "Write a Rust worker that reads a PAM database password safely and handles 429 throttling"
→ BuildRustIntegration reads `References/RustSdk.md` and `Samples/rust-sdk/src/bin/custody_password.rs`
→ Ships async `SenhaseguraSdk` client using `rustls-tls`, `SecretString` (`zeroize`), `expires_in - 60s` token cache, `with_password`, and `Retry-After` backoff
```

**Example 3: Wire Kubernetes External Secrets Operator to DSM**
```
User: "Sync DSM secrets into Kubernetes without hardcoding creds or disabling TLS"
→ ManageSecrets uses `Samples/kubernetes/SecretStoreExample.yaml` and `ExternalSecretExample.yaml`
→ Enforces lowercase `senhasegura` + uppercase `DSM`, mounted enterprise CA bundle, egress NAT IP allowlist, and `resourceNames` pod RBAC
```
