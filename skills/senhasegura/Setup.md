# Senhasegura Skill Setup

**Contents:** What it does · Fill in · Accounts and secrets · Prove it works

Build and configure the `senhasegura-rs` Rust CLI and native MCP server while keeping Cargo build artifacts and restricted (`0600`) token caches outside git.

## What it does

The `senhasegura` skill pairs a compiled Rust CLI and MCP server (`Tools/senhasegura-rs`, invoked via `Tools/Senhasegura.ts`) with an offline API catalog (`docs.senhasegura.io`), custody-safe PAM Core v1/v2 workflows, DSM/MySafe/Certificate Manager integrations, and runnable Rust/CI/Kubernetes samples (`Samples/`).

## Fill in

- **Runtime data directory (binary, build target, `0600` token cache):** `$XDG_DATA_HOME/senhasegura-rs` (defaults to `$HOME/.local/share/senhasegura-rs`), overridable with `SENHASEGURA_DATA_DIR`.
- **Optional YAML config file:** `$HOME/.senhasegura/config.yaml` (`chmod 600`) or `SENHASEGURA_CONFIG_FILE=/path/to/config.yaml` (see `Samples/dsm/DsmConfigExample.yaml`).
- **Optional LifeOS user customizations:** `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Senhasegura/` (`Config.md` or `PREFERENCES.md`) for non-secret environment defaults.

## Accounts and secrets

Store credentials in `~/.claude/.env`, CI/CD secret stores, or a `0600` config file — never inside the skill directory or source code:

| Variable | Purpose | Default |
|---|---|---|
| `SENHASEGURA_URL` | HTTPS base URL of your Segura/senhasegura appliance | unset (required for live calls) |
| `SENHASEGURA_CLIENT_ID` | A2A / MySafe OAuth 2.0 client ID | unset |
| `SENHASEGURA_CLIENT_SECRET` | A2A / MySafe OAuth 2.0 client secret | unset |
| `SENHASEGURA_TENANT` | Optional tenant slug for direct-IP or multi-tenant calls | unset |
| `SENHASEGURA_TOKEN_PATH` | OAuth 2.0 token path (`/iso/oauth2/token` or `/api/oauth2/token`) | `/iso/oauth2/token` |
| `SENHASEGURA_CA_BUNDLE` | Path to internal enterprise PEM CA bundle | system/webpki roots |
| `SENHASEGURA_INSECURE` | Disable TLS verification (`true` for local debug only) | `false` |
| `SENHASEGURA_NO_TOKEN_CACHE` | Disable `0600` on-disk token cache | `false` |
| `SENHASEGURA_MCP_ALLOW_WRITES` | Enable write rotation tools in `mcp` server mode | `false` |

## Prove it works

Run offline API discovery, wrapper safety tests, and Rust unit + loopback mock integration tests without network access or live credentials:

```bash
bun Tools/Senhasegura.ts catalog-search --query "custody senha" --module pam
bun test ./Tools/Senhasegura.test.ts
CARGO_TARGET_DIR=$HOME/.local/share/senhasegura-rs/target cargo test --offline --manifest-path Tools/senhasegura-rs/Cargo.toml
CARGO_TARGET_DIR=$HOME/.local/share/senhasegura-rs/target cargo check --offline --manifest-path Samples/rust-sdk/Cargo.toml --bins
```
