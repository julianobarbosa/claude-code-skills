use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct ApiEntry {
    pub id: &'static str,
    pub module: &'static str,
    pub api_version: &'static str,
    pub method: &'static str,
    pub path: &'static str,
    pub summary: &'static str,
    pub auth_scope: &'static str,
    pub safety_level: &'static str,
    pub custody_behavior: &'static str,
    pub notes: &'static str,
    pub docs_url: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct CatalogSearchHit {
    pub score: i32,
    pub entry: ApiEntry,
}

pub static API_CATALOG: &[ApiEntry] = &[
    // ── A2A Authentication ──────────────────────────────────────────────────────────
    ApiEntry {
        id: "auth-oauth2-iso",
        module: "auth",
        api_version: "v1",
        method: "POST",
        path: "/iso/oauth2/token",
        summary: "Obtain OAuth 2.0 Bearer access token via client_credentials grant (A2A canonical path)",
        auth_scope: "A2A OAuth 2.0 Client ID + Client Secret",
        safety_level: "auth",
        custody_behavior: "none",
        notes: "Form-urlencoded grant_type=client_credentials, client_id, client_secret (+ optional tenant). TTL 3600s; refresh at expiry - 60s.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "auth-oauth2-api",
        module: "auth",
        api_version: "v2",
        method: "POST",
        path: "/api/oauth2/token",
        summary: "Obtain OAuth 2.0 Bearer access token on newer Segura v4+ / MySafe instances",
        auth_scope: "A2A / MySafe OAuth 2.0 Client Credentials",
        safety_level: "auth",
        custody_behavior: "none",
        notes: "Accepts form-urlencoded or JSON client_credentials payload. Token embeds A2A permissions active at issuance time.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    // ── PAM Core v1 ─────────────────────────────────────────────────────────────────
    ApiEntry {
        id: "pam-v1-cred-list",
        module: "pam",
        api_version: "v1",
        method: "GET",
        path: "/api/pam/credential",
        summary: "List all PAM Core credentials visible to this A2A authorization",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Returns metadata only (no plaintext passwords).",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-cred-get",
        module: "pam",
        api_version: "v1",
        method: "GET",
        path: "/api/pam/credential/{id}",
        summary: "Get PAM Core credential metadata by ID (does not return password)",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Use /iso/coe/senha?credentialId={id} to retrieve the secret password.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-cred-password",
        module: "pam",
        api_version: "v1",
        method: "GET",
        path: "/iso/coe/senha?credentialId={id}",
        summary: "Retrieve plaintext credential password (auto-locks custody)",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "secret-read",
        custody_behavior: "auto-locks custody; MUST follow with DELETE /iso/pam/credential/custody/{id} or v2 checkin",
        notes: "Legacy /iso/coe/senha path remains active for password retrieval. Always wrap in RAII CustodyGuard.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-cred-custody-release",
        module: "pam",
        api_version: "v1",
        method: "DELETE",
        path: "/iso/pam/credential/custody/{id}",
        summary: "Release credential custody lock after /iso/coe/senha retrieval",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "custody-release",
        custody_behavior: "releases custody",
        notes: "Mandatory cleanup after password retrieval, even if downstream operation fails.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-cred-create",
        module: "pam",
        api_version: "v1",
        method: "POST",
        path: "/api/pam/credential",
        summary: "Create a PAM Core credential",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Enable automatic rotation after creation to avoid long-lived bootstrap passwords.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-cred-update",
        module: "pam",
        api_version: "v1",
        method: "PUT",
        path: "/api/pam/credential/{id}",
        summary: "Update a PAM Core credential",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Requires --allow-writes safety gate.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-cred-delete",
        module: "pam",
        api_version: "v1",
        method: "DELETE",
        path: "/api/pam/credential/{id}",
        summary: "Disable/inactivate a PAM Core credential",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "destructive",
        custody_behavior: "none",
        notes: "Requires --allow-writes --allow-delete --confirm-id {id}.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-cred-rotate",
        module: "pam",
        api_version: "v1",
        method: "POST",
        path: "/api/pam/credential/{id}/rotate",
        summary: "Trigger immediate password rotation for a PAM Core credential",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Executes configured Executions template asynchronously.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-ssh-list",
        module: "pam",
        api_version: "v1",
        method: "GET",
        path: "/api/pam/sshkey",
        summary: "List SSH keys registered in PAM Core",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Prefer Ed25519 keys with automatic 90-day renewal.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-ssh-get",
        module: "pam",
        api_version: "v1",
        method: "GET",
        path: "/api/pam/sshkey/{id}",
        summary: "Retrieve SSH key metadata and private key material",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "secret-read",
        custody_behavior: "none",
        notes: "Private key is returned in JSON; write temp key files only with 0600 permissions and shred/remove immediately.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-ssh-create",
        module: "pam",
        api_version: "v1",
        method: "POST",
        path: "/api/pam/sshkey",
        summary: "Register a new SSH key in PAM Core",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Supports auto_rotate and rotation_days fields.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-ssh-rotate",
        module: "pam",
        api_version: "v1",
        method: "POST",
        path: "/api/pam/sshkey/{id}/rotate",
        summary: "Trigger SSH key rotation across target devices",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Aborts safely and preserves old key if any target device is unreachable.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-device-list",
        module: "pam",
        api_version: "v1",
        method: "GET",
        path: "/api/pam/device",
        summary: "List managed devices in PAM Core",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Also available as /api/v2/platform/devices on Segura 4.2.9+.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-device-create",
        module: "pam",
        api_version: "v1",
        method: "POST",
        path: "/api/pam/device",
        summary: "Register a new device in PAM Core",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Requires device_name, device_type, hostname/ip.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-session-get",
        module: "pam",
        api_version: "v1",
        method: "GET",
        path: "/api/pam/session/{id}",
        summary: "Inspect a specific remote proxy session by ID",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Requires permissions for both credentials and devices.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-session-proxy-url",
        module: "pam",
        api_version: "v1",
        method: "POST",
        path: "/iso/remote/session",
        summary: "Create an authenticated URL for a web proxy remote session",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Produces short-lived proxy URL; never log the resulting URL.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-session-drop",
        module: "pam",
        api_version: "v1",
        method: "DELETE",
        path: "/api/session/drop/{session_id}",
        summary: "Terminate an active remote proxy session",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "destructive",
        custody_behavior: "none",
        notes: "Requires --allow-writes --allow-delete --confirm-id {session_id}.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    ApiEntry {
        id: "pam-v1-protected-info",
        module: "pam",
        api_version: "v1",
        method: "GET",
        path: "/api/pam/info",
        summary: "Query protected information entries (legacy module superseded by MySafe in v3.26+)",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Prefer MySafe (/api/mysafe/note, /api/mysafe/secretapi) for new integrations.",
        docs_url: "https://docs.senhasegura.io/docs/api-a2a-pam-core",
    },
    // ── PAM Core & Platform v2 (Segura 4.2+) ───────────────────────────────────────
    ApiEntry {
        id: "pam-v2-cred-list",
        module: "pam",
        api_version: "v2",
        method: "GET",
        path: "/api/v2/pam/credentials",
        summary: "List PAM credentials using v2 canonical snake_case model and query filters",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Supports credential.username, credential.active, device.name, credential.criticality filters. Returns X-Request-Id, ETag, X-RateLimit-*.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-cred-get",
        module: "pam",
        api_version: "v2",
        method: "GET",
        path: "/api/v2/pam/credentials/{id}",
        summary: "View a PAM credential in v2 canonical model",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Returns ETag for optimistic concurrency on PUT/PATCH.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-cred-checkin",
        module: "pam",
        api_version: "v2",
        method: "POST",
        path: "/api/v2/pam/credentials/{id}/checkin",
        summary: "Release application custody over a checked-out credential (v2)",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "custody-release",
        custody_behavior: "releases custody",
        notes: "v2 counterpart to DELETE /iso/pam/credential/custody/{id}.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-cred-rotate",
        module: "pam",
        api_version: "v2",
        method: "POST",
        path: "/api/v2/pam/credentials/{id}/rotate",
        summary: "Trigger asynchronous credential rotation job (returns 202 Accepted + job ID)",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Poll GET /api/v2/pam/jobs/{job-id} to track completion.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-cred-activate",
        module: "pam",
        api_version: "v2",
        method: "POST",
        path: "/api/v2/pam/credentials/{id}/activate",
        summary: "Activate a disabled PAM credential (v2)",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Deactivate counterpart: POST /api/v2/pam/credentials/{id}/deactivate.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-ssh-list",
        module: "pam",
        api_version: "v2",
        method: "GET",
        path: "/api/v2/pam/ssh-keys",
        summary: "List SSH keys in v2 canonical model with filters (ssh_key.key_name, ssh_key.active)",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Supports secret.has_private_key filter; item endpoint /api/v2/pam/ssh-keys/{id}.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-ssh-activate",
        module: "pam",
        api_version: "v2",
        method: "POST",
        path: "/api/v2/pam/ssh-keys/{id}/activate",
        summary: "Activate an SSH key (v2); also /deactivate, /checkin, /rotate",
        auth_scope: "A2A PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Supports lifecycle actions /activate, /deactivate, /checkin, /rotate.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-policies-list",
        module: "pam",
        api_version: "v2",
        method: "GET",
        path: "/api/v2/pam/access-policies",
        summary: "List PAM access policies (v2)",
        auth_scope: "A2A Access Policies (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "PUT/PATCH /api/v2/pam/access-policies/{id} requires If-Match header with current ETag.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-policies-update",
        module: "pam",
        api_version: "v2",
        method: "PUT",
        path: "/api/v2/pam/access-policies/{id}",
        summary: "Update a PAM access policy with optimistic concurrency (If-Match ETag)",
        auth_scope: "A2A Access Policies (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Pass --header 'If-Match:<etag>' obtained from GET /api/v2/pam/access-policies/{id}.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-sessions-list",
        module: "pam",
        api_version: "v2",
        method: "GET",
        path: "/api/v2/pam/sessions",
        summary: "List and filter remote sessions for SOC/SIEM audit (Segura 4.2.13+)",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Canonical v2 endpoint for session audit trails and SIEM export.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "pam-v2-jobs-get",
        module: "pam",
        api_version: "v2",
        method: "GET",
        path: "/api/v2/pam/jobs/{job-id}",
        summary: "Read asynchronous rotation job status (also POST .../cancel and .../retry)",
        auth_scope: "A2A PAM Core (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Track 202 Accepted background rotation tasks.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "platform-v2-devices-activate",
        module: "platform",
        api_version: "v2",
        method: "POST",
        path: "/api/v2/platform/devices/{id}/activate",
        summary: "Activate a platform device (Segura 4.2.9+)",
        auth_scope: "A2A Platform / PAM Core (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Devices live under /api/v2/platform/devices in v2 rather than /api/v2/pam/.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    // ── DevOps Secret Manager (DSM) ─────────────────────────────────────────────────
    ApiEntry {
        id: "dsm-secret-list",
        module: "dsm",
        api_version: "v1",
        method: "GET",
        path: "/api/dsm/secret",
        summary: "List secrets in DevOps Secret Manager (supports ?application=... filter)",
        auth_scope: "A2A DSM (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "In Kubernetes ESO, provider key is lowercase 'senhasegura' and module is uppercase 'DSM'.",
        docs_url: "https://docs.senhasegura.io/docs/devops-secret-manager",
    },
    ApiEntry {
        id: "dsm-secret-get",
        module: "dsm",
        api_version: "v1",
        method: "GET",
        path: "/api/dsm/secret/{identifier}",
        summary: "Fetch a DSM secret payload by identifier",
        auth_scope: "A2A DSM (Read)",
        safety_level: "secret-read",
        custody_behavior: "none",
        notes: "Does not auto-lock PAM custody; returns dynamic application key/value or credential payload.",
        docs_url: "https://docs.senhasegura.io/docs/devops-secret-manager",
    },
    ApiEntry {
        id: "dsm-secret-create",
        module: "dsm",
        api_version: "v1",
        method: "POST",
        path: "/api/dsm/secret",
        summary: "Create a secret in DSM",
        auth_scope: "A2A DSM (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Requires --allow-writes.",
        docs_url: "https://docs.senhasegura.io/docs/devops-secret-manager",
    },
    ApiEntry {
        id: "dsm-secret-delete",
        module: "dsm",
        api_version: "v1",
        method: "DELETE",
        path: "/api/dsm/secret/{identifier}",
        summary: "Delete a secret in DSM",
        auth_scope: "A2A DSM (Read and Write)",
        safety_level: "destructive",
        custody_behavior: "none",
        notes: "Requires --allow-writes --allow-delete --confirm-id {identifier}.",
        docs_url: "https://docs.senhasegura.io/docs/devops-secret-manager",
    },
    ApiEntry {
        id: "dsm-app-create",
        module: "dsm",
        api_version: "v1",
        method: "POST",
        path: "/iso/dapp/application",
        summary: "Create or update a DSM application registration",
        auth_scope: "A2A DSM (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Also see /iso/coe/dapp/provision for container/runtime secret provisioning.",
        docs_url: "https://docs.senhasegura.io/docs/devops-secret-manager",
    },
    // ── MySafe ──────────────────────────────────────────────────────────────────────
    ApiEntry {
        id: "mysafe-password-list",
        module: "mysafe",
        api_version: "v1",
        method: "GET",
        path: "/api/mysafe/password",
        summary: "List passwords stored in MySafe (supports ?tag=, ?name=, ?username=, ?identifier_code=)",
        auth_scope: "MySafe OAuth 2.0",
        safety_level: "read",
        custody_behavior: "none",
        notes: "User/team vault separate from PAM Core privileged custody flows.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "mysafe-password-get",
        module: "mysafe",
        api_version: "v1",
        method: "GET",
        path: "/api/mysafe/password/{id}",
        summary: "Retrieve a MySafe password entry by ID",
        auth_scope: "MySafe OAuth 2.0",
        safety_level: "secret-read",
        custody_behavior: "none",
        notes: "Returns password_entity object; mask password field in stdout unless explicitly requested.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "mysafe-password-create",
        module: "mysafe",
        api_version: "v1",
        method: "POST",
        path: "/api/mysafe/password",
        summary: "Create a password entry in MySafe",
        auth_scope: "MySafe OAuth 2.0 (Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Required: name, username, password. Optional: url, secret_key (TOTP), notes, tags.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "mysafe-note-list",
        module: "mysafe",
        api_version: "v1",
        method: "GET",
        path: "/api/mysafe/note",
        summary: "List secure notes in MySafe (?tag=, ?identifier_code=)",
        auth_scope: "MySafe OAuth 2.0",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Item endpoint: GET /api/mysafe/note/{id}; write: POST /api/mysafe/note, PUT /api/mysafe/note/{id}.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "mysafe-secretapi-list",
        module: "mysafe",
        api_version: "v1",
        method: "GET",
        path: "/api/mysafe/secretapi",
        summary: "List API secrets stored in MySafe (?tag=, ?identifier_code=)",
        auth_scope: "MySafe OAuth 2.0",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Item endpoint: GET /api/mysafe/secretapi/{id}; write: POST /api/mysafe/secretapi; toggle: POST /api/mysafe/secretapi/active/{id}.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    // ── Certificate Manager ─────────────────────────────────────────────────────────
    ApiEntry {
        id: "cert-request-create",
        module: "cert",
        api_version: "v1",
        method: "POST",
        path: "/api/certificate/request",
        summary: "Submit a new SSL/TLS certificate signing request",
        auth_scope: "A2A Certificate Manager (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Returns request_id; poll GET /api/certificate/request/status/{request_id}.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "cert-request-status",
        module: "cert",
        api_version: "v1",
        method: "GET",
        path: "/api/certificate/request/status/{request_id}",
        summary: "Query certificate signing request status and issued certificate_id",
        auth_scope: "A2A Certificate Manager (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Use /api/ prefix (not /iso/) for Certificate Manager endpoints.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "cert-import",
        module: "cert",
        api_version: "v1",
        method: "POST",
        path: "/api/certificate/import",
        summary: "Import an existing SSL certificate and private key into Certificate Manager",
        auth_scope: "A2A Certificate Manager (Read and Write)",
        safety_level: "write",
        custody_behavior: "none",
        notes: "Requires --allow-writes.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "cert-download",
        module: "cert",
        api_version: "v1",
        method: "POST",
        path: "/api/certificate/download",
        summary: "Download certificate bundle and private key material",
        auth_scope: "A2A Certificate Manager (Read)",
        safety_level: "secret-read",
        custody_behavior: "none",
        notes: "Uses POST with certificate selector payload; requires --allow-writes on generic `call` or use `cert download`.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    // ── Users, Related Users, SCIM & Dashboards ─────────────────────────────────────
    ApiEntry {
        id: "users-related-list",
        module: "users",
        api_version: "v1",
        method: "GET",
        path: "/api/user/related",
        summary: "List related user associations between platform users and credential usernames",
        auth_scope: "A2A User Management (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Item endpoint: GET /api/user/related/{id}.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "users-scim-v2",
        module: "scim",
        api_version: "v2",
        method: "GET",
        path: "/iso/scim/v2/Users",
        summary: "SCIM 2.0 identity provisioning endpoint for IGA/IdP user & group sync",
        auth_scope: "SCIM Bearer Token",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Supports RFC 7643/7644 Users and Groups provisioning.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
    ApiEntry {
        id: "dashboards-metrics",
        module: "dashboards",
        api_version: "v1",
        method: "GET",
        path: "/api/dashboard",
        summary: "Query compiled platform metrics (remote sessions, credentials, suspicious actions)",
        auth_scope: "A2A Dashboards (Read)",
        safety_level: "read",
        custody_behavior: "none",
        notes: "Authorize the Dashboards resource under A2A Authorizations.",
        docs_url: "https://docs.senhasegura.io/docs/about-senhasegura-apis",
    },
];

pub fn search_catalog(
    query: Option<&str>,
    module: Option<&str>,
    method: Option<&str>,
    api_version: Option<&str>,
    limit: usize,
) -> Vec<CatalogSearchHit> {
    let terms: Vec<String> = query
        .unwrap_or("")
        .split_whitespace()
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();

    let mut hits: Vec<CatalogSearchHit> = API_CATALOG
        .iter()
        .filter(|e| {
            module.is_none_or(|m| e.module.eq_ignore_ascii_case(m))
                && method.is_none_or(|m| e.method.eq_ignore_ascii_case(m))
                && api_version.is_none_or(|v| e.api_version.eq_ignore_ascii_case(v))
        })
        .filter_map(|e| {
            if terms.is_empty() {
                return Some(CatalogSearchHit {
                    score: 1,
                    entry: e.clone(),
                });
            }
            let path_l = e.path.to_ascii_lowercase();
            let id_l = e.id.to_ascii_lowercase();
            let mod_l = e.module.to_ascii_lowercase();
            let sum_l = e.summary.to_ascii_lowercase();
            let notes_l = e.notes.to_ascii_lowercase();
            let custody_l = e.custody_behavior.to_ascii_lowercase();

            let mut score = 0i32;
            let mut matched_terms = 0i32;
            for term in &terms {
                let mut term_score = 0i32;
                if path_l.contains(term) {
                    term_score += 12;
                }
                if id_l.contains(term) {
                    term_score += 6;
                }
                if mod_l.contains(term) {
                    term_score += 5;
                }
                if sum_l.contains(term) {
                    term_score += 4;
                }
                if custody_l.contains(term) {
                    term_score += 3;
                }
                if notes_l.contains(term) {
                    term_score += 2;
                }
                if term_score > 0 {
                    matched_terms += 1;
                    score += term_score;
                }
            }
            if score > 0 {
                score += matched_terms * 10;
                Some(CatalogSearchHit {
                    score,
                    entry: e.clone(),
                })
            } else {
                None
            }
        })
        .collect();

    hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.entry.id.cmp(b.entry.id)));
    hits.truncate(limit.max(1));
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_search_finds_custody_and_v2_endpoints() {
        let senha = search_catalog(Some("senha"), Some("pam"), None, None, 5);
        assert!(!senha.is_empty());
        assert_eq!(senha[0].entry.path, "/iso/coe/senha?credentialId={id}");

        let custody_pair = search_catalog(Some("custody senha"), Some("pam"), None, None, 5);
        assert!(custody_pair.len() >= 2);
        let paths: Vec<&str> = custody_pair.iter().map(|h| h.entry.path).collect();
        assert!(paths.contains(&"/iso/coe/senha?credentialId={id}"));
        assert!(paths.contains(&"/iso/pam/credential/custody/{id}"));

        let v2 = search_catalog(Some("checkin"), Some("pam"), None, Some("v2"), 5);
        assert!(!v2.is_empty());
        assert_eq!(v2[0].entry.path, "/api/v2/pam/credentials/{id}/checkin");
    }
}
