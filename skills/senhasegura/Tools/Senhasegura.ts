#!/usr/bin/env bun
/**
 * Senhasegura.ts — Builds (when missing or --rebuild) and executes the Rust `senhasegura-rs` CLI
 * while storing build artifacts, compiled binaries, and 0600 token caches outside git under
 * $XDG_DATA_HOME/senhasegura-rs (or ~/.local/share/senhasegura-rs).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const TOOL_DIR = dirname(resolve(import.meta.path));
const CRATE_DIR = join(TOOL_DIR, "senhasegura-rs");
const DATA_DIR =
  process.env.SENHASEGURA_DATA_DIR ||
  join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "senhasegura-rs");
const TARGET_DIR = join(DATA_DIR, "target");
const BIN_DIR = join(DATA_DIR, "bin");
const BIN_NAME = process.platform === "win32" ? "senhasegura-rs.exe" : "senhasegura-rs";
const BIN_PATH = join(BIN_DIR, BIN_NAME);
const RELEASE_BIN = join(TARGET_DIR, "release", BIN_NAME);

function newestMtime(dir: string): number {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, newestMtime(full));
    } else if (entry.isFile()) {
      latest = Math.max(latest, statSync(full).mtimeMs);
    }
  }
  return latest;
}

function needsBuild(forceRebuild: boolean): boolean {
  if (forceRebuild || !existsSync(BIN_PATH)) return true;
  const binMtime = statSync(BIN_PATH).mtimeMs;
  return newestMtime(CRATE_DIR) > binMtime;
}

function buildBinary(): void {
  mkdirSync(BIN_DIR, { recursive: true });
  mkdirSync(TARGET_DIR, { recursive: true });
  const cargoArgs = ["build", "--release"];
  if (existsSync(join(CRATE_DIR, "Cargo.lock"))) {
    cargoArgs.push("--offline");
  }
  execFileSync("cargo", cargoArgs, {
    cwd: CRATE_DIR,
    env: { ...process.env, CARGO_TARGET_DIR: TARGET_DIR },
    stdio: "inherit",
  });
  copyFileSync(RELEASE_BIN, BIN_PATH);
}

const rawArgs = process.argv.slice(2);
const forceRebuild = rawArgs[0] === "--rebuild";
const cliArgs = forceRebuild ? rawArgs.slice(1) : rawArgs;

if (needsBuild(forceRebuild)) {
  buildBinary();
}

if (cliArgs.length === 0 && forceRebuild) {
  console.log(JSON.stringify({ ok: true, built: BIN_PATH }));
  process.exit(0);
}

const res = spawnSync(BIN_PATH, cliArgs, {
  env: { ...process.env, SENHASEGURA_DATA_DIR: DATA_DIR },
  stdio: "inherit",
});

process.exit(res.status ?? 1);
