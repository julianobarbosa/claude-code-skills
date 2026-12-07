#!/usr/bin/env bun
/**
 * Mirror.ts — seed (or re-sync) a GitHub mirror of an Azure Repos repository.
 *
 * Creates (or reconciles) the GitHub repo, fetches every branch and tag from Azure DevOps
 * (skipping refs/pull/*), atomically force-pushes with --prune to GitHub, updates the
 * default branch if renamed, and proves every branch and tag SHA matches on both sides.
 * Optional --write-pipeline drops the sync pipeline into a checkout.
 *
 * Every external command runs through an argv array with a bounded timeout, and no
 * token is ever placed on a command line, in a URL, or in output.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export type Config = {
  githubOrg?: string;
  githubHost?: string;
  visibility?: "private" | "internal";
  pipelineFile?: string;
  variableGroup?: string;
  tokenVariable?: string;
};

export class CliError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
  }
}

const CONFIG_PATH = process.env.ADO_GITHUB_MIRROR_CONFIG ?? join(homedir(), ".config/ado-github-mirror/config.json");
const TEMPLATE = join(dirname(import.meta.path), "MirrorPipeline.yaml");
const ADO_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
const GH_CRED = "!gh auth git-credential";
const DEFAULT_TIMEOUT_MS = 120_000;
const INCOMPLETE_LOCK_GRACE_MS = 5_000;

function usage(code = 0): never {
  console.log(readFileSync(join(dirname(import.meta.path), "Mirror.help.md"), "utf8"));
  process.exit(code);
}

function run(
  argv: string[],
  opts: { cwd?: string; allowFail?: boolean; env?: Record<string, string>; timeoutMs?: number } = {},
) {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const p = Bun.spawnSync(argv, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  const out = p.stdout.toString().trim();
  const err = p.stderr.toString().trim();
  const timedOut = p.exitCode === null || p.signalCode === "SIGTERM";
  if ((p.exitCode !== 0 || timedOut) && !opts.allowFail) {
    const reason = timedOut ? `timed out after ${timeout}ms` : `exit ${p.exitCode}`;
    throw new CliError(1, `✗ ${argv.slice(0, 3).join(" ")} … failed (${reason})${err ? `\n${err}` : ""}`);
  }
  return { ok: p.exitCode === 0 && !timedOut, out, err };
}

export function validateVisibility(raw: string): "private" | "internal" {
  if (raw === "private" || raw === "internal") return raw;
  throw new CliError(2, `✗ invalid --visibility '${raw}' — only 'private' or 'internal' are allowed`);
}

export function validateGitHubHost(raw: string): string {
  const host = raw.trim().toLowerCase();
  if (!host || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || !host.includes(".")) {
    throw new CliError(2, `✗ invalid --github-host '${raw}' — expected a hostname like github.com`);
  }
  return host;
}

export function isAzureDevOpsHttpsHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "dev.azure.com" ||
    host.endsWith(".dev.azure.com") ||
    (host.endsWith(".visualstudio.com") && host.length > ".visualstudio.com".length)
  );
}

function isAzureDevOpsSshUrl(raw: string): boolean {
  if (raw.startsWith("ssh://")) {
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      return host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com";
    } catch {
      return false;
    }
  }
  return /^[^@/:]+@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com):/i.test(raw);
}

/** Resolve and validate the ADO source URL; drop any embedded userinfo from HTTPS URLs. */
export function resolveSource(explicit: string | undefined, useBearer: boolean, originFallback?: string): string {
  const url = explicit ?? originFallback ?? "";
  if (!url) {
    throw new CliError(2, "✗ no source URL — pass --source <ado-git-url> or run inside an Azure Repos checkout");
  }
  if (url.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new CliError(2, `✗ invalid source URL: '${url}'`);
    }
    if (!isAzureDevOpsHttpsHost(parsed.hostname)) {
      throw new CliError(2, `✗ source host '${parsed.hostname}' is not an Azure Repos domain`);
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  }
  if (isAzureDevOpsSshUrl(url)) {
    if (useBearer) {
      throw new CliError(2, "✗ --ado-bearer requires an HTTPS Azure Repos URL, not SSH");
    }
    return url;
  }
  throw new CliError(2, `✗ source is not an Azure Repos URL: '${url}' — pass --source <url>`);
}

