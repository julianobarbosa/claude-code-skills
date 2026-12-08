// Shared helpers for the `ship` skill (TypeScript, run via bun).
// Import these; do not execute this file directly.
//
// Git/branch/remote work stays as subprocess calls — it is inherently a git
// operation, not an API one. The Azure DevOps and GitHub REST surfaces use their
// official SDKs (azure-devops-node-api, @octokit/rest). All subprocess calls go
// through execFile with an argument array — never a shell string — so nothing is
// interpolated into a shell.

import { execFileSync } from "node:child_process";
import { openSync, readSync, closeSync, existsSync } from "node:fs";
import { join } from "node:path";
import * as azdev from "azure-devops-node-api";

export type Platform = "azure" | "github" | "unknown";

export interface AdoParts {
  orgUrl: string;
  project: string;
  repo: string;
}

/** Run a command with an argument array (no shell). Returns trimmed stdout.
 *  With { allowFail: true }, a non-zero exit yields "" instead of throwing. */
export function sh(cmd: string, args: string[], opts: { allowFail?: boolean } = {}): string {
  try {
    return execFileSync(cmd, args, { encoding: "utf8" }).trim();
  } catch (err) {
    if (opts.allowFail) return "";
    throw err;
  }
}

export interface ShResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Run a command without trimming stdout (required for NUL-delimited or leading-space
 *  git output) and capture stderr so callers can fail closed and report why. */
export function shRaw(cmd: string, args: string[]): ShResult {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr: "" };
  } catch (err: any) {
    const stdout = typeof err?.stdout === "string" ? err.stdout : "";
    const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : String(err?.message ?? err);
    return { ok: false, stdout, stderr };
  }
}

/** Reject input git would read as an option (`-`) or refspec (`+` / `:`). */
export function validateTarget(remote: string, branch?: string): string | null {
  if (!remote || remote.startsWith("-")) {
    return `invalid remote '${remote}': must not be empty or start with '-'`;
  }
  if (branch !== undefined && (!branch || branch.startsWith("-") || branch.startsWith("+") || branch.includes(":"))) {
    return `invalid branch '${branch}': must not be empty, start with '-' or '+', or contain ':'`;
  }
  return null;
}

/** How many commits `source` carries that `target` does not, compared on the remote-tracking
 *  refs the push just updated (`<remote>/<branch>`), falling back to the local source branch.
 *  Returns null when neither comparison can run (an unknown ref): the caller decides, never 0.
 *  `run` is injectable for tests; it must behave like sh(..., { allowFail: true }). */
export function commitsAhead(
  remote: string,
  target: string,
  source: string,
  run: (cmd: string, args: string[]) => string = (c, a) => sh(c, a, { allowFail: true }),
): number | null {
  for (const head of [`${remote}/${source}`, source]) {
    const out = run("git", ["rev-list", "--count", `${remote}/${target}..${head}`]);
    if (/^\d+$/.test(out)) return Number(out);
  }
  return null;
}

/** How many of `source`'s commits have NO patch-equivalent on `target` (`git cherry`: a
 *  `+` line is missing upstream, a `-` line already landed there under another hash).
 *  0 with commitsAhead > 0 means the same change already reached the target, e.g. a
 *  parallel session shipped it first and it merged as a rebase or a one-commit squash.
 *  A squash of several commits has no per-commit equivalent, so it still counts as missing.
 *  Returns null when the comparison cannot run. `run` is injectable for tests. */
export function patchesMissing(
  remote: string,
  target: string,
  source: string,
  run: (cmd: string, args: string[]) => string = (c, a) => sh(c, a, { allowFail: true }),
): number | null {
  for (const head of [`${remote}/${source}`, source]) {
    if (!run("git", ["rev-parse", "--verify", "--quiet", head])) continue;
    const out = run("git", ["cherry", `${remote}/${target}`, head]);
    return out ? out.split("\n").filter((l) => l.startsWith("+")).length : 0;
  }
  return null;
}

/** Refresh `<remote>/<target>` so every comparison against it reads the remote as it is
 *  now, not as of the last fetch (a parallel session may have merged since). On Azure
 *  the fetch uses the az Bearer first, like ship-push. Returns false when it failed:
 *  the caller warns and carries on with the stale ref, never silently. */
