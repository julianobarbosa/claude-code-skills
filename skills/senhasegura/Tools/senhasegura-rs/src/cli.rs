use clap::{Parser, Subcommand, ValueEnum};

#[derive(Debug, Parser)]
#[command(
    name = "senhasegura-rs",
    version,
    about = "Rust CLI and stdio MCP server for Senhasegura (Segura) A2A API discovery and custody-safe execution"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum OutputFormat {
    Json,
    Table,
}

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Search the offline Senhasegura API catalog (A2A, PAM v1/v2, DSM, MySafe, Certs, SCIM, Dashboards)
    CatalogSearch {
        /// Free-text search terms (e.g. "custody senha", "ssh rotate", "mysafe note")
        #[arg(long)]
        query: Option<String>,
        /// Filter by module (auth, pam, platform, dsm, mysafe, cert, users, scim, dashboards)
        #[arg(long)]
        module: Option<String>,
        /// Filter by HTTP method (GET, POST, PUT, PATCH, DELETE)
        #[arg(long)]
        method: Option<String>,
        /// Filter by API version (v1, v2)
        #[arg(long)]
        api_version: Option<String>,
        /// Maximum hits to return
        #[arg(long, default_value_t = 15)]
        limit: usize,
        /// Output format
        #[arg(long, value_enum, default_value_t = OutputFormat::Json)]
        output: OutputFormat,
    },

    /// Inspect or manage OAuth 2.0 client_credentials authentication and token cache
    Auth {
        #[command(subcommand)]
        action: AuthCommands,
    },

    /// Execute an arbitrary authenticated Senhasegura API request (read-only by default)
    Call {
        /// HTTP method (GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE)
        method: String,
        /// Relative endpoint path starting with '/' (e.g. /api/v2/pam/credentials)
        path: String,
        /// JSON request body string
        #[arg(long)]
        body: Option<String>,
        /// Extra header in Name:Value form (repeatable, e.g. If-Match:"123")
        #[arg(long = "header")]
        headers: Vec<String>,
        /// Required to permit POST, PUT, PATCH, or DELETE calls
        #[arg(long)]
        allow_writes: bool,
        /// Required alongside --allow-writes to permit DELETE calls
        #[arg(long)]
        allow_delete: bool,
        /// Resource identifier matching the final segment of a DELETE path
        #[arg(long)]
        confirm_id: Option<String>,
    },

    /// PAM Core operations with automatic RAII custody release on password checkout
    Pam {
        #[command(subcommand)]
        action: PamCommands,
    },

    /// DevOps Secret Manager (DSM) secret operations
    Dsm {
        #[command(subcommand)]
        action: DsmCommands,
    },

    /// MySafe vault operations (passwords, notes, API secrets)
    Mysafe {
        #[command(subcommand)]
        action: MysafeCommands,
    },

    /// Certificate Manager operations
    Cert {
        #[command(subcommand)]
        action: CertCommands,
    },

    /// Run the native Rust stdio JSON-RPC 2.0 MCP server
    Mcp {
        /// Expose write tools (credential/SSH key rotation) in addition to read-only tools
        #[arg(long, env = "SENHASEGURA_MCP_ALLOW_WRITES")]
        allow_writes: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum AuthCommands {
    /// Show configured URL, masked client ID, and cached token status (never prints secrets)
    Status,
    /// Acquire or return a cached OAuth 2.0 token (validates connectivity; masks token unless --raw)
    Token {
        /// Force refreshing the token even if cached
        #[arg(long)]
        refresh: bool,
        /// Print raw token string on stdout (use carefully in subshells, never log)
        #[arg(long)]
        raw: bool,
    },
    /// Clear cached token for the current (base_url, client_id)
    Clear,
}

#[derive(Debug, Subcommand)]
pub enum PamCommands {
    /// List PAM Core credentials (metadata only)
    ListCredentials {
        /// Use v2 canonical endpoint (/api/v2/pam/credentials) instead of v1 (/api/pam/credential)
        #[arg(long)]
        v2: bool,
    },
    /// Get PAM Core credential metadata by ID (no password)
    GetCredential {
        id: String,
        #[arg(long)]
        v2: bool,
    },
    /// Checkout password via /iso/coe/senha and immediately release custody (masked by default)
    WithPassword {
        id: String,
        /// Include plaintext password in JSON output (default masks password to verify checkout+release safely)
        #[arg(long)]
        reveal_secret: bool,
        /// Release via v2 POST /api/v2/pam/credentials/{id}/checkin instead of v1 DELETE /iso/pam/credential/custody/{id}
        #[arg(long)]
        v2_checkin: bool,
    },
    /// Explicitly release credential custody (v1 DELETE or v2 checkin)
    ReleaseCustody {
        id: String,
        #[arg(long)]
        v2_checkin: bool,
    },
    /// Trigger immediate credential password rotation (requires --allow-writes)
    RotateCredential {
        id: String,
        #[arg(long)]
        v2: bool,
        #[arg(long)]
        allow_writes: bool,
    },
    /// List SSH keys registered in PAM Core
    ListSshKeys {
        #[arg(long)]
        v2: bool,
    },
    /// Get SSH key metadata (masks private_key unless --reveal-secret is passed)
    GetSshKey {
        id: String,
        #[arg(long)]
        v2: bool,
        #[arg(long)]
        reveal_secret: bool,
    },
    /// Trigger SSH key rotation (requires --allow-writes)
    RotateSshKey {
        id: String,
        #[arg(long)]
        v2: bool,
        #[arg(long)]
        allow_writes: bool,
    },
    /// List remote proxy sessions (v2 /api/v2/pam/sessions)
    ListSessions,
    /// Inspect asynchronous PAM v2 rotation job status (/api/v2/pam/jobs/{job_id})
    GetJob { job_id: String },
}

#[derive(Debug, Subcommand)]
pub enum DsmCommands {
    /// List DSM secrets (optionally filtered by application)
    ListSecrets {
        #[arg(long)]
        application: Option<String>,
    },
    /// Get a DSM secret by identifier (masks secret values unless --reveal-secret)
    GetSecret {
        identifier: String,
        #[arg(long)]
        reveal_secret: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum MysafeCommands {
    /// List MySafe passwords
    ListPasswords {
        #[arg(long)]
        tag: Option<String>,
        #[arg(long)]
        name: Option<String>,
    },
    /// Get a MySafe password by ID (masks password unless --reveal-secret)
    GetPassword {
        id: String,
        #[arg(long)]
        reveal_secret: bool,
    },
    /// List MySafe notes
    ListNotes {
        #[arg(long)]
        tag: Option<String>,
    },
    /// List MySafe API secrets
    ListSecrets {
        #[arg(long)]
        tag: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum CertCommands {
    /// Check certificate signing request status (/api/certificate/request/status/{request_id})
    RequestStatus { request_id: String },
}
