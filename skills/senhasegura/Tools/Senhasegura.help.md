# Senhasegura CLI (`Tools/Senhasegura.ts`)

**Contents:** Synopsis · Subcommands · Safety Flags · Environment Variables · Exit Codes

Builds (when missing or `--rebuild`) and runs the compiled Rust `senhasegura-rs` binary, keeping `CARGO_TARGET_DIR`, compiled binaries, and restricted (`0600`) token caches outside git under `$SENHASEGURA_DATA_DIR` (`$XDG_DATA_HOME/senhasegura-rs`).

## Synopsis

```bash
bun Tools/Senhasegura.ts [--rebuild] <subcommand> [flags]
```

## Subcommands

| Subcommand | Purpose | Auth Required |
|---|---|---|
| `catalog-search [--query <q>] [--module <m>] [--method <M>] [--api-version v1\|v2] [--limit N] [--output json\|table]` | Search offline Senhasegura API catalog across A2A, PAM v1/v2, DSM, MySafe, Certs, SCIM, Dashboards | No |
| `auth status` | Show configured URL, masked client ID, and cached token status | No (reports config state) |
| `auth token [--refresh] [--raw]` | Acquire or reuse OAuth 2.0 `client_credentials` token (`expires_in - 60s` buffer) | Yes |
| `auth clear` | Remove cached token for the current `(base_url, client_id)` | No |
| `call <METHOD> <PATH> [--body <json>] [--header Name:Value ...] [--allow-writes] [--allow-delete --confirm-id <id>]` | Raw authenticated API request (read-only by default) | Yes |
| `pam list-credentials [--v2]` | List PAM Core credentials (metadata only) | Yes |
| `pam get-credential <ID> [--v2]` | Get credential metadata by ID | Yes |
| `pam with-password <ID> [--reveal-secret] [--v2-checkin]` | Checkout password via `/iso/coe/senha` and immediately release custody (`DELETE /iso/pam/credential/custody/{id}` or v2 checkin) | Yes |
| `pam release-custody <ID> [--v2-checkin]` | Manually release an orphaned custody lock | Yes |
| `pam rotate-credential <ID> [--v2] --allow-writes` | Trigger credential rotation | Yes |
| `pam list-ssh-keys [--v2]` | List registered SSH keys | Yes |
| `pam get-ssh-key <ID> [--v2] [--reveal-secret]` | Get SSH key (masks `private_key` and `passphrase` by default) | Yes |
| `pam rotate-ssh-key <ID> [--v2] --allow-writes` | Trigger SSH key rotation | Yes |
| `pam list-sessions` | List remote sessions (`GET /api/v2/pam/sessions`) | Yes |
| `pam get-job <JOB_ID>` | Poll async v2 rotation job (`GET /api/v2/pam/jobs/{job-id}`) | Yes |
| `dsm list-secrets [--application <app>]` | List DSM secrets | Yes |
| `dsm get-secret <IDENTIFIER> [--reveal-secret]` | Get DSM secret (masks secret values by default) | Yes |
| `mysafe list-passwords [--tag <t>] [--name <n>]` | List MySafe passwords | Yes |
| `mysafe get-password <ID> [--reveal-secret]` | Get MySafe password (masks `password` and `secret_key` by default) | Yes |
| `mysafe list-notes [--tag <t>]` | List MySafe notes | Yes |
| `mysafe list-secrets [--tag <t>]` | List MySafe API secrets | Yes |
| `cert request-status <REQUEST_ID>` | Check Certificate Manager signing request status | Yes |
| `mcp [--allow-writes]` | Run native Rust stdio JSON-RPC 2.0 MCP server | Only on live tool calls |

## Safety Flags

- **Read-only by default:** `GET`, `HEAD`, `OPTIONS` run without `--allow-writes`.
- **Write gate:** `POST`, `PUT`, `PATCH`, and `pam rotate-*` fail unless `--allow-writes` is passed after explicit user confirmation.
- **Delete gate:** `DELETE` on `call` requires `--allow-writes`, `--allow-delete`, and `--confirm-id <id>` matching the final path segment.
- **Secret masking:** `with-password`, `get-ssh-key`, `dsm get-secret`, and `mysafe get-password` mask secret fields unless `--reveal-secret` is explicitly passed.

## Environment Variables

- `SENHASEGURA_URL` — Base HTTPS URL (e.g. `https://senhasegura.example.com`; plaintext `http://` is blocked for non-loopback hosts).
- `SENHASEGURA_CLIENT_ID` — A2A / MySafe OAuth 2.0 client ID.
- `SENHASEGURA_CLIENT_SECRET` — A2A / MySafe OAuth 2.0 client secret.
- `SENHASEGURA_TENANT` — Optional tenant slug for multi-tenant or direct-IP setups.
- `SENHASEGURA_TOKEN_PATH` — Override OAuth token endpoint (default `/iso/oauth2/token`; newer v4+ / MySafe may use `/api/oauth2/token`).
- `SENHASEGURA_CA_BUNDLE` — Path to enterprise PEM CA bundle.
- `SENHASEGURA_INSECURE` — `true` disables TLS verification (local debugging only; emits stderr warning).
- `SENHASEGURA_CONFIG_FILE` — Optional YAML config path (defaults to `~/.senhasegura/config.yaml`; warns if mode is looser than `0600`).
- `SENHASEGURA_DATA_DIR` — Overrides `$XDG_DATA_HOME/senhasegura-rs`.
- `SENHASEGURA_NO_TOKEN_CACHE` / `SENHASEGURA_TOKEN_CACHE_PATH` — Disable or relocate `0600` token cache.
- `SENHASEGURA_MCP_ALLOW_WRITES` — Set `true` to expose write rotation tools in `mcp` mode.

## Exit Codes

- `0` — Success.
- `1` — Configuration error, blocked write/delete gate, HTTP/auth failure, or invalid arguments (structured JSON error emitted on stderr).