export function fetchTarget(remote: string, target: string): boolean {
  const run = (pre: string[]) => {
    try {
      execFileSync("git", [...pre, "fetch", "--quiet", remote, target], { stdio: ["ignore", "ignore", "pipe"] });
      return true;
    } catch {
      return false;
    }
  };
  if (detectKind(remoteUrl(remote)) === "azure") {
    const token = tryAdoToken();
    if (token && run(adoBearerGitArgs(token))) return true;
  }
  return run([]);
}

/** Current checked-out branch name. */
export function currentBranch(): string {
  return sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
}

/** Fetch URL of a remote (default: origin). Empty string if the remote is unset. */
export function remoteUrl(remote = "origin"): string {
  return sh("git", ["remote", "get-url", remote], { allowFail: true });
}

/** Classify a remote URL. Override with SHIP_PLATFORM=azure|github when detection
 *  is wrong (e.g. a custom SSH host alias that hides the real host). */
export function detectKind(url: string = remoteUrl()): Platform {
  const override = process.env.SHIP_PLATFORM;
  if (override === "azure" || override === "github") return override;
  if (/dev\.azure\.com|visualstudio\.com/.test(url)) return "azure";
  if (/github/.test(url)) return "github";
  return "unknown";
}

/** decodeURIComponent that falls back to the raw segment when it is not valid
 *  percent-encoding (a project/repo name with a literal % must not throw). */
function decodeSegment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Parse an Azure DevOps remote URL into org URL / project / repo.
 *  Handles HTTPS (dev.azure.com), SSH (ssh.dev.azure.com:v3/...), and legacy
 *  *.visualstudio.com. Returns null if the URL is not an Azure DevOps URL.
 *  project/repo are decoded display names — re-encode them when building URLs. */
export function adoParts(url: string = remoteUrl()): AdoParts | null {
  // Short form `https://dev.azure.com/<org>/_git/<repo>`: the project has the repo's name.
  // Without this branch the generic pattern reads the project as "_git" (2026-11-10, infra-redes).
  let m = url.match(/dev\.azure\.com\/([^/]+)\/_git\/([^/]+)$/);
  if (m) {
    const repo = decodeSegment(m[2].replace(/\.git$/, ""));
    return { orgUrl: `https://dev.azure.com/${m[1]}`, project: repo, repo };
  }
  m = url.match(/dev\.azure\.com[^:/\s]*[:/]+(?:v3\/)?([^/]+)\/([^/]+)\/(?:_git\/)?([^/]+)$/);
  if (m) return { orgUrl: `https://dev.azure.com/${m[1]}`, project: decodeSegment(m[2]), repo: decodeSegment(m[3].replace(/\.git$/, "")) };
  m = url.match(/([^/@.]+)\.visualstudio\.com\/([^/]+)\/(?:_git\/)?([^/]+)$/);
  if (m) return { orgUrl: `https://dev.azure.com/${m[1]}`, project: decodeSegment(m[2]), repo: decodeSegment(m[3].replace(/\.git$/, "")) };
  return null;
}

/** Mint a short-lived Azure DevOps OAuth access token via the logged-in az CLI.
 *  499b84ac-1321-427f-aa17-267ca6975798 is the constant Azure DevOps API resource
 *  id (not a secret — the same for every org). Used as a git Bearer header and as
 *  the bearer for the azure-devops-node-api WebApi connection. */
export function adoToken(): string {
  return sh("az", [
    "account", "get-access-token",
    "--resource", "499b84ac-1321-427f-aa17-267ca6975798",
    "--query", "accessToken", "-o", "tsv",
  ]);
}

/** adoToken that never throws: "" when `az` is missing or not logged in. */
export function tryAdoToken(): string {
  try {
    return adoToken();
  } catch {
    return "";
  }
}

/** `git -c` args that authenticate one git call with an az bearer. credential.helper
 *  is emptied because a stored HTTPS credential still answers git's 401 challenge
 *  even with the header set, so a stale one (e.g. from before an Entra account
 *  rename, 2026-10-26) fails the call exactly like a normal push. */
