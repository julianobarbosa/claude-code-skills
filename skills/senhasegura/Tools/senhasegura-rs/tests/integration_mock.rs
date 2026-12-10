use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use reqwest::Method;
use senhasegura_rs::client::SenhaseguraClient;
use senhasegura_rs::config::{Config, SecretString};
use senhasegura_rs::custody::with_password;
use senhasegura_rs::mcp::handle_request;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct MockCounters {
    token_calls: AtomicUsize,
    senha_calls: AtomicUsize,
    custody_releases: AtomicUsize,
    rate_limit_hits: AtomicUsize,
}

async fn spawn_mock_senhasegura() -> (String, Arc<MockCounters>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let counters = Arc::new(MockCounters {
        token_calls: AtomicUsize::new(0),
        senha_calls: AtomicUsize::new(0),
        custody_releases: AtomicUsize::new(0),
        rate_limit_hits: AtomicUsize::new(0),
    });

    let c = counters.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let counters = c.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let (status, extra_hdrs, body) = match (method, path) {
                    ("POST", "/iso/oauth2/token") => {
                        counters.token_calls.fetch_add(1, Ordering::SeqCst);
                        (
                            "200 OK",
                            "",
                            json!({
                                "access_token": "mock-token-abc",
                                "token_type": "Bearer",
                                "expires_in": 3600
                            })
                            .to_string(),
                        )
                    }
                    ("GET", "/iso/coe/senha?credentialId=123") => {
                        counters.senha_calls.fetch_add(1, Ordering::SeqCst);
                        (
                            "200 OK",
                            "",
                            json!({
                                "response": {
                                    "status": 200,
                                    "credential": {
                                        "id": "123",
                                        "password": "mock-db-password",
                                        "expiration": "2026-12-31T23:59:59Z"
                                    }
                                }
                            })
                            .to_string(),
                        )
                    }
                    ("DELETE", "/iso/pam/credential/custody/123") => {
                        counters.custody_releases.fetch_add(1, Ordering::SeqCst);
                        ("200 OK", "", json!({ "response": { "status": 200 } }).to_string())
                    }
                    ("GET", "/api/v2/pam/credentials") => {
                        let hit = counters.rate_limit_hits.fetch_add(1, Ordering::SeqCst);
                        if hit == 0 {
                            (
                                "429 Too Many Requests",
                                "Retry-After: 0\r\n",
                                json!({ "error": "rate_limited" }).to_string(),
                            )
                        } else {
                            (
                                "200 OK",
                                "",
                                json!({ "credentials": [{ "id": "123", "identifier": "db-prod" }] })
                                    .to_string(),
                            )
                        }
                    }
                    _ => ("404 Not Found", "", json!({ "error": "not found" }).to_string()),
                };

                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra_hdrs}Connection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    (format!("http://{addr}"), counters)
}

fn test_config(base_url: String) -> Config {
    Config {
        base_url: Some(base_url),
        client_id: Some("test-client-id-001".to_string()),
        client_secret: Some(SecretString::new("test-client-secret-xyz")),
        tenant: None,
        token_path: "/iso/oauth2/token".to_string(),
        ca_bundle: None,
        insecure_tls: false,
        timeout_secs: 5,
        max_retries: 2,
        data_dir: std::env::temp_dir().join("senhasegura-rs-test"),
        token_cache_path: std::env::temp_dir().join("senhasegura-rs-test-cache.json"),
        no_token_cache: true,
        warnings: Vec::new(),
    }
}

#[tokio::test]
async fn caches_token_retries_429_and_always_releases_custody() {
    let (base_url, counters) = spawn_mock_senhasegura().await;
    let client = SenhaseguraClient::new(test_config(base_url)).unwrap();

    // 1. Call with 429 on first attempt -> retries and caches token
    let res = client
        .request(Method::GET, "/api/v2/pam/credentials", None, &[])
        .await
        .unwrap();
    assert_eq!(res.status, 200);
    assert_eq!(counters.token_calls.load(Ordering::SeqCst), 1);
    assert_eq!(counters.rate_limit_hits.load(Ordering::SeqCst), 2);

    // 2. with_password succeeds and releases custody using cached token
    let ok_outcome = with_password(&client, "123", false, |secret, _| async move {
        assert_eq!(secret.expose(), "mock-db-password");
        Ok("connected")
    })
    .await
    .unwrap();
    assert!(ok_outcome.custody_released);
    assert_eq!(counters.custody_releases.load(Ordering::SeqCst), 1);

    // 3. with_password STILL releases custody even when callback errors
    let err_res = with_password::<(), _, _>(&client, "123", false, |_secret, _| async move {
        anyhow::bail!("simulated downstream failure");
    })
    .await;
    assert!(err_res.is_err());
    assert_eq!(counters.custody_releases.load(Ordering::SeqCst), 2);
    // Token still reused (not re-fetched)
    assert_eq!(counters.token_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn mcp_server_handles_initialize_list_and_custody_call() {
    let (base_url, counters) = spawn_mock_senhasegura().await;
    let client = SenhaseguraClient::new(test_config(base_url)).unwrap();

    let init_req: Value = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {}
    });
    let resp = handle_request(
        &client,
        false,
        serde_json::from_value(init_req).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(resp["result"]["serverInfo"]["name"], "senhasegura-mcp-rs");

    let list_req: Value = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list"
    });
    let list_resp = handle_request(
        &client,
        false,
        serde_json::from_value(list_req).unwrap(),
    )
    .await
    .unwrap();
    let tools = list_resp["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "senhasegura_catalog_search"));
    assert!(!tools.iter().any(|t| t["name"] == "senhasegura_rotate_credential"));

    let pw_req: Value = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "senhasegura_get_password",
            "arguments": { "credentialId": "123" }
        }
    });
    let pw_resp = handle_request(
        &client,
        false,
        serde_json::from_value(pw_req).unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(pw_resp["result"]["isError"], false);
    assert_eq!(counters.custody_releases.load(Ordering::SeqCst), 1);
}
