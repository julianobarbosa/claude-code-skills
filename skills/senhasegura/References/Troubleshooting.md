# Troubleshooting

**Contents:** Authentication & IP Errors · Custody Deadlocks · DSM CLI & CI Leaks · External Secrets Operator · Rate Limits & Network · Audit Logs

Failure modes mapped to causes and verified fixes.

## Authentication & IP Errors

| Error | Cause | Fix |
|---|---|---|
| `401 Unauthorized` | Token expired or revoked | Refresh token (`auth token --refresh`); ensure cache refreshes at `expires_in - 60s` |
| `403 Forbidden` | Authorization missing module scope or tag filter | Verify **A2A -> Authorizations** permissions and refresh token after any console change |
| `invalid_client` | Wrong `client_id` / `client_secret` or trailing whitespace | Re-copy from **A2A -> Applications -> Authorization**; trim env vars |
| `IP not allowed` | Calling egress IP absent from A2A IP whitelist | Allowlist actual egress NAT IP (for Kubernetes, cluster NAT, not pod IP) |
| `404` on token endpoint | Path mismatch (`/iso/oauth2/token` vs `/api/oauth2/token`) | Set `SENHASEGURA_TOKEN_PATH` appropriately for appliance version |

## Custody Deadlocks

- **Symptom:** First password checkout succeeds; subsequent concurrent runs fail or report credential in custody.
- **Cause:** `GET /iso/coe/senha?credentialId=N` auto-locks custody and was not followed by `DELETE /iso/pam/credential/custody/N` (or v2 `POST /api/v2/pam/credentials/N/checkin`).
- **Fix:** Release orphaned custody immediately via `bun Tools/Senhasegura.ts pam release-custody <id>`, and replace raw checkout calls with `pam with-password` / `SenhaseguraSdk::with_password`.

## DSM CLI & CI Leaks

| Symptom | Fix |
|---|---|
| `.runb.vars` committed in repo | Always run `dsm runb` from `mktemp -d` or set `SENHASEGURA_SECRETS_FILE=/tmp/runb.$$.vars`; rotate any exposed secrets |
| Secrets printed in CI logs | Match `--tool-name` (`github`, `azure-devops`, `gitlab`, `linux`) to actual runner |
| TLS error on corporate CA | Set `SENHASEGURA_CA_BUNDLE=/path/to/ca.pem`; use `SENHASEGURA_INSECURE=true` only locally |
| Config permission warning | Run `chmod 600 ~/.senhasegura/config.yaml` |

## External Secrets Operator

Inspect with `kubectl describe secretstore senhasegura-dsm`, `kubectl describe externalsecret <name>`, and `kubectl logs -n external-secrets -l app.kubernetes.io/name=external-secrets`.

| ESO Message | Cause & Fix |
|---|---|
| `could not get provider client` | Wrong `senhasegura-auth` Secret OR cluster egress NAT IP missing from A2A IP allowlist |
| `provider not found` | Case mismatch — must be `provider.senhasegura` (lowercase) and `module: DSM` (uppercase) |
| `could not find secret <X>` | `remoteRef.key` does not match DSM secret identifier |
| TLS verification error | Mount internal CA bundle via `ca` field instead of `ignoreSslCertificate: true` |

## Rate Limits & Network

- On `429`, honor `Retry-After` (capped at 60s) or exponential backoff with jitter (`senhasegura-rs` handles this automatically).
- Add `50-200 ms` pauses between bulk pagination calls and keep ESO `refreshInterval` at `1h` (`>= 5m`).
- Reuse cached OAuth tokens across pipeline steps instead of authenticating on every call.

## Audit Logs

- **Reports -> API Audit:** Ground truth for A2A requests, source IPs, status codes, and `429` throttling.
- **Reports -> Access Logs:** Tracks password checkouts and orphaned custody releases.