export function adoBearerGitArgs(token: string): string[] {
  return ["-c", "credential.helper=", "-c", `http.extraHeader=Authorization: Bearer ${token}`];
}

/** True if an SDK error is a 401/403 — the signal to move to the next credential. */
export function isAuthError(e: any): boolean {
  const code = e?.statusCode ?? e?.status;
  if (code === 401 || code === 403) return true;
  return /\((?:401|403)\)/.test(String(e?.message ?? e));
}

export type AdoCred = { kind: "bearer"; token: string } | { kind: "pat"; pat: string };

/** Azure DevOps credentials in the order to try them. The az OAuth bearer comes
 *  first: it is minted from whoever `az login` is right now, so it cannot go stale
 *  the way a stored PAT can (and a stray PAT used to silently win). A configured
 *  PAT (AZURE_DEVOPS_EXT_PAT / AZURE_DEVOPS_PAT) is the fallback, for when az is not
 *  logged in or its identity is not an org member (that resolves to TF400813). */
export function adoCredentials(): AdoCred[] {
  const creds: AdoCred[] = [];
  const token = tryAdoToken();
  if (token) creds.push({ kind: "bearer", token });
  const pat = process.env.AZURE_DEVOPS_EXT_PAT || process.env.AZURE_DEVOPS_PAT;
  if (pat) creds.push({ kind: "pat", pat });
  return creds;
}

/** WebApi connection for one credential. */
export function adoConnection(orgUrl: string, cred: AdoCred): azdev.WebApi {
  const handler = cred.kind === "bearer"
    ? azdev.getBearerHandler(cred.token)
    : azdev.getPersonalAccessTokenHandler(cred.pat);
  return new azdev.WebApi(orgUrl, handler);
}

/** Raw HTTP Authorization header for one credential (PAT = Basic with empty user). */
export function adoAuthHeader(cred: AdoCred): string {
  return cred.kind === "bearer"
    ? `Bearer ${cred.token}`
    : `Basic ${Buffer.from(":" + cred.pat).toString("base64")}`;
}

/** Resolve a GitHub token for a repo, preferring the account that OWNS it.
 *
 *  `gh auth token` answers as whatever account `gh auth status` marks active and
 *  ignores who owns the repo. With a work account active, every API call against
 *  a PRIVATE repo owned by another logged-in account comes back 404 — GitHub hides
 *  the repo rather than admitting a permission problem — so `ship-pr` failed with
 *  a bare `Not Found` on personal repos. Same defect the git credential helper
 *  `credential-github-personal.sh` exists to work around; this is the API-side twin.
 *
 *  Order: explicit env (an operator override always wins) -> a token for `owner`
 *  -> the active account. The last step matters for org repos, where the owner is
 *  not a logged-in account at all and `gh auth token -u <org>` legitimately finds
 *  nothing. Found 2026-08-08 opening PR #59 on julianobarbosa/.dotfiles. */
export function githubToken(owner?: string): string {
  const env = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (env) return env;
  if (owner) {
    const owned = sh("gh", ["auth", "token", "-u", owner], { allowFail: true });
    if (owned) return owned;
  }
  return sh("gh", ["auth", "token"], { allowFail: true });
}

/** Split a CSV/repeated-flag tag list into clean, de-duplicated names.
 *  Drops empty/whitespace entries so they never reach the label API. */
