use anyhow::Result;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::catalog::search_catalog;
use crate::client::SenhaseguraClient;
use crate::custody::with_password;
use crate::safety::redact_secrets;

const PROTOCOL_VERSION: &str = "2024-11-05";

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    #[serde(default)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Option<Value>,
}

/// Runs the native Rust stdio JSON-RPC 2.0 MCP server.
pub async fn run_stdio_server(client: SenhaseguraClient, allow_writes: bool) -> Result<()> {
    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut reader = BufReader::new(stdin).lines();

    while let Some(line) = reader.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {e}") }
                });
                write_line(&mut stdout, &err_resp).await?;
                continue;
            }
        };

        if let Some(resp) = handle_request(&client, allow_writes, req).await {
            write_line(&mut stdout, &resp).await?;
        }
    }
    Ok(())
}

async fn write_line(stdout: &mut tokio::io::Stdout, value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    stdout.write_all(&bytes).await?;
    stdout.flush().await?;
    Ok(())
}

pub async fn handle_request(
    client: &SenhaseguraClient,
    allow_writes: bool,
    req: JsonRpcRequest,
) -> Option<Value> {
    let _ = req.jsonrpc.as_deref();
    let id = req.id.clone();

    // Notifications (no id) produce no JSON-RPC response.
    if req.method == "notifications/initialized" || id.is_none() {
        return None;
    }

    let id = id.unwrap_or(Value::Null);
    match req.method.as_str() {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "senhasegura-mcp-rs",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        })),
        "ping" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": tool_definitions(allow_writes) }
        })),
        "tools/call" => {
            let params = req.params.unwrap_or(Value::Null);
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let res = dispatch_tool(client, allow_writes, name, &args).await;
            match res {
                Ok(payload) => Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": serde_json::to_string_pretty(&payload).unwrap_or_default()
                        }],
                        "isError": false
                    }
                })),
                Err(err) => {
                    let msg = redact_secrets(&format!("{err:#}"), &client.config().secrets_to_redact());
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": msg }],
                            "isError": true
                        }
                    }))
                }
            }
        }
        other => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {other}") }
        })),
    }
}

