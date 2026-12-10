# Senhasegura API Catalog (v1 & v2)

**Contents:** Architecture & Path Conventions · A2A Authentication · PAM Core v1 (`/api/pam/*` & `/iso/*`) · PAM Core & Platform v2 (`/api/v2/*`) · DevOps Secret Manager (DSM) · MySafe · Certificate Manager · Users, SCIM & Dashboards · Response Codes

Complete reference grounded in <https://docs.senhasegura.io/docs/about-senhasegura-apis>. Query the embedded catalog locally with `bun Tools/Senhasegura.ts catalog-search` before writing or running calls.

## Architecture & Path Conventions

- **REST over HTTPS:** JSON responses (with `snake_case` fields in v2), form-urlencoded or JSON inputs, and standard `GET`, `POST`, `PUT`, `PATCH`, `DELETE` verbs.
- **Mixed `/iso/` vs `/api/` vs `/api/v2/` paths:** Legacy A2A v1 routes mix `/iso/` (`/iso/oauth2/token`, `/iso/coe/senha`, `/iso/pam/credential/custody/{id}`, `/iso/remote/session`, `/iso/dapp/application`) and `/api/` (`/api/pam/*`, `/api/dsm/*`, `/api/mysafe/*`, `/api/certificate/*`). Segura 4.2+ introduces canonical `/api/v2/pam/*` and `/api/v2/platform/*` endpoints returning `X-Request-Id`, `ETag`, and `X-RateLimit-*` headers.
- **Token scope snapshot:** An OAuth 2.0 token freezes the A2A permissions active when issued. After changing A2A authorizations or access policies in the console, acquire a fresh token (`auth token --refresh`).

## A2A Authentication

| Method | Endpoint | Notes |
|---|---|---|
| `POST` | `/iso/oauth2/token` | Canonical A2A v1 OAuth 2.0 `client_credentials` token endpoint |
| `POST` | `/api/oauth2/token` | Newer Segura v4+ / MySafe OAuth 2.0 `client_credentials` endpoint |

## PAM Core v1 (`/api/pam/*` & `/iso/*`)

| Method | Endpoint | Custody / Safety | Purpose |
|---|---|---|---|
| `GET` | `/api/pam/credential` | Read | List visible credentials (metadata only) |
| `GET` | `/api/pam/credential/{id}` | Read | Get credential metadata (no password) |
| `GET` | `/iso/coe/senha?credentialId={id}` | **Auto-locks custody** | Retrieve plaintext password; pair with custody release |
| `DELETE` | `/iso/pam/credential/custody/{id}` | Releases custody | Mandatory cleanup after `/iso/coe/senha` |
| `POST` | `/api/pam/credential` | Write | Create credential (enable auto-rotation after creation) |
| `PUT` | `/api/pam/credential/{id}` | Write | Update credential |
| `DELETE` | `/api/pam/credential/{id}` | Destructive | Disable/inactivate credential |
| `POST` | `/api/pam/credential/{id}/rotate` | Write | Trigger immediate password rotation |
| `GET` | `/api/pam/sshkey` | Read | List registered SSH keys |
| `GET` | `/api/pam/sshkey/{id}` | Secret read | Get SSH key (includes `private_key`) |
| `POST` | `/api/pam/sshkey` | Write | Register SSH key (`auto_rotate`, `rotation_days`) |
| `PUT` | `/api/pam/sshkey/{id}` | Write | Update SSH key metadata |
| `POST` | `/api/pam/sshkey/{id}/rotate` | Write | Rotate SSH key across target devices |
| `GET` | `/api/pam/device` | Read | List managed devices |
| `POST` | `/api/pam/device` | Write | Register a device (`device_name`, `device_type`, `hostname`) |
| `GET` | `/api/pam/session/{id}` | Read | Inspect remote session details |
| `POST` | `/iso/remote/session` | Write | Create authenticated web proxy session URL |
| `DELETE` | `/api/session/drop/{session_id}` | Destructive | Terminate an active remote proxy session |
| `GET` | `/api/pam/info` | Read | Legacy Protected Information (superseded by MySafe in v3.26+) |

## PAM Core & Platform v2 (`/api/v2/*`)

Available on Segura 4.2+ (`4.2.9+` for `/api/v2/platform/devices`, `4.2.13+` for `/api/v2/pam/sessions`).