export function parseTags(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    for (const part of v.split(",")) {
      const name = part.trim();
      if (name && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

/** Derive sensible default PR tags from a Conventional-Commit-style title so that
 *  every PR is tagged for triage even when the caller passes no --tag. A title like
 *  `docs(finops): OpenCost vs Infracost` yields ["docs", "finops"]; `fix: …` yields
 *  ["fix"]. When the title has no conventional prefix we fall back to a single
 *  `needs-review` tag — the point is that a PR is never surfaced tag-less. */
export function defaultTagsFromTitle(title: string): string[] {
  const m = title.match(/^\s*([a-z]+)(?:\(([^)]+)\))?!?:/i);
  if (!m) return ["needs-review"];
  const type = m[1].toLowerCase();
  const scope = m[2]?.trim().toLowerCase();
  return parseTags([scope ? `${type},${scope}` : type]);
}

export interface PorcelainStatus {
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

export interface PorcelainZResult {
  status: PorcelainStatus;
  /** Original paths of working-tree renames (`R  new\0old\0`), so removals of
   *  renamed infrastructure files are still detected even when the new name is non-infra. */
  renamedFrom: string[];
}

/** Parse `git status --porcelain` (v1) output into staged / unstaged / untracked
 *  paths. Each line is `XY <path>`: X is the index (staged) column, Y the worktree
 *  (unstaged) column. `??` means untracked, `!!` ignored (skipped). A rename line is
 *  `R  old -> new` (and `C ` for copy) — we record the new path. A file modified in
 *  both index and worktree shows in both staged and unstaged. */
export function parsePorcelainStatus(porcelain: string): PorcelainStatus {
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  for (const raw of porcelain.split("\n")) {
    if (!raw.trim()) continue;
    const x = raw[0], y = raw[1];
    let path = raw.slice(3);
    if (x === "?" && y === "?") { untracked.push(path); continue; }
    if (x === "!" && y === "!") continue; // ignored
    // Rename/copy: "old -> new" — the new path is what changed.
    const arrow = path.indexOf(" -> ");
    if (arrow !== -1) path = path.slice(arrow + 4);
    if (x !== " " && x !== "?") staged.push(path);
    if (y !== " " && y !== "?") unstaged.push(path);
  }
  return { staged, unstaged, untracked };
}

/** Parse `git status --porcelain -z` (NUL-delimited, untrimmed) output.
 *  Preserves leading spaces on the first line, avoids C-quoting of special chars
 *  (including commas), and captures `orig_path` for renames (`R*` emits `XY new\0old\0`). */
export function parsePorcelainZ(porcelainZ: string): PorcelainZResult {
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  const renamedFrom: string[] = [];
  const tokens = porcelainZ.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const rec = tokens[i++];
    if (!rec) continue;
    const x = rec[0], y = rec[1];
    const path = rec.slice(3);
    if (x === "?" && y === "?") {
      if (path) untracked.push(path);
      continue;
    }
    if (x === "!" && y === "!") continue;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const orig = tokens[i++] ?? "";
      if ((x === "R" || y === "R") && orig) renamedFrom.push(orig);
    }
    if (x !== " " && x !== "?") staged.push(path);
    if (y !== " " && y !== "?") unstaged.push(path);
  }
  return { status: { staged, unstaged, untracked }, renamedFrom };
}

/** Parse `git diff --name-status -z` output, preserving BOTH old and new paths
 *  for renames (`R<score>\0old\0new\0`) so removing or renaming away an infra file
 *  still triggers review. */
export function parseDiffNameStatusZ(diffZ: string): string[] {
  const paths: string[] = [];
  const tokens = diffZ.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) continue;
    if (status.startsWith("R")) {
      const oldPath = tokens[i++] ?? "";
      const newPath = tokens[i++] ?? "";
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
    } else if (status.startsWith("C")) {
      i++; // copy source was not removed
      const newPath = tokens[i++] ?? "";
      if (newPath) paths.push(newPath);
    } else {
      const p = tokens[i++] ?? "";
      if (p) paths.push(p);
    }
  }
  return paths;
}

export interface ScopeAudit extends PorcelainStatus {
  ok: boolean;
  warning?: string;
}

/** Build a ScopeAudit from an already-parsed PorcelainStatus. */
export function scopeAuditFromStatus(s: PorcelainStatus): ScopeAudit {
  const ok = s.unstaged.length === 0 && s.untracked.length === 0;
  let warning: string | undefined;
  if (!ok) {
    const parts: string[] = [];
    if (s.unstaged.length) parts.push(`${s.unstaged.length} changed but not staged (${s.unstaged.join(", ")})`);
    if (s.untracked.length) parts.push(`${s.untracked.length} untracked (${s.untracked.join(", ")})`);
    warning = `scope check: ${parts.join("; ")} — confirm these don't belong in this PR before committing`;
  }
  return { ...s, ok, warning };
}

/** Audit the working tree for scope creep before a ship commit. `ok` is false when
 *  anything is unstaged or untracked — the signal that a changed file might belong in
 *  this PR but is about to be left out (the PR #192 miss this guards against). The
 *  warning is a single human-readable line naming the at-risk files. */