export function normalizeSourceForCompare(raw: string): string {
  if (raw.startsWith("https://")) {
    try {
      const u = new URL(raw);
      u.username = "";
      u.password = "";
      return u.toString().replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
    } catch {
      return raw.trim();
    }
  }
  return raw.trim().replace(/\.git$/i, "");
}

export function assertCheckoutMatchesSource(checkoutDir: string, resolvedSrc: string, originUrl: string | null) {
  if (!originUrl) {
    throw new CliError(2, `✗ --write-pipeline target '${checkoutDir}' is not a git checkout with an 'origin' remote`);
  }
  if (normalizeSourceForCompare(originUrl) !== normalizeSourceForCompare(resolvedSrc)) {
    throw new CliError(
      2,
      `✗ --write-pipeline target '${checkoutDir}' origin (${originUrl}) does not match resolved source (${resolvedSrc})`,
    );
  }
}

export function parseArgs(argv: string[] = Bun.argv.slice(2), cfgOverride?: Config) {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    if (i < 0) return undefined;
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) {
      throw new CliError(2, `✗ missing value for ${flag}`);
    }
    return val;
  };
  if (argv.includes("--help") || argv.includes("-h")) usage();
  const cfg: Config = cfgOverride ?? (existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {});
  const timeoutRaw = get("--timeout-ms");
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new CliError(2, `✗ invalid --timeout-ms '${timeoutRaw}'`);
  }
  return {
    source: get("--source"),
    org: get("--github-org") ?? cfg.githubOrg,
    githubHost: validateGitHubHost(get("--github-host") ?? cfg.githubHost ?? "github.com"),
    name: get("--name"),
    visibility: validateVisibility(get("--visibility") ?? cfg.visibility ?? "private"),
    adoBearer: argv.includes("--ado-bearer"),
    dryRun: argv.includes("--dry-run"),
    writePipeline: get("--write-pipeline"),
    timeoutMs,
    cfg,
  };
}

/** Env that authenticates the ADO fetch via a Bearer header while disabling stale credential helpers. */
function adoAuthEnv(useBearer: boolean, timeoutMs: number): Record<string, string> {
  if (!useBearer) return {};
  const tok = run(
    ["az", "account", "get-access-token", "--resource", ADO_RESOURCE, "--query", "accessToken", "-o", "tsv"],
    { timeoutMs },
  ).out;
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "http.extraHeader",
    GIT_CONFIG_VALUE_1: `Authorization: Bearer ${tok}`,
  };
}

export function refMap(lines: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of lines.split("\n").filter(Boolean)) {
    const [sha, ref] = l.split(/\s+/);
    if (ref && (ref.startsWith("refs/heads/") || (ref.startsWith("refs/tags/") && !ref.endsWith("^{}")))) {
      m.set(ref, sha);
    }
  }
  return m;
}

export function parseSymrefHead(lsRemoteSymrefOut: string): string | undefined {
  for (const line of lsRemoteSymrefOut.split("\n")) {
    const m = line.match(/^ref:\s+(refs\/heads\/\S+)\s+HEAD$/);
    if (m) return m[1];
  }
  return undefined;
}