pub fn tool_definitions(allow_writes: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "name": "senhasegura_catalog_search",
            "description": "Search the offline Senhasegura API catalog (A2A, PAM v1/v2, DSM, MySafe, Certificate Manager, SCIM, Dashboards).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search terms" },
                    "module": { "type": "string", "description": "Optional module filter (auth, pam, platform, dsm, mysafe, cert, users, scim, dashboards)" },
                    "api_version": { "type": "string", "description": "Optional version filter (v1, v2)" },
                    "limit": { "type": "integer", "description": "Max hits (default 10)" }
                }
            }
        }),
        json!({
            "name": "senhasegura_list_credentials",
            "description": "List PAM Core credentials visible to this A2A authorization (metadata only).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "v2": { "type": "boolean", "description": "Use /api/v2/pam/credentials instead of /api/pam/credential" }
                }
            }
        }),
        json!({
            "name": "senhasegura_get_credential",
            "description": "Get PAM Core credential metadata by ID (no password).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Credential ID" },
                    "v2": { "type": "boolean", "description": "Use v2 endpoint" }
                },
                "required": ["id"]
            }
        }),
        json!({
            "name": "senhasegura_get_password",
            "description": "Retrieve a PAM Core password via /iso/coe/senha with automatic custody release.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "credentialId": { "type": "string", "description": "Credential ID" },
                    "v2Checkin": { "type": "boolean", "description": "Use v2 checkin instead of v1 DELETE custody" }
                },
                "required": ["credentialId"]
            }
        }),
        json!({
            "name": "senhasegura_list_ssh_keys",
            "description": "List SSH keys registered in PAM Core.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "v2": { "type": "boolean", "description": "Use /api/v2/pam/ssh-keys" }
                }
            }
        }),
        json!({
            "name": "senhasegura_get_ssh_key",
            "description": "Get an SSH key by ID (private key masked unless reveal_secret=true).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "SSH key ID" },
                    "v2": { "type": "boolean", "description": "Use v2 endpoint" },
                    "reveal_secret": { "type": "boolean", "description": "Include private_key material (default false)" }
                },
                "required": ["id"]
            }
        }),
        json!({
            "name": "senhasegura_dsm_list_secrets",
            "description": "List secrets in DevOps Secret Manager (DSM).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "application": { "type": "string", "description": "Optional application filter" }
                }
            }
        }),
        json!({
            "name": "senhasegura_dsm_get_secret",
            "description": "Get a DSM secret by identifier.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "identifier": { "type": "string", "description": "Secret identifier" }
                },
                "required": ["identifier"]
            }
        }),
        json!({
            "name": "senhasegura_mysafe_list_passwords",
            "description": "List passwords stored in MySafe.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tag": { "type": "string" },
                    "name": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "senhasegura_cert_request_status",
            "description": "Check Certificate Manager signing request status by request ID.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "request_id": { "type": "string", "description": "Certificate request ID" }
                },
                "required": ["request_id"]
            }
        }),
    ];

    if allow_writes {
        tools.push(json!({
            "name": "senhasegura_rotate_credential",
            "description": "Trigger password rotation for a PAM Core credential (requires SENHASEGURA_MCP_ALLOW_WRITES=true / --allow-writes).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Credential ID" },
                    "v2": { "type": "boolean", "description": "Use /api/v2/pam/credentials/{id}/rotate" }
                },
                "required": ["id"]
            }
        }));
        tools.push(json!({
            "name": "senhasegura_rotate_ssh_key",
            "description": "Trigger rotation for a PAM Core SSH key (requires SENHASEGURA_MCP_ALLOW_WRITES=true / --allow-writes).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "SSH key ID" },
                    "v2": { "type": "boolean", "description": "Use /api/v2/pam/ssh-keys/{id}/rotate" }
                },
                "required": ["id"]
            }
        }));
    }

    tools
}