| Method | Endpoint | Notes |
|---|---|---|
| `GET` | `/api/v2/pam/credentials` | Filter by `credential.username`, `credential.active`, `device.name`, `credential.criticality` |
| `GET` | `/api/v2/pam/credentials/{id}` | Returns `ETag` for optimistic concurrency |
| `POST` | `/api/v2/pam/credentials/{id}/checkin` | Release credential custody (v2 counterpart to `DELETE /iso/pam/credential/custody/{id}`) |
| `POST` | `/api/v2/pam/credentials/{id}/activate` | Activate credential (counterpart: `/deactivate`) |
| `POST` | `/api/v2/pam/credentials/{id}/rotate` | Returns `202 Accepted` + async `job_id` |
| `GET` | `/api/v2/pam/ssh-keys` | Filter by `ssh_key.key_name`, `ssh_key.active`, `secret.has_private_key` |
| `GET` | `/api/v2/pam/ssh-keys/{id}` | View SSH key record |
| `POST` | `/api/v2/pam/ssh-keys/{id}/activate` | Also `/deactivate`, `/checkin`, `/rotate` |
| `GET` | `/api/v2/pam/access-policies` | List access policies |
| `GET` | `/api/v2/pam/access-policies/{id}` | View policy and read `ETag` |
| `POST` | `/api/v2/pam/access-policies` | Create access policy |
| `PUT` / `PATCH` | `/api/v2/pam/access-policies/{id}` | Requires `If-Match: <etag>` header |
| `POST` | `/api/v2/pam/access-policies/{id}/activate` | Also `/deactivate` |
| `GET` | `/api/v2/pam/sessions` | Audit trail for SOC / SIEM sync |
| `GET` | `/api/v2/pam/jobs/{job-id}` | Poll async rotation job (`.../cancel`, `.../retry` also supported) |
| `POST` | `/api/v2/platform/devices/{id}/activate` | Platform namespace for devices (`4.2.9+`) |

## DevOps Secret Manager (DSM)

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/dsm/secret` | List secrets (supports `?application=...`) |
| `GET` | `/api/dsm/secret/{identifier}` | Fetch secret payload by identifier |
| `POST` | `/api/dsm/secret` | Create a DSM secret |
| `PUT` | `/api/dsm/secret/{identifier}` | Update a DSM secret |
| `DELETE` | `/api/dsm/secret/{identifier}` | Delete a DSM secret |
| `POST` | `/iso/dapp/application` | Create or update DSM application configuration |
| `POST` | `/iso/coe/dapp/provision` | Runtime container/orchestrator secret provisioning |

## MySafe

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/mysafe/password` | List passwords (`?tag=`, `?name=`, `?username=`, `?identifier_code=`) |
| `GET` | `/api/mysafe/password/{id}` | Retrieve password (`password_entity`) |
| `POST` | `/api/mysafe/password` | Create password (`name`, `username`, `password`, optional `url`, `secret_key`, `tags`) |
| `PUT` | `/api/mysafe/password/{id}` | Update password (some older builds use `/api/mysafe/password/update/{id}`) |
| `POST` | `/api/mysafe/password/active/{id}` | Activate / inactivate (`.../inactive/{id}`) |
| `GET` | `/api/mysafe/note` | List notes (`?tag=`, `?identifier_code=`); item `GET /api/mysafe/note/{id}` |
| `POST` / `PUT` | `/api/mysafe/note` | Create or update note (`name`, `note`) |
| `GET` | `/api/mysafe/secretapi` | List API secrets (`?tag=`, `?identifier_code=`); item `GET /api/mysafe/secretapi/{id}` |
| `POST` / `PUT` | `/api/mysafe/secretapi` | Create or update API secret (`name`, `url`, `client_id`, `client_secret`) |

## Certificate Manager

Use the `/api/` prefix (not `/iso/`) for Certificate Manager endpoints:

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/certificate/request` | Submit certificate signing request |
| `GET` | `/api/certificate/request/status/{request_id}` | Poll signing status and obtain `certificate_id` |
| `POST` | `/api/certificate/import` | Import certificate and private key |
| `POST` | `/api/certificate/download` | Download certificate and key bundle |
| `POST` | `/api/certificate/profile/iis` / `curl` | Configure certificate publication profiles |

## Users, SCIM & Dashboards

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` / `POST` | `/api/user/related` | List or create related-user credential username mappings (`GET/PUT/DELETE .../related/{id}`) |
| `GET` / `POST` | `/iso/scim/v2/Users` | SCIM 2.0 user and group provisioning for IdP/IGA sync |
| `GET` | `/api/dashboard` | Programmatic platform metrics (Dashboards A2A module) |

## Response Codes

| Code | Meaning | Action |
|---|---|---|
| `200` / `202` | Success / async job queued | Parse payload or poll `GET /api/v2/pam/jobs/{job-id}` |
| `400` | Bad request | Validate JSON fields or `ETag` `If-Match` header |
| `401` | Unauthorized | Refresh OAuth token; verify `expires_in - 60s` caching |
| `403` | Forbidden | Check A2A authorization scope, IP whitelist, and credential filter |
| `404` | Not found | Verify ID and whether `/iso/` vs `/api/` vs `/api/v2/` matches appliance version |
| `429` | Rate limited | Honor `Retry-After` or exponential backoff with jitter |
| `5xx` | Server error | Retry with bounded backoff; escalate persistent errors |