export function scopeAudit(porcelain: string): ScopeAudit {
  return scopeAuditFromStatus(parsePorcelainStatus(porcelain));
}

/** Paths whose change can expose or break running infrastructure: IaC, Kubernetes and
 *  Helm manifests, GitOps (ArgoCD/Flux) objects. A match means the diff gets an adversarial
 *  review before the PR opens (references/infra-review.md). It over-matches on purpose
 *  (a values file in a docs example still triggers), because a missed infra diff costs
 *  more than one review. */
const INFRA_PATTERNS: RegExp[] = [
  /\.(?:tf|tfvars|tofu|hcl|bicep|bicepparam)$/i,
  /\.(?:tf|tfvars|tofu)\.json$/i,
  /(?:^|\/)(?:[^/]*[-_])?(?:k8s|kubernetes|manifests|charts?|helm|argocd|argo-cd|gitops|kustomize|flux|fluxcd|crossplane)(?:[-_][^/]*)?\//i,
  /(?:^|\/)(?:values|helmfile)[^/]*\.ya?ml$/i,
  /(?:^|\/)(?:kustomization|Chart)\.ya?ml$/i,
  /(?:^|\/)Chart\.lock$/i,
  /(?:^|\/)templates\/.*\.tpl$/i,
  /(?:^|\/)overlays\/[^/]+\/.*\.ya?ml$/i,
  /(?:^|\/)[^/]*(?:application|appproject|applicationset|secretproviderclass|externalsecret|clustersecretstore|secretstore|sealedsecret|helmrelease|gitrepository|helmrepository|ocirepository|ciliumnetworkpolicy|networkpolicy|clusterrolebinding|clusterrole|rolebinding|serviceaccount|statefulset|daemonset|deployment|replicaset|ingress|httproute|virtualservice|destinationrule|authorizationpolicy|peerauthentication|poddisruptionbudget|horizontalpodautoscaler|persistentvolumeclaim|persistentvolume|storageclass|configmap|cronjob|clusterissuer)[^/]*\.ya?ml$/i,
  /(?:^|\/)(?:[^/]*[-_.])?(?:service|namespace|rbac|gateway|issuer|certificate|secret|job|role)(?:[-_.][^/]*)?\.ya?ml$/i,
];

export function isInfraPath(path: string): boolean {
  return INFRA_PATTERNS.some((re) => re.test(path));
}

export function infraFiles(paths: string[]): string[] {
  return [...new Set(paths.filter((p) => p && isInfraPath(p)))];
}

const K8S_API_VERSION_RE = /^(?:---\s*)?(?:\s{0,4}(?:-\s+)?)apiVersion\s*:\s*\S+/m;
const K8S_KIND_RE = /^(?:---\s*)?(?:\s{0,4}(?:-\s+)?)kind\s*:\s*\S+/m;

/** True when YAML text looks like a Kubernetes or GitOps (ArgoCD/Flux/Crossplane)
 *  manifest, catching ordinary paths and filenames outside `INFRA_PATTERNS`. */
export function isK8sManifestContent(text: string): boolean {
  const nonComment = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  return K8S_API_VERSION_RE.test(nonComment) && K8S_KIND_RE.test(nonComment);
}

function readFilePrefix(filePath: string, maxBytes = 65536): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const n = readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export interface DetectInfraOpts {
  repoRoot?: string;
  checkWorktree?: boolean;
  /** Git refs to inspect via `git show <ref>:<path>` for YAML manifests (e.g. deleted,
   *  renamed-away, or committed files). */
  gitRefs?: string[];
  /** Paths known to be untracked (skip `git show` lookups for them). */
  untracked?: Set<string>;
}

/** Detect infrastructure files from paths plus YAML manifest content inspection for
 *  `.yaml`/`.yml` files whose paths use ordinary directory or file names. */