async fn dispatch_tool(
    client: &SenhaseguraClient,
    allow_writes: bool,
    name: &str,
    args: &Value,
) -> Result<Value> {
    let str_arg = |k: &str| -> Option<String> {
        args.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let bool_arg = |k: &str| -> bool { args.get(k).and_then(Value::as_bool).unwrap_or(false) };

    match name {
        "senhasegura_catalog_search" => {
            let query = str_arg("query");
            let module = str_arg("module");
            let api_version = str_arg("api_version");
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(10) as usize;
            let hits = search_catalog(
                query.as_deref(),
                module.as_deref(),
                None,
                api_version.as_deref(),
                limit,
            );
            Ok(json!({ "count": hits.len(), "hits": hits }))
        }
        "senhasegura_list_credentials" => {
            let path = if bool_arg("v2") {
                "/api/v2/pam/credentials"
            } else {
                "/api/pam/credential"
            };
            Ok(client.request(Method::GET, path, None, &[]).await?.body)
        }
        "senhasegura_get_credential" => {
            let id = str_arg("id").ok_or_else(|| anyhow::anyhow!("id is required"))?;
            let enc = encode_seg(&id);
            let path = if bool_arg("v2") {
                format!("/api/v2/pam/credentials/{enc}")
            } else {
                format!("/api/pam/credential/{enc}")
            };
            Ok(client.request(Method::GET, &path, None, &[]).await?.body)
        }
        "senhasegura_get_password" => {
            let id = str_arg("credentialId").ok_or_else(|| anyhow::anyhow!("credentialId is required"))?;
            let v2_checkin = bool_arg("v2Checkin");
            let outcome = with_password(client, &id, v2_checkin, |secret, exp| async move {
                Ok(json!({
                    "password": secret.expose(),
                    "expiration": exp,
                }))
            })
            .await?;
            Ok(serde_json::to_value(outcome)?)
        }
        "senhasegura_list_ssh_keys" => {
            let path = if bool_arg("v2") {
                "/api/v2/pam/ssh-keys"
            } else {
                "/api/pam/sshkey"
            };
            Ok(client.request(Method::GET, path, None, &[]).await?.body)
        }
        "senhasegura_get_ssh_key" => {
            let id = str_arg("id").ok_or_else(|| anyhow::anyhow!("id is required"))?;
            let enc = encode_seg(&id);
            let path = if bool_arg("v2") {
                format!("/api/v2/pam/ssh-keys/{enc}")
            } else {
                format!("/api/pam/sshkey/{enc}")
            };
            let mut body = client.request(Method::GET, &path, None, &[]).await?.body;
            if !bool_arg("reveal_secret") {
                mask_json_fields(&mut body, &["private_key", "passphrase"]);
            }
            Ok(body)
        }
        "senhasegura_dsm_list_secrets" => {
            let path = match str_arg("application") {
                Some(app) => format!("/api/dsm/secret?application={}", encode_seg(&app)),
                None => "/api/dsm/secret".to_string(),
            };
            Ok(client.request(Method::GET, &path, None, &[]).await?.body)
        }
        "senhasegura_dsm_get_secret" => {
            let identifier = str_arg("identifier")
                .ok_or_else(|| anyhow::anyhow!("identifier is required"))?;
            let path = format!("/api/dsm/secret/{}", encode_seg(&identifier));
            Ok(client.request(Method::GET, &path, None, &[]).await?.body)
        }
        "senhasegura_mysafe_list_passwords" => {
            let mut qp = Vec::new();
            if let Some(tag) = str_arg("tag") {
                qp.push(format!("tag={}", encode_seg(&tag)));
            }
            if let Some(name_f) = str_arg("name") {
                qp.push(format!("name={}", encode_seg(&name_f)));
            }
            let path = if qp.is_empty() {
                "/api/mysafe/password".to_string()
            } else {
                format!("/api/mysafe/password?{}", qp.join("&"))
            };
            Ok(client.request(Method::GET, &path, None, &[]).await?.body)
        }
        "senhasegura_cert_request_status" => {
            let rid = str_arg("request_id")
                .ok_or_else(|| anyhow::anyhow!("request_id is required"))?;
            let path = format!("/api/certificate/request/status/{}", encode_seg(&rid));
            Ok(client.request(Method::GET, &path, None, &[]).await?.body)
        }
        "senhasegura_rotate_credential" => {
            if !allow_writes {
                anyhow::bail!("senhasegura_rotate_credential requires --allow-writes");
            }
            let id = str_arg("id").ok_or_else(|| anyhow::anyhow!("id is required"))?;
            let enc = encode_seg(&id);
            let path = if bool_arg("v2") {
                format!("/api/v2/pam/credentials/{enc}/rotate")
            } else {
                format!("/api/pam/credential/{enc}/rotate")
            };
            Ok(client.request(Method::POST, &path, None, &[]).await?.body)
        }
        "senhasegura_rotate_ssh_key" => {
            if !allow_writes {
                anyhow::bail!("senhasegura_rotate_ssh_key requires --allow-writes");
            }
            let id = str_arg("id").ok_or_else(|| anyhow::anyhow!("id is required"))?;
            let enc = encode_seg(&id);
            let path = if bool_arg("v2") {
                format!("/api/v2/pam/ssh-keys/{enc}/rotate")
            } else {
                format!("/api/pam/sshkey/{enc}/rotate")
            };
            Ok(client.request(Method::POST, &path, None, &[]).await?.body)
        }
        other => anyhow::bail!("Unknown tool: {other}"),
    }
}

fn encode_seg(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

pub fn mask_json_fields(value: &mut Value, fields: &[&str]) {
    match value {
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if fields.iter().any(|f| k.eq_ignore_ascii_case(f)) && v.is_string() {
                    *v = Value::String("[REDACTED]".to_string());
                } else {
                    mask_json_fields(v, fields);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                mask_json_fields(item, fields);
            }
        }
        _ => {}
    }
}