export function hasDefaultBranchPathConflict(oldDefault: string | undefined, wantRefs: Iterable<string>): boolean {
  if (!oldDefault) return false;
  const oldRef = `refs/heads/${oldDefault}`;
  const oldPrefix = `${oldRef}/`;
  for (const ref of wantRefs) {
    if (ref.startsWith(oldPrefix) || oldRef.startsWith(`${ref}/`)) {
      return true;
    }
  }
  return false;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tryAcquireRecoveryMutex(mutexPath: string): (() => void) | null {
  try {
    const fd = openSync(mutexPath, "wx");
    try {
      writeFileSync(fd, String(process.pid));
    } finally {
      closeSync(fd);
    }
    return () => {
      try {
        unlinkSync(mutexPath);
      } catch {
        // ignore
      }
    };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    try {
      const pid = Number(readFileSync(mutexPath, "utf8").trim());
      const st = statSync(mutexPath);
      if ((Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) || Date.now() - st.mtimeMs > INCOMPLETE_LOCK_GRACE_MS) {
        unlinkSync(mutexPath);
      }
    } catch {
      // lost race or vanished
    }
    return null;
  }
}

export function acquireLock(targetKey: string, lockDir = tmpdir()): () => void {
  const safe = targetKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  const lockPath = join(lockDir, `ado-gh-mirror-${safe}.lock`);
  const mutexPath = `${lockPath}.recover`;
  const token = randomUUID();

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }));
      } catch (writeErr) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore
        }
        throw writeErr;
      }
      closeSync(fd);
      return () => {
        try {
          const current = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: string };
          if (current.token === token) unlinkSync(lockPath);
        } catch {
          // ignore if already removed or replaced
        }
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const releaseMutex = tryAcquireRecoveryMutex(mutexPath);
      if (!releaseMutex) continue;
      try {
        let stale = false;
        let ownerPid: number | undefined;
        try {
          const raw = readFileSync(lockPath, "utf8");
          if (!raw.trim()) {
            stale = Date.now() - statSync(lockPath).mtimeMs > INCOMPLETE_LOCK_GRACE_MS;
          } else {
            const info = JSON.parse(raw) as { pid?: number };
            ownerPid = info.pid;
            stale = typeof info.pid === "number" ? !isPidAlive(info.pid) : Date.now() - statSync(lockPath).mtimeMs > INCOMPLETE_LOCK_GRACE_MS;
          }
        } catch {
          try {
            stale = Date.now() - statSync(lockPath).mtimeMs > INCOMPLETE_LOCK_GRACE_MS;
          } catch {
            stale = false;
          }
        }
        if (stale) {
          unlinkSync(lockPath);
          continue;
        }
        throw new CliError(
          1,
          `✗ another mirror sync for ${targetKey} is running (pid ${ownerPid ?? "unknown"})`,
        );
      } finally {
        releaseMutex();
      }
    }
  }
  throw new CliError(1, `✗ could not acquire lock ${lockPath}`);
}

export function writePipeline(dest: string, repo: string, githubHost: string, defaultBranch: string, cfg: Config) {
  const rel = (cfg.pipelineFile ?? ".azure-pipeline-mirror-github.yaml").replace(/^\/+/, "");
  const file = join(dest, rel);
  mkdirSync(dirname(file), { recursive: true });
  const yamlEscapedBranch = defaultBranch.replaceAll("'", "''");
  const body = readFileSync(TEMPLATE, "utf8")
    .replaceAll("__GITHUB_REPO__", () => repo)
    .replaceAll("__GITHUB_HOST__", () => githubHost)
    .replaceAll("__DEFAULT_BRANCH__", () => yamlEscapedBranch)
    .replaceAll("__VARIABLE_GROUP__", () => cfg.variableGroup ?? "github-mirror")
    .replaceAll("__TOKEN_VARIABLE__", () => cfg.tokenVariable ?? "GITHUB_MIRROR_TOKEN");
  writeFileSync(file, body);
  console.log(`✓ pipeline written: ${file} (register with --yml-path /${rel} --branch ${defaultBranch})`);
}

type RepoInfo = {
  visibility?: string;
  has_issues?: boolean;
  has_wiki?: boolean;
  description?: string | null;
  default_branch?: string;
  permissions?: { push?: boolean; admin?: boolean };
};

function getRepoInfo(repo: string, ghEnv: Record<string, string>, timeoutMs: number): RepoInfo | null {
  const res = run(["gh", "api", `repos/${repo}`], { allowFail: true, env: ghEnv, timeoutMs });
  if (!res.ok) return null;
  return JSON.parse(res.out) as RepoInfo;
}

function mirrorDescription(src: string): string {
  return `Read-only mirror of ${src} — Azure DevOps is the source of truth; do not push here.`;
}