export function detectInfraFiles(paths: string[], opts: DetectInfraOpts = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    if (isInfraPath(p)) {
      out.push(p);
      continue;
    }
    if (!/\.ya?ml$/i.test(p)) continue;
    let matched = false;
    if (opts.checkWorktree && opts.repoRoot) {
      const disk = readFilePrefix(join(opts.repoRoot, p));
      if (disk !== null && isK8sManifestContent(disk)) {
        matched = true;
      }
    }
    if (!matched && opts.gitRefs?.length && !opts.untracked?.has(p)) {
      for (const ref of opts.gitRefs) {
        const res = shRaw("git", ["show", `${ref}:${p}`]);
        if (res.ok && isK8sManifestContent(res.stdout.slice(0, 65536))) {
          matched = true;
          break;
        }
      }
    }
    if (matched) out.push(p);
  }
  return out;
}

export interface CommittedDiffResult {
  ok: boolean;
  paths: string[];
  error?: string;
}

/** Collect untracked file paths when `git status --porcelain -z` collapsed an
 *  untracked directory to `<dir>/`. Keeps `untracked=` scope counts unchanged while
 *  ensuring infra files inside new directories are inspected. */
export function expandUntrackedPaths(untracked: string[]): string[] {
  if (!untracked.some((p) => p.endsWith("/"))) return untracked;
  const res = shRaw("git", ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!res.ok) return untracked;
  return res.stdout.split("\0").filter(Boolean);
}

/** Collect changed paths between `<remote>/<target>` and `headRef` using
 *  `git diff --name-status -z`, preserving both old and new paths on renames.
 *  If `<remote>/<target>` is absent locally on a configured remote, fetches it once
 *  first. Failures return `{ ok: false }` so callers fail closed rather than assuming
 *  an empty diff. */
export function committedDiffPaths(remote: string, target: string, headRef = "HEAD"): CommittedDiffResult {
  const targetRef = `${remote}/${target}`;
  const fullTargetRef = `refs/remotes/${remote}/${target}`;
  if (!sh("git", ["rev-parse", "--verify", "--quiet", fullTargetRef], { allowFail: true }) && remoteUrl(remote)) {
    fetchTarget(remote, target);
  }
  const res = shRaw("git", ["diff", "--name-status", "-z", `${targetRef}...${headRef}`]);
  if (!res.ok) {
    return { ok: false, paths: [], error: res.stderr || `git diff ${targetRef}...${headRef} failed` };
  }
  return { ok: true, paths: parseDiffNameStatusZ(res.stdout) };
}

/** Best-effort extraction of a work-item id from a branch name or commit subject.
 *  Recognizes `AB#1234`, `AB1234`, and a number delimited by / _ - (e.g.
 *  feature/1234-foo). Returns the id or "". Heuristic — confirm it exists before
 *  trusting it (see adoWorkItemExists in ship-pr.ts). */
export function parseWorkItem(s: string = currentBranch()): string {
  let m = s.match(/[Aa][Bb]#?(\d{1,7})/);
  if (m) return m[1];
  m = s.match(/(?:^|[/_-])(\d{2,7})(?:[/_-]|$)/);
  if (m) return m[1];
  return "";
}

/** owner/repo from a GitHub remote. Accepts github.com and SSH host aliases whose host
 *  name contains "github" (git@github-julianomb:owner/repo.git, ssh://git@github.com-work/...),
 *  which a literal github.com match rejected. Null for anything else. */
export function githubOwnerRepo(url: string): { owner: string; repo: string } | null {
  const m = url.trim().match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^:/]*github[^:/]*)[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? { owner: m[2], repo: m[3] } : null;
}

/**
 * Work-item ids for `--related`: comma-separated and/or repeatable, deduped, in order.
 * Throws on anything that is not a positive integer, so a typo never becomes a link.
 */
export function parseRelatedIds(values: string[]): number[] {
  const out: number[] = [];
  for (const raw of values.flatMap((v) => v.split(","))) {
    const t = raw.trim().replace(/^(AB)?#/i, "");
    if (!t) continue;
    if (!/^[1-9]\d*$/.test(t)) throw new Error(`--related: '${raw.trim()}' is not a work-item id`);
    const n = Number(t);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * True when `text` mentions work item `id` the way Azure Repos turns into a link on a PR
 * description or a commit message: `#id` or `AB#id`, not as part of a longer number or word.
 */
export function mentionsWorkItem(text: string, id: number): boolean {
  return new RegExp(`(^|[^\\w#])(AB)?#${id}(?!\\d)`, "i").test(text);
}
