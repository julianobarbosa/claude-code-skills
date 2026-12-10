# Authentication

**Contents:** OAuth 2.0 (Recommended) · Token Caching Pattern · A2A Application Setup · IP Restriction & Egress Reality · AWS Signature · OAuth 1.0 (Legacy & Migration)

Senhasegura supports **OAuth 2.0** (`client_credentials`, recommended), **AWS Signature** (IAM-backed AWS workloads), and **OAuth 1.0** (legacy compatibility only).

## OAuth 2.0 (Recommended)

### Token Endpoint

- Canonical A2A v1 path: `POST {SENHASEGURA_URL}/iso/oauth2/token`
- Segura v4+ / MySafe path: `POST {SENHASEGURA_URL}/api/oauth2/token` (override via `SENHASEGURA_TOKEN_PATH`)

```bash
curl -s -X POST "$SENHASEGURA_URL/iso/oauth2/token" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=client_credentials" \
  -d "client_id=$SENHASEGURA_CLIENT_ID" \
  -d "client_secret=$SENHASEGURA_CLIENT_SECRET"
```

Include `tenant=<slug>` when calling multi-tenant appliances by direct IP address.

Expected JSON response (`expires_in` defaults to `3600` seconds):

```json
{
  "access_token": "eyJhbGciOiJSUzI1NiIs...",
  "token_type": "Bearer",
  "expires_in": 3600
}
```

Pass the token **only** in the `Authorization: Bearer <access_token>` header — never in query strings or URLs.

## Token Caching Pattern

Cache tokens per `(base_url, client_id)` and refresh proactively at **`expires_in - 60` seconds**, rather than reacting to `401` responses in a retry storm.

- In `Tools/senhasegura-rs`, `AuthManager::get_token` caches in memory (under an async `Mutex`) and optionally on disk at `$SENHASEGURA_DATA_DIR/token-cache.json` with `0600` Unix permissions (`SENHASEGURA_NO_TOKEN_CACHE=true` disables disk caching).
- Issued tokens reflect the A2A permissions active at issuance time; after changing A2A permissions in the console, run `bun Tools/Senhasegura.ts auth token --refresh`.

## A2A Application Setup

1. **A2A -> Applications -> New:** Create a dedicated application (`Authentication method: OAuth 2.0`, `Status: Enabled`). Never share one A2A application across unrelated services.
2. **A2A -> Authorizations -> New:** Bind to the narrowest module (`PAM Core`, `DSM`, `Certificate Manager`, `Dashboards`, `User Management`), least-privilege permission (`Read` vs `Read and Write`), explicit source IP range, and optional credential/tag filter (ideally **one credential or narrow tag per authorization**).
3. **Copy credentials:** Record `client_id` and `client_secret` into your secret manager or `~/.claude/.env` — never commit them.

## IP Restriction & Egress Reality

Senhasegura checks the **HTTP source IP arriving at the appliance**:

| Caller | IP seen by senhasegura |
|---|---|
| Bare VM / bastion | VM outbound interface / public egress IP |
| Kubernetes Pod (ESO) | Cluster egress NAT / firewall IP (not the pod IP) |
| GitHub Actions hosted | GitHub runner egress ranges (prefer self-hosted runners on fixed egress) |
| Self-hosted CI runner | Corporate NAT / egress gateway |

Egress mismatches appear as `IP not allowed` in direct API responses and as generic `could not get provider client` errors in External Secrets Operator logs.

## AWS Signature

Supported for AWS compute workloads authenticating via IAM identity, configured in the A2A authorization dialog. Prefer OAuth 2.0 unless AWS IAM binding is an explicit architectural requirement.

## OAuth 1.0 (Legacy & Migration)

OAuth 1.0 uses four non-expiring credentials (`consumer_key`, `consumer_secret`, `token_key`, `token_secret`) with HMAC signing (requires client clock skew within ~5 minutes).

Migrate existing OAuth 1.0 integrations to OAuth 2.0 without downtime:

1. Create a **new** OAuth 2.0 A2A application (do not mutate the live OAuth 1.0 app in place).
2. Authorize only the narrowed modules and credentials the workload actually consumes.
3. Cut over consumers one by one and verify OAuth 2.0 traffic in **Reports -> API Audit**.
4. Disable and delete the legacy OAuth 1.0 application once zero legacy calls remain.
