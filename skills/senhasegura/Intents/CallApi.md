# CallApi

Custody-safe, read-by-default authenticated execution against Senhasegura (Segura) A2A, PAM Core, DSM, MySafe, and Certificate Manager APIs via `senhasegura-rs`.

## Ideal State

- Target appliance URL (`https://`), OAuth 2.0 token state (`auth status`), and endpoint path (`DiscoverApi`) are verified before issuing live calls, with tokens cached using the `expires_in - 60s` refresh buffer.
- Password retrievals execute exclusively through `pam with-password` (automatically pairing `GET /iso/coe/senha` with `DELETE /iso/pam/credential/custody/{id}` or `--v2-checkin`), and secret outputs remain masked by default unless `--reveal-secret` is explicitly requested.

## Anti-criteria

- Never calls `POST`, `PUT`, `PATCH`, or `pam rotate-*` with `--allow-writes` without explicit user confirmation naming the target URL/instance, method, path, and payload summary.
- Never calls `DELETE` via `call` without explicit user confirmation plus `--allow-writes --allow-delete --confirm-id <id>`.
- Never runs raw `GET /iso/coe/senha` via `call` when `pam with-password` can guarantee custody release.
- Never prints raw `SENHASEGURA_CLIENT_SECRET`, bearer tokens, or unmasked secrets in logs or summaries.

## Safety gates

- **Read-only by default:** `GET`, `HEAD`, `OPTIONS`, `auth status`, `pam list-*`, `dsm list-*`, `mysafe list-*`, and `cert request-status` run safely without write flags.
- **Explicit write confirmation:** Obtain user confirmation before passing `--allow-writes` to `call` or `pam rotate-credential` / `pam rotate-ssh-key`.
- **Explicit delete confirmation:** Require user confirmation of the exact resource ID before passing `--allow-writes --allow-delete --confirm-id <id>`.
- **TLS safety:** Require `https://` and enterprise CA bundles via `SENHASEGURA_CA_BUNDLE`; reject `SENHASEGURA_INSECURE=true` outside isolated local debugging.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Tool contract

```bash
bun skills/Senhasegura/Tools/Senhasegura.ts auth status
bun skills/Senhasegura/Tools/Senhasegura.ts auth token [--refresh]

bun skills/Senhasegura/Tools/Senhasegura.ts pam list-credentials [--v2]
bun skills/Senhasegura/Tools/Senhasegura.ts pam with-password <id> [--v2-checkin] [--reveal-secret]
bun skills/Senhasegura/Tools/Senhasegura.ts pam release-custody <id> [--v2-checkin]
bun skills/Senhasegura/Tools/Senhasegura.ts dsm list-secrets [--application <app>]
bun skills/Senhasegura/Tools/Senhasegura.ts mysafe list-passwords [--tag <tag>] [--name <name>]
bun skills/Senhasegura/Tools/Senhasegura.ts cert request-status <request_id>

bun skills/Senhasegura/Tools/Senhasegura.ts call GET /api/v2/pam/sessions
bun skills/Senhasegura/Tools/Senhasegura.ts call PUT /api/v2/pam/access-policies/1 --header 'If-Match:"abc"' --body '{"description":"..."}' --allow-writes
```

### Intent-to-Flag Mapping

| User says | Flag / Subcommand | Effect |
|---|---|---|
| "use Segura 4.2+ v2 API" | `--v2` / `--v2-checkin` | Targets `/api/v2/pam/*` endpoints and v2 `checkin` |
| "fetch password safely" | `pam with-password <id>` | Checks out `/iso/coe/senha` and releases custody automatically |
| "credential is stuck in custody" | `pam release-custody <id>` | Releases orphaned custody lock |
| "print the actual secret value" | `--reveal-secret` | Unmasks password/private key in JSON output (only when explicitly asked) |
| "update access policy with ETag" | `--header 'If-Match:<etag>' --allow-writes` | Sends required optimistic concurrency header after confirmation |
| "disable or delete resource X" | `--allow-writes --allow-delete --confirm-id <id>` | Unlocks `DELETE` only when ID matches final segment |

## References

- `References/Authentication.md` — OAuth 2.0 token caching, A2A IP egress rules, and `SENHASEGURA_TOKEN_PATH`.
- `References/SecurityBestPractices.md` — Custody invariants, TLS CA pinning, and secret redaction.
- `References/Troubleshooting.md` — Recovering from `401`, `403`, `IP not allowed`, custody locks, and `429` throttling.
