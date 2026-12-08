#!/usr/bin/env bun
// Preflight check before a ship: is there anything to deliver, is the working
// tree scope clean, and does the change touch infrastructure? Prints key=value
// lines + human warnings. Advisory only — exits 0 on valid invocation (exits 2 on
// invalid CLI args). Run before committing (for scope audit) and again after
// pushing with the exact PR remote/target before ship-pr.ts.
//
// Usage: bun ship-preflight.ts [remote] [target]
//        bun ship-preflight.ts [--remote|-r remote] [--target target]
//
// The scope check guards the PR #192 class of miss: a changed file in another dir is
// left unstaged and silently omitted from the PR. When scope_clean=false, surface the
// listed files and confirm they're intentionally excluded before committing.

import {
  sh, shRaw, currentBranch, parsePorcelainZ, scopeAuditFromStatus,
  committedDiffPaths, detectInfraFiles, validateTarget, expandUntrackedPaths,
} from "./ship-lib.ts";

const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help")) {
  console.log("bun ship-preflight.ts [remote] [target] [--remote R] [--target T] — anything-to-deliver + scope audit + infra review trigger");
  process.exit(0);
}

let remoteFlag: string | undefined;
let targetFlag: string | undefined;
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-r" || a === "--remote") {
    const v = argv[++i];
    if (v === undefined) { console.error(`${a} requires a value`); process.exit(2); }
    remoteFlag = v;
  } else if (a.startsWith("--remote=")) {
    remoteFlag = a.slice("--remote=".length);
  } else if (a.startsWith("-r=")) {
    remoteFlag = a.slice("-r=".length);
  } else if (a === "--target") {
    const v = argv[++i];
    if (v === undefined) { console.error("--target requires a value"); process.exit(2); }
    targetFlag = v;
  } else if (a.startsWith("--target=")) {
    targetFlag = a.slice("--target=".length);
  } else if (a.startsWith("-")) {
    console.error(`unknown arg: ${a}`);
    process.exit(2);
  } else {
    pos.push(a);
  }
}
if (pos.length > 2) {
  console.error(`unexpected positional argument: ${pos[2]}`);
  process.exit(2);
}

const remote = remoteFlag ?? pos[0] ?? "origin";
const target = targetFlag ?? pos[1] ?? "main";
const targetErr = validateTarget(remote, target);
if (targetErr) {
  console.error(`ship: ${targetErr}`);
  process.exit(2);
}

console.log(`branch=${currentBranch()}`);

// Anything to deliver? Commits ahead of the upstream (empty if no upstream yet — a
// not-yet-pushed branch still has unpushed local commits, surfaced separately below).
const ahead = sh("git", ["log", "--oneline", "@{u}.."], { allowFail: true });
const aheadCount = ahead ? ahead.split("\n").length : 0;
console.log(`commits_ahead_of_upstream=${aheadCount}`);

const statusRes = shRaw("git", ["status", "--porcelain", "-z", "--untracked-files=normal"]);
const parsed = statusRes.ok
  ? parsePorcelainZ(statusRes.stdout)
  : { status: { staged: [], unstaged: [], untracked: [] }, renamedFrom: [] };
const audit = scopeAuditFromStatus(parsed.status);
const scopeClean = statusRes.ok && audit.ok;
console.log(`staged=${audit.staged.length}`);
console.log(`unstaged=${audit.unstaged.length}`);
console.log(`untracked=${audit.untracked.length}`);
console.log(`scope_clean=${scopeClean}`);

// Infra review trigger. Everything this PR could carry: commits the target lacks plus every
// working-tree change (including rename source paths). If the diff or status fails, fail
// closed (review_required=true) instead of pretending no infra files changed.
const diffRes = committedDiffPaths(remote, target, "HEAD");
const repoRoot = sh("git", ["rev-parse", "--show-toplevel"], { allowFail: true }) || process.cwd();
const expandedUntracked = expandUntrackedPaths(audit.untracked);
const changed = [
  ...diffRes.paths,
  ...audit.staged, ...audit.unstaged, ...expandedUntracked, ...parsed.renamedFrom,
];
const infra = detectInfraFiles(changed, {
  repoRoot,
  checkWorktree: true,
  gitRefs: diffRes.ok ? ["HEAD", `${remote}/${target}`] : ["HEAD"],
  untracked: new Set(expandedUntracked),
});
const diffFailed = !diffRes.ok || !statusRes.ok;
const reviewRequired = diffFailed || infra.length > 0;
console.log(`review_required=${reviewRequired}`);
if (diffFailed) console.log("review_diff_failed=true");
if (infra.length) console.log(`review_files=${JSON.stringify(infra)}`);

if (audit.unstaged.length) console.error(`>> WARNING: ${audit.unstaged.length} file(s) changed but not staged: ${audit.unstaged.join(", ")}`);
if (audit.untracked.length) console.error(`>> WARNING: ${audit.untracked.length} untracked file(s): ${audit.untracked.join(", ")}`);
if (!scopeClean) console.error(">> Confirm these don't belong in this PR before committing (the PR #192 guard).");
if (!statusRes.ok) console.error(`>> WARNING: git status failed (${statusRes.stderr || "unknown error"}); failing closed with review_required=true.`);
if (!diffRes.ok) console.error(`>> WARNING: could not diff '${remote}/${target}...HEAD' (${diffRes.error}); failing closed with review_required=true.`);
if (infra.length) {
  console.error(`>> ${infra.length} infra file(s) in this change: run the adversarial review (references/infra-review.md) before ship-pr.`);
}
