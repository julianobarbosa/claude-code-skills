import { beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const WRAPPER = resolve(import.meta.dir, "Senhasegura.ts");

function runCli(args: string[], envOverrides: Record<string, string> = {}) {
  return spawnSync("bun", [WRAPPER, ...args], {
    env: { ...process.env, ...envOverrides },
    encoding: "utf8",
  });
}

describe("Senhasegura Rust CLI wrapper", () => {
  beforeAll(() => {
    const build = runCli(["catalog-search", "--limit", "1"]);
    expect(build.status).toBe(0);
  }, 120_000);
  it("finds custody and v2 endpoints offline via catalog-search", () => {
    const res = runCli(["catalog-search", "--query", "custody senha", "--module", "pam"]);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.count).toBeGreaterThan(1);
    const paths = parsed.hits.map((h: { entry: { path: string } }) => h.entry.path);
    expect(paths).toContain("/iso/coe/senha?credentialId={id}");
    expect(paths).toContain("/iso/pam/credential/custody/{id}");
  });

  it("blocks plaintext http:// URLs for non-loopback hosts", () => {
    const res = runCli(["auth", "status"], {
      SENHASEGURA_URL: "http://vault.example.com",
      SENHASEGURA_CLIENT_ID: "cid",
      SENHASEGURA_CLIENT_SECRET: "csec",
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("https://");
  });

  it("blocks write and delete calls unless explicit safety flags are provided", () => {
    const tmp = mkdtempSync(join(tmpdir(), "segura-test-"));
    try {
      const env = {
        SENHASEGURA_URL: "http://127.0.0.1:9",
        SENHASEGURA_CLIENT_ID: "cid",
        SENHASEGURA_CLIENT_SECRET: "csec",
        SENHASEGURA_TOKEN_CACHE_PATH: join(tmp, "token-cache.json"),
      };
      const writeBlocked = runCli(["call", "POST", "/api/pam/credential", "--body", "{}"], env);
      expect(writeBlocked.status).toBe(1);
      expect(writeBlocked.stderr).toContain("--allow-writes");

      const deleteBlocked = runCli(
        ["call", "DELETE", "/api/pam/credential/12", "--allow-writes"],
        env,
      );
      expect(deleteBlocked.status).toBe(1);
      expect(deleteBlocked.stderr).toContain("--allow-delete");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves JSON-RPC 2.0 MCP initialize, tools/list, and catalog search over stdio", () => {
    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "senhasegura_catalog_search",
          arguments: { query: "access-policies", module: "pam" },
        },
      }),
    ].join("\n") + "\n";

    const res = spawnSync("bun", [WRAPPER, "mcp"], {
      input,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.length).toBe(3);
    expect(lines[0].result.serverInfo.name).toBe("senhasegura-mcp-rs");
    expect(lines[1].result.tools.some((t: { name: string }) => t.name === "senhasegura_catalog_search")).toBe(true);
    expect(lines[2].result.isError).toBe(false);
    expect(lines[2].result.content[0].text).toContain("/api/v2/pam/access-policies");
  });
});
