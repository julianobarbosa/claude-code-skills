# RunMcpServer

Native Rust stdio JSON-RPC 2.0 MCP server (`senhasegura-rs mcp`) exposing offline API discovery, metadata reads, custody-guarded password checkout, DSM, MySafe, and Certificate Manager tools.

## Ideal State

- MCP server configuration launches `bun <skill-dir>/Tools/Senhasegura.ts mcp` (or the compiled `senhasegura-rs mcp` binary) over `stdio`, passes credentials strictly via environment variables (`SENHASEGURA_URL`, `SENHASEGURA_CLIENT_ID`, `SENHASEGURA_CLIENT_SECRET`), and leaves write tools disabled by default.
- Calling `senhasegura_get_password` via MCP automatically executes custody release (`DELETE /iso/pam/credential/custody/{id}` or `v2Checkin`), and errors returned by MCP tools redact known secrets.

## Anti-criteria

- Never enables `--allow-writes` / `SENHASEGURA_MCP_ALLOW_WRITES=true` in client MCP configs unless the user explicitly asks to expose rotation tools.
- Never hardcodes real `SENHASEGURA_CLIENT_ID`, `SENHASEGURA_CLIENT_SECRET`, or internal hostnames inside checked-in MCP config snippets.

## Safety gates

- **Read-only MCP surface by default:** `senhasegura_rotate_credential` and `senhasegura_rotate_ssh_key` are omitted from `tools/list` and blocked in `tools/call` unless `--allow-writes` or `SENHASEGURA_MCP_ALLOW_WRITES=true` is set.
- **Secret masking:** `senhasegura_get_ssh_key` masks `private_key` and `passphrase` unless `reveal_secret: true` is explicitly passed.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Tool contract

Start the Rust MCP server over stdio (builds automatically on first launch):

```bash
bun skills/Senhasegura/Tools/Senhasegura.ts mcp
```

Client config snippet (`.claude/settings.json` or MCP client config):

```json
{
  "mcpServers": {
    "senhasegura": {
      "command": "bun",
      "args": ["run", "~/.claude/skills/Senhasegura/Tools/Senhasegura.ts", "mcp"],
      "env": {
        "SENHASEGURA_URL": "https://senhasegura.example.com",
        "SENHASEGURA_CLIENT_ID": "${SENHASEGURA_CLIENT_ID}",
        "SENHASEGURA_CLIENT_SECRET": "${SENHASEGURA_CLIENT_SECRET}"
      }
    }
  }
}
```

### Intent-to-Flag Mapping

| User says | Flag / Env | Effect |
|---|---|---|
| "start read-only MCP server" (default) | `mcp` | Exposes catalog search, read, and custody-safe `get_password` tools only |
| "allow credential/SSH key rotation via MCP" | `mcp --allow-writes` / `SENHASEGURA_MCP_ALLOW_WRITES=true` | Registers `senhasegura_rotate_credential` and `senhasegura_rotate_ssh_key` |
| "rebuild Rust MCP binary first" | `--rebuild mcp` | Forces `cargo build --release` before launching stdio transport |

## References

- `Tools/Senhasegura.help.md` — Full environment variable and flag documentation.
- `References/SecurityBestPractices.md` — Least-privilege A2A authorization for MCP server hosts.
