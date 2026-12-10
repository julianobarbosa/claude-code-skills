# DiscoverApi

Verified Senhasegura (Segura) endpoint, HTTP method, A2A scope, and custody requirement lookup grounded in the offline Rust API catalog.

## Ideal State

- Every endpoint path (`/iso/*`, `/api/*`, `/api/v2/*`), HTTP verb, required A2A scope, and custody behavior cited in the answer matches a verified entry returned by `Tools/Senhasegura.ts catalog-search` or `References/ApiCatalog.md`.
- Custody-locking endpoints (`/iso/coe/senha`) and version-sensitive endpoints (v1 vs Segura 4.2+ `/api/v2/pam/*` and `/api/v2/platform/*`) are explicitly paired with their release path (`DELETE /iso/pam/credential/custody/{id}` or `POST /api/v2/pam/credentials/{id}/checkin`) and `ETag`/`If-Match` prerequisites.

## Anti-criteria

- Never guesses or invents a Senhasegura `/iso/`, `/api/`, or `/api/v2/` path from memory when `catalog-search` has not been queried.
- Never recommends `/api/pam/credential/{id}` as returning a plaintext password (it returns metadata only; passwords come from `/iso/coe/senha?credentialId={id}`).

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Tool contract

Run offline API discovery before executing or writing code against any Senhasegura endpoint:

```bash
bun skills/Senhasegura/Tools/Senhasegura.ts catalog-search --query "<terms>" [--module <mod>] [--method <METHOD>] [--api-version <v1|v2>] [--output json|table]
```

### Intent-to-Flag Mapping

| User says | Flag | Effect |
|---|---|---|
| "find PAM credential or custody endpoint" | `--module pam --query "<terms>"` | Filters catalog to PAM Core v1 and v2 entries |
| "v2 API only" / "Segura 4.2+" | `--api-version v2` | Restricts results to `/api/v2/*` canonical endpoints |
| "MySafe" / "DSM" / "Certificate Manager" / "SCIM" | `--module mysafe\|dsm\|cert\|scim` | Scopes search to the named module |
| "human readable table" | `--output table` | Prints aligned columns instead of JSON |

## References

- `References/ApiCatalog.md` — Complete v1 & v2 endpoint reference across A2A, PAM Core, Platform, DSM, MySafe, Certificate Manager, Users/SCIM, and Dashboards.
- `Tools/Senhasegura.help.md` — CLI flags and output formats for `Tools/Senhasegura.ts`.