function reconcileRepoSettings(
  repo: string,
  current: RepoInfo,
  desired: { visibility: "private" | "internal"; description: string },
  ghEnv: Record<string, string>,
  timeoutMs: number,
  dryRun: boolean,
) {
  const args: string[] = [];
  if (current.visibility !== desired.visibility) args.push("-f", `visibility=${desired.visibility}`);
  if (current.has_issues !== false) args.push("-F", "has_issues=false");
  if (current.has_wiki !== false) args.push("-F", "has_wiki=false");
  if ((current.description ?? "") !== desired.description) args.push("-f", `description=${desired.description}`);
  if (!args.length) return;
  if (dryRun) {
    console.log(`dry-run: would reconcile repo settings on ${repo}: ${args.filter((a) => a.includes("=")).join(", ")}`);
    return;
  }
  run(["gh", "api", "-X", "PATCH", `repos/${repo}`, ...args], { env: ghEnv, timeoutMs });
  console.log(`✓ reconciled settings on ${repo}`);
}

function main() {
  const o = parseArgs();
  if (!o.org) {
    throw new CliError(2, "✗ no GitHub org — pass --github-org or set githubOrg in config.json");
  }
  const originFallback = o.source
    ? undefined
    : run(["git", "remote", "get-url", "origin"], { allowFail: true, timeoutMs: o.timeoutMs }).out;
  const src = resolveSource(o.source, o.adoBearer, originFallback);

  if (o.writePipeline && !o.dryRun) {
    const destOrigin = run(["git", "-C", o.writePipeline, "remote", "get-url", "origin"], {
      allowFail: true,
      timeoutMs: o.timeoutMs,
    });
    assertCheckoutMatchesSource(o.writePipeline, src, destOrigin.ok ? destOrigin.out : null);
  }

  const name = o.name ?? basename(src).replace(/\.git$/, "");
  const repo = `${o.org}/${name}`;
  const dst = `https://${o.githubHost}/${repo}.git`;
  const ghEnv = { GH_HOST: o.githubHost };
  const desc = mirrorDescription(src);
  console.log(`source: ${src}\ntarget: ${dst} (${o.visibility})`);

  // Preflight 1 — GitHub: active membership with an SSO-authorized token.
  const orgProbe = run(["gh", "api", `user/memberships/orgs/${o.org}`], { allowFail: true, env: ghEnv, timeoutMs: o.timeoutMs });
  const membership = orgProbe.ok ? (JSON.parse(orgProbe.out) as { state?: string; role?: string }) : null;
  if (!orgProbe.ok || membership?.state !== "active") {
    const errText = membership ? `membership state '${membership.state ?? "unknown"}'` : orgProbe.err;
    const saml = /SAML/i.test(errText);
    throw new CliError(
      3,
      saml
        ? `✗ gh token is not SSO-authorized for '${o.org}'. Re-login through the enterprise IdP:\n    gh auth refresh -h ${o.githubHost}   (or: gh auth login -h ${o.githubHost})\n  then authorize the token for the org, and re-run.`
        : `✗ cannot read org '${o.org}' on ${o.githubHost}: ${errText}`,
    );
  }

  // Preflight 2 — ADO: source readable.
  const adoEnv = adoAuthEnv(o.adoBearer, o.timeoutMs);
  const srcRefs = run(["git", "ls-remote", src], { allowFail: true, env: adoEnv, timeoutMs: o.timeoutMs });
  if (!srcRefs.ok) {
    throw new CliError(
      3,
      `✗ cannot read the Azure Repos source (${srcRefs.err.split("\n").pop()}).\n  Fix git credentials, or retry with --ado-bearer (uses the az login's AAD token).`,
    );
  }
  const preview = refMap(srcRefs.out);
  console.log(`source refs (heads+tags): ${preview.size}`);

  let repoInfo = getRepoInfo(repo, ghEnv, o.timeoutMs);
  if (repoInfo && repoInfo.permissions?.push === false) {
    throw new CliError(3, `✗ GitHub token lacks push permission on ${repo}`);
  }

  if (o.dryRun) {
    if (!repoInfo && membership?.role !== "admin") {
      const orgMeta = run(["gh", "api", `orgs/${o.org}`], { allowFail: true, env: ghEnv, timeoutMs: o.timeoutMs });
      if (orgMeta.ok) {
        const orgData = JSON.parse(orgMeta.out) as {
          members_can_create_private_repositories?: boolean;
          members_can_create_internal_repositories?: boolean;
        };
        const canCreate =
          o.visibility === "private"
            ? orgData.members_can_create_private_repositories
            : orgData.members_can_create_internal_repositories;
        if (canCreate === false) {
          throw new CliError(3, `✗ non-admin member cannot create ${o.visibility} repositories in '${o.org}'`);
        }
      }
    }
    if (repoInfo) reconcileRepoSettings(repo, repoInfo, { visibility: o.visibility, description: desc }, ghEnv, o.timeoutMs, true);
    console.log(`dry-run: would ${repoInfo ? "re-sync existing" : "create"} ${repo} and push ~${preview.size} refs`);
    return;
  }

  const releaseLock = acquireLock(`${o.githubHost}/${repo}`);
  let detectedDefaultBranch = "main";
  const work = mkdtempSync(join(tmpdir(), "ado-gh-mirror-"));
  try {
    if (!repoInfo) {
      const created = run(
        [
          "gh",
          "repo",
          "create",
          repo,
          `--${o.visibility}`,
          "--disable-issues",
          "--disable-wiki",
          "--description",
          desc,
        ],
        { allowFail: true, env: ghEnv, timeoutMs: o.timeoutMs },
      );
      if (created.ok) {
        console.log(`✓ created ${repo}`);
        repoInfo = getRepoInfo(repo, ghEnv, o.timeoutMs);
      } else {
        repoInfo = getRepoInfo(repo, ghEnv, o.timeoutMs);
        if (!repoInfo) {
          throw new CliError(1, `✗ failed to create ${repo}: ${created.err}`);
        }
        console.log(`✓ ${repo} already created concurrently — continuing`);
      }
    }

    if (repoInfo) {
      if (repoInfo.permissions?.push === false) {
        throw new CliError(3, `✗ GitHub token lacks push permission on ${repo}`);
      }
      reconcileRepoSettings(repo, repoInfo, { visibility: o.visibility, description: desc }, ghEnv, o.timeoutMs, false);
    }

    const bare = join(work, "src.git");
    run(["git", "init", "--bare", "--quiet", bare], { timeoutMs: o.timeoutMs });
    run(["git", "remote", "add", "origin", src], { cwd: bare, timeoutMs: o.timeoutMs });
    run(
      ["git", "fetch", "--quiet", "--force", "--prune", "origin", "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
      { cwd: bare, env: adoEnv, timeoutMs: o.timeoutMs },
    );

    const headSym = parseSymrefHead(
      run(["git", "ls-remote", "--symref", "origin", "HEAD"], { cwd: bare, env: adoEnv, timeoutMs: o.timeoutMs }).out,
    );
    if (headSym) {
      run(["git", "symbolic-ref", "HEAD", headSym], { cwd: bare, timeoutMs: o.timeoutMs });
      detectedDefaultBranch = headSym.replace("refs/heads/", "");
    }

    // Build expected refs from the exact bare snapshot we are pushing.
    const want = refMap(
      run(["git", "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"], {
        cwd: bare,
        timeoutMs: o.timeoutMs,
      }).out,
    );

    const ghPushCredArgs = ["-c", "credential.helper=", "-c", `credential.helper=${GH_CRED}`];
    const pushEnv = { GH_HOST: o.githubHost };

    if (want.size > 0) {
      const hasDefaultOnSource = Boolean(headSym && want.has(headSym));
      const needsDefaultUpdate = Boolean(hasDefaultOnSource && repoInfo?.default_branch !== detectedDefaultBranch);
      const dfConflict = hasDefaultBranchPathConflict(repoInfo?.default_branch, want.keys());

      if (needsDefaultUpdate && dfConflict && headSym) {
        // Break D/F conflicts (e.g. old default `main` -> new default `main/next`) via a temporary non-conflicting branch.
        const tmpBranch = `__mirror-tmp-${Date.now()}`;
        const headSha = want.get(headSym)!;
        run(["git", ...ghPushCredArgs, "push", "--force", dst, `${headSha}:refs/heads/${tmpBranch}`], {
          cwd: bare,
          env: pushEnv,
          timeoutMs: o.timeoutMs,
        });
        run(["gh", "api", "-X", "PATCH", `repos/${repo}`, "-f", `default_branch=${tmpBranch}`], {
          env: ghEnv,
          timeoutMs: o.timeoutMs,
        });
        run(
          ["git", ...ghPushCredArgs, "push", "--atomic", "--force", "--prune", dst, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
          { cwd: bare, env: pushEnv, timeoutMs: o.timeoutMs },
        );
        run(["gh", "api", "-X", "PATCH", `repos/${repo}`, "-f", `default_branch=${detectedDefaultBranch}`], {
          env: ghEnv,
          timeoutMs: o.timeoutMs,
        });
        run(["git", ...ghPushCredArgs, "push", dst, `:refs/heads/${tmpBranch}`], {
          cwd: bare,
          env: pushEnv,
          timeoutMs: o.timeoutMs,
        });
      } else if (needsDefaultUpdate) {
        // Push new refs without --prune first so GitHub accepts creating the new default branch before pruning the old one.
        run(["git", ...ghPushCredArgs, "push", "--atomic", "--force", dst, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"], {
          cwd: bare,
          env: pushEnv,
          timeoutMs: o.timeoutMs,
        });
        run(["gh", "api", "-X", "PATCH", `repos/${repo}`, "-f", `default_branch=${detectedDefaultBranch}`], {
          env: ghEnv,
          timeoutMs: o.timeoutMs,
        });
        run(
          ["git", ...ghPushCredArgs, "push", "--atomic", "--force", "--prune", dst, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
          { cwd: bare, env: pushEnv, timeoutMs: o.timeoutMs },
        );
      } else {
        run(
          ["git", ...ghPushCredArgs, "push", "--atomic", "--force", "--prune", dst, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
          { cwd: bare, env: pushEnv, timeoutMs: o.timeoutMs },
        );
      }
    }

    // Verify: every source branch/tag SHA exists on GitHub, and nothing extra survives.
    const got = refMap(
      run(["git", ...ghPushCredArgs, "ls-remote", dst], { env: pushEnv, timeoutMs: o.timeoutMs }).out,
    );
    if (want.size === 0 && got.size > 0) {
      run(
        ["git", ...ghPushCredArgs, "push", "--atomic", "--force", "--prune", dst, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
        { cwd: bare, env: pushEnv, timeoutMs: o.timeoutMs },
      );
    }
    const finalGot =
      want.size === 0 && got.size > 0
        ? refMap(run(["git", ...ghPushCredArgs, "ls-remote", dst], { env: pushEnv, timeoutMs: o.timeoutMs }).out)
        : got;

    const bad = [...want].filter(([r, s]) => finalGot.get(r) !== s).map(([r]) => r);
    const extra = [...finalGot.keys()].filter((r) => !want.has(r));
    if (bad.length || extra.length) {
      throw new CliError(
        4,
        `✗ mirror mismatch — differing: ${bad.join(", ") || "none"}; extra on GitHub: ${extra.join(", ") || "none"}`,
      );
    }

    if (want.size === 0) {
      console.log("✓ verified 0 refs (empty repository) on both sides");
    } else {
      const headRef = headSym ?? "HEAD";
      console.log(`✓ verified ${want.size} refs; ${headRef} = ${want.get(headRef)?.slice(0, 12) ?? "(unset)"} on both sides`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
    releaseLock();
  }

  if (o.writePipeline) writePipeline(o.writePipeline, repo, o.githubHost, detectedDefaultBranch, o.cfg);
  console.log(`https://${o.githubHost}/${repo}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (err: unknown) {
    if (err instanceof CliError) {
      console.error(err.message);
      process.exit(err.code);
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
