#!/usr/bin/env bun
// Open a pull request on the detected platform (Azure Repos via azure-devops-node-api,
// GitHub via @octokit/rest), link work item(s), and optionally transition Board state.
//
// Usage:
//   bun ship-pr.ts --title T [--body B | --body-file F] [--target main] [--source BR]
//                  [--work-item ID] [--task "title" ...] [--tasks-file F]
//                  [--assignee UPN] [--work-item-type TYPE] [--no-create-work-item]
//                  [--transition STATE] [--tag "t1,t2" ...] [--no-tag]
//                  [--reviewer UPN ...] [--required-reviewer UPN ...] [--no-reviewer]
//                  [--no-complete-transition] [--related ID ...] [--infra-reviewed] [--draft] [-r remote]
//
// Prerequisites in one shot: on Azure, the work item, tags/labels, and reviewers
// are packed into the single createPullRequest call — no create-then-patch round
// trips. On GitHub, labels and reviewers are attached in follow-up calls because
// the create API doesn't accept them.
//
// Work-item association (Azure Repos + Boards):
//   On Azure, the PR is always linked to at least one Board work item. The id is
//   taken from --work-item (or inferred from the branch) and VERIFIED to exist. If
//   no real work item is found, one is CREATED per task (each assigned to the
//   configured user) and linked to the PR — so a PR is never opened without
//   traceability.
//
// --work-item   Existing Board id to link. Verified via the SDK; if it doesn't
//               resolve, the create path runs instead.
// --task        Title for a work item to create (repeatable — one item per task).
//               With none given and no work item found, one item is created from
//               the PR --title.
// --tasks-file  File with one task title per line (combined with --task flags).
// --assignee    UPN/email the created work items are assigned to. Default:
//               $SHIP_ADO_ASSIGNEE, else you@example.com.
// --work-item-type  Type for created items (default: Task; e.g. "User Story", Bug).
// --no-create-work-item  Disable auto-creation; link only a pre-existing --work-item.
// --transition  Azure only: sets each linked/created item's state AFTER the PR is
//               created (e.g. Resolved). Skipped on GitHub.
// --tag         PR tag(s)/label(s). Comma-separated and/or repeatable. e.g.
//               --tag hotfix,WIP. On Azure these ride along in the create call.
//               When omitted, tags are derived from the Conventional-Commit title
//               (docs(finops): … -> docs, finops), else from the branch prefix, else
//               needs-review — so no PR is tag-less. Or manage tags later with ship-tag.ts.
// --no-tag      Skip the automatic tagging (open the PR with no tags).
// --reviewer    Reviewer(s) to add when the PR opens — OPTIONAL (non-blocking).
//               UPN/email on Azure (resolved to an identity via the identities
//               API; unresolved names are warned + skipped, never fatal), or a
//               username on GitHub. Comma-separated and/or repeatable.
// --required-reviewer  Same, but marked REQUIRED on Azure (blocks completion).
//               GitHub has no per-PR "required" reviewer (that's branch policy),
//               so these are just requested like any other reviewer there.
//               With neither given, $SHIP_ADO_DEFAULT_REVIEWER (if set) is added as
//               an optional reviewer.
// --no-reviewer Skip the $SHIP_ADO_DEFAULT_REVIEWER fallback.
// --no-complete-transition  Azure only: set the Complete dialog's "Complete linked
//               work items after merging" box to an explicit false (unset would let the
//               completer's last choice tick it). By default ship sets
//               completionOptions.transitionWorkItems=true right after create (a PATCH:
//               the create call drops completionOptions), so whoever
//               clicks Complete transitions the linked item instead of leaving it open.
//               Ignored on GitHub, where "Closes #<id>" in the body does the same job.
//               This only pre-fills the dialog: completing a PR rewrites its whole
//               completionOptions, so the box ticked at Complete decides. An item that must
//               stay open belongs in --related, not linked to the PR.
// --related     Azure only. Work item(s) this PR relates to but does NOT finish (a
//               long-lived backlog item). Comma-separated and/or repeatable. Each is
//               verified, never linked to the PR, and linked "Related" to the PR's own work
//               item (the --work-item, or the Task ship creates), so completing the PR closes
//               only that own item. Branch-name inference is skipped when given, and ship
//               warns if the body or a commit mentions #<id> / AB#<id>, which Azure Repos
//               turns into a PR link of its own.

import { readFileSync } from "node:fs";
import { Octokit } from "@octokit/rest";
import { PullRequestStatus } from "azure-devops-node-api/interfaces/GitInterfaces";
import {
  currentBranch, remoteUrl, detectKind, adoParts, adoCredentials, adoConnection, adoAuthHeader,
  isAuthError, parseWorkItem, parseTags, githubToken, defaultTagsFromTitle, githubOwnerRepo,
  parseRelatedIds, mentionsWorkItem, sh, shRaw, commitsAhead, patchesMissing, fetchTarget,
  parseDiffNameStatusZ, detectInfraFiles, validateTarget,
} from "./ship-lib.ts";

function fail(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

// Resolve a reviewer UPN/email to an Azure DevOps identity GUID (what the PR
// reviewers payload needs). A value that already looks like a GUID passes through.
// Best-effort: any failure returns null so the caller can skip + warn, never abort
// the PR. Uses the vssps identities endpoint (Accounts/Identity area), which the SDK
// doesn't expose a typed client for in this version.
// `headers` are tried in order, moving on after a 401/403, mirroring authFallback:
// a bad credential used to make every reviewer resolve to null, so PRs opened with
// no reviewers at all (PR 1438, 2026-10-14).
async function resolveAzureIdentity(orgUrl: string, headers: string[], upn: string): Promise<{ id: string | null; why?: string }> {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(upn)) return { id: upn };
  const org = orgUrl.replace(/^https:\/\/dev\.azure\.com\//, "").replace(/\/$/, "");
  const api = `https://vssps.dev.azure.com/${org}/_apis/identities?searchFilter=General&filterValue=${encodeURIComponent(upn)}&api-version=7.1`;
  const lookup = (auth: string) => fetch(api, { headers: { Authorization: auth, Accept: "application/json" } });
  try {
    let res = await lookup(headers[0]);
    for (const next of headers.slice(1)) {
      if (res.status !== 401 && res.status !== 403) break;
      console.error(`>> identity lookup got HTTP ${res.status}; retrying with the next credential`);
      res = await lookup(next);
    }
    if (!res.ok) return { id: null, why: `HTTP ${res.status}` };
    const data: any = await res.json();
    const id = data?.value?.[0]?.id ?? null;
    return id ? { id } : { id: null, why: "no matching identity" };
  } catch (e: any) {
    return { id: null, why: String(e?.message ?? e) };
  }
}

// ---- args ----
let title = "", body = "", bodyFile = "", target = "main", sourceBranch = "";
let workItem = "", transition = "", remote = "origin", wiType = "Task";
let assignee = process.env.SHIP_ADO_ASSIGNEE || "you@example.com";
let draft = false, createWi = true, noTag = false, noReviewer = false;
let noCompleteTransition = false, infraReviewed = false;
const relatedFlags: string[] = [];
const tasks: string[] = [];
const tagFlags: string[] = [];
const reviewerFlags: string[] = [];
const requiredReviewerFlags: string[] = [];

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  switch (a) {
    case "--title": title = argv[++i]; break;
    case "--body": body = argv[++i]; break;
    case "--body-file": bodyFile = argv[++i]; break;
    case "--target": target = argv[++i]; break;
    case "--source": sourceBranch = argv[++i]; break;
    case "--work-item": workItem = argv[++i]; break;
    case "--task": tasks.push(argv[++i]); break;
    case "--tasks-file":
      for (const line of readFileSync(argv[++i], "utf8").split("\n")) {
        const t = line.trim();
        if (t) tasks.push(t);
      }
      break;
    case "--assignee": assignee = argv[++i]; break;
    case "--work-item-type": wiType = argv[++i]; break;
    case "--no-create-work-item": createWi = false; break;
    case "--transition": transition = argv[++i]; break;
    case "--tag": { const v = argv[++i]; if (v === undefined) fail("--tag requires a value", 2); tagFlags.push(v); break; }
    case "--no-tag": noTag = true; break;
    case "--reviewer": { const v = argv[++i]; if (v === undefined) fail("--reviewer requires a value", 2); reviewerFlags.push(v); break; }
    case "--required-reviewer": { const v = argv[++i]; if (v === undefined) fail("--required-reviewer requires a value", 2); requiredReviewerFlags.push(v); break; }
    case "--no-reviewer": noReviewer = true; break;
    case "--no-complete-transition": noCompleteTransition = true; break;
    case "--related": { const v = argv[++i]; if (v === undefined) fail("--related requires a value", 2); relatedFlags.push(v); break; }
    case "--infra-reviewed": infraReviewed = true; break;
    case "--draft": draft = true; break;
    case "-r": case "--remote": remote = argv[++i]; break;
    case "-h": case "--help":
      console.log(readFileSync(new URL(import.meta.url), "utf8")
        .split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
      process.exit(0);
    default: fail(`unknown arg: ${a}`, 2);
  }
}
if (!title) fail("--title is required", 2);
if (!sourceBranch) sourceBranch = currentBranch();
const targetErr = validateTarget(remote, target) ?? validateTarget(remote, sourceBranch);
if (targetErr) fail(`ship: ${targetErr}`, 2);
// Branch-name inference is a last-resort heuristic for the no-flags case ONLY.
// When the caller passed --task/--tasks-file they explicitly asked for item
// creation — a number scraped from the branch must not preempt it (real incidents:
// chore/19-4-* linked unrelated Epic #19; bmad/story-24-2-* linked Epic #24
// despite --task, 2026-07-13). Existence-verification downstream can't catch
// these because the mis-parsed id IS a real (wrong) item.
let relatedIds: number[] = [];
try { relatedIds = parseRelatedIds(relatedFlags); } catch (e: any) { fail(e.message, 2); }
// A --related id must never end up as the PR's own (closing) link: skip branch-number
// inference when --related is given (the branch often carries that very id), and refuse
// a --work-item that is also --related.
if (!workItem && tasks.length === 0 && relatedIds.length === 0) workItem = parseWorkItem(sourceBranch);
if (workItem && relatedIds.includes(Number(workItem)))
  fail(`work item ${workItem} is both --work-item and --related; a related item is never linked to the PR`, 2);

// Never open a PR with nothing in it. A commit a pre-commit hook rejected leaves the branch at the
// target's tip; the push still "succeeds" and the platform opens an empty PR that reads as
// delivered (2026-11-09, ADO PR 1931: a hook failed on a DNS timeout and the PR opened with 0
// commits). Refuse before any work item, tag or reviewer is created.
// Both checks below read `<remote>/<target>`, so refresh it first: nothing else in ship
// fetches, and a stale target ref lets a change another session already merged pass.
if (!fetchTarget(remote, target))
  console.error(`>> WARNING: could not fetch '${remote}/${target}'; comparing against the last-fetched ref, which may be stale`);
const ahead = commitsAhead(remote, target, sourceBranch);
if (ahead === 0)
  fail(`'${sourceBranch}' has no commits that '${remote}/${target}' lacks: nothing to deliver. Did the commit fail (a pre-commit hook)? Check \`git log ${remote}/${target}..${sourceBranch}\`, commit, then re-run.`, 3);
if (ahead === null)
  console.error(`>> WARNING: could not compare '${sourceBranch}' with '${remote}/${target}' (unknown ref); not checking for an empty PR`);
// Commits ahead by hash, but every one already on the target by content: the same change
// landed another way (a parallel session shipped it). Opening the PR would re-deliver it.
if (ahead && patchesMissing(remote, target, sourceBranch) === 0)
  fail(`every commit on '${sourceBranch}' is already on '${remote}/${target}' as an equivalent patch (\`git cherry ${remote}/${target} ${sourceBranch}\` shows only '-'): another session likely shipped it. Nothing to deliver; close the session instead.`, 3);

// Recheck the final PR diff before opening the PR: a preflight run before commit/push
// can go stale, or the caller may have passed a different --target/--remote/--source.
const targetRef = `${remote}/${target}`;
if (sh("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/${targetRef}`], { allowFail: true })) {
  const remoteSourceRef = `${remote}/${sourceBranch}`;
  const sourceRef = sh("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteSourceRef}`], { allowFail: true })
    ? remoteSourceRef
    : sourceBranch;
  const diffRes = shRaw("git", ["diff", "--name-status", "-z", `${targetRef}...${sourceRef}`]);
  if (!diffRes.ok && !infraReviewed) {
    fail(`could not inspect PR diff '${targetRef}...${sourceRef}' (${diffRes.stderr || "git diff failed"}); verify the diff and pass --infra-reviewed if infrastructure review is satisfied`, 3);
  }
  if (diffRes.ok) {
    const diffPaths = parseDiffNameStatusZ(diffRes.stdout);
    const infra = detectInfraFiles(diffPaths, { checkWorktree: false, gitRefs: [sourceRef, targetRef] });
    if (infra.length > 0 && !infraReviewed) {
      fail(`refusing to open PR with unreviewed infrastructure changes (${JSON.stringify(infra)}): run the adversarial review (references/infra-review.md) on '${targetRef}...${sourceRef}' and re-run with --infra-reviewed`, 3);
    }
  }
}

const url = remoteUrl(remote);
const kind = detectKind(url);
if (bodyFile) body = readFileSync(bodyFile, "utf8");
const tags = parseTags(tagFlags);
const optionalReviewers = parseTags(reviewerFlags);        // reuse CSV split + dedupe
const requiredReviewers = parseTags(requiredReviewerFlags);

// A PR with no label is invisible to triage and to release-note grouping, and no
// platform can gate it — neither ADO nor GitHub has a "require a label" policy.
// So when the caller passed no --tag, derive labels from the Conventional-Commit
// title (docs(finops): … -> docs, finops), then from the branch prefix (feat/…,
// fix/…), and only then fall back to needs-review. Never fail: `ship` is shared
// across repos and a hard failure would break unrelated flows.
const TYPE_FROM_BRANCH: Record<string, string> = {
  feat: "feat", feature: "feat", fix: "fix", hotfix: "fix", bugfix: "fix",
  docs: "docs", doc: "docs", chore: "chore", refactor: "refactor",
};
if (tags.length === 0 && !noTag) {
  const fromTitle = defaultTagsFromTitle(title);
  const prefix = sourceBranch.split("/")[0]?.toLowerCase() ?? "";
  const fromBranch = TYPE_FROM_BRANCH[prefix];
  if (fromTitle[0] !== "needs-review") {
    tags.push(...fromTitle);
    console.error(`>> NOTE: no --tag given; derived '${fromTitle.join(",")}' from the title`);
  } else if (fromBranch) {
    tags.push(fromBranch);
    console.error(`>> NOTE: no --tag given; derived '${fromBranch}' from branch prefix '${prefix}/'`);
  } else {
    tags.push(...fromTitle);
    console.error(`>> WARNING: no type in title or branch '${sourceBranch}'; tagging 'needs-review'`);
  }
}

// Same idea for reviewers: a PR with no reviewer record leaves no trace that
// anyone was asked. SHIP_ADO_DEFAULT_REVIEWER supplies a non-blocking default
// when the caller named none. Unset = previous behaviour, no reviewer.
// Azure only: the value is ADO identities (UPNs), which mean nothing on GitHub,
// and the same shell may ship both work and personal repos.
if (kind === "azure" && optionalReviewers.length === 0 && requiredReviewers.length === 0 && !noReviewer) {
  const fallback = (process.env.SHIP_ADO_DEFAULT_REVIEWER ?? "").trim();
  if (fallback) {
    optionalReviewers.push(...parseTags([fallback]));
    console.error(`>> NOTE: no reviewer given; using SHIP_ADO_DEFAULT_REVIEWER (${fallback})`);
  }
}

async function runAzure(): Promise<void> {
  const parts = adoParts(url);
  if (!parts) fail(`could not parse org/project/repo from ${url}`);
  const { orgUrl, project, repo } = parts!;

  // The az OAuth bearer first, a configured PAT second (see adoCredentials). If
  // the first one 401/403s (az identity not an org member resolves to TF400813;
  // an under-scoped PAT can't write Work Items / Pull Requests), retry on the next.
  const creds = adoCredentials();
  if (!creds.length) fail("no Azure DevOps credential: run 'az login' (or set AZURE_DEVOPS_EXT_PAT)");
  let ci = 0;
  const conn = adoConnection(orgUrl, creds[ci]);
  let wit = await conn.getWorkItemTrackingApi();
  let git = await conn.getGitApi();

  const authFallback = async <T>(op: () => Promise<T>): Promise<T> => {
    try {
      return await op();
    } catch (e) {
      if (ci + 1 >= creds.length || !isAuthError(e)) throw e;
      console.error(`>> ${creds[ci].kind} auth failed (401/403); falling back to ${creds[ci + 1].kind}`);
      ci++;
      const next = adoConnection(orgUrl, creds[ci]);
      wit = await next.getWorkItemTrackingApi();
      git = await next.getGitApi();
      return await op();
    }
  };

  // --related ids are verified BEFORE anything is created, so a typo stops the run with
  // nothing written instead of leaving a PR without its relation.
  for (const rid of relatedIds) {
    let ok = false;
    try { ok = !!(await authFallback(() => wit.getWorkItem(rid)))?.id; } catch { ok = false; }
    if (!ok) fail(`--related ${rid}: work item not found`, 2);
  }
  // Azure Repos links a work item mentioned as #id / AB#id in the PR description or in a
  // commit message, and that link closes it on Complete like any other. Warn, don't fail:
  // the text is the author's to fix.
  if (relatedIds.length) {
    const commits = sh("git", ["log", "--format=%B", `${remote}/${target}..${sourceBranch}`], { allowFail: true });
    for (const rid of relatedIds) {
      const where = [mentionsWorkItem(body, rid) && "the PR body", mentionsWorkItem(commits, rid) && "a commit message"].filter(Boolean);
      if (where.length) console.error(`>> WARNING: ${where.join(" and ")} mention #${rid}; Azure Repos may link it to the PR, and Complete would then close it. Reword it (e.g. "item ${rid}") before completing.`);
    }
  }

  // An active PR for this source→target already exists (a re-ship after new commits, or a
  // parallel session opened it): the push already updated it, so report it and stop. This
  // must run BEFORE work-item resolution, because the Task is created before the PR, and
  // letting createPullRequest refuse with TF401179 would leave that Task orphaned.
  const open = await authFallback(() => git.getPullRequests(repo, {
    sourceRefName: `refs/heads/${sourceBranch}`,
    targetRefName: `refs/heads/${target}`,
    status: PullRequestStatus.Active,
  }, project));
  if (open?.length) {
    const prId = open[0].pullRequestId;
    console.error(`>> an active PR for '${sourceBranch}' -> '${target}' already exists; the push updated it, nothing created`);
    console.log("platform=azure");
    console.log("pr_existing=true");
    console.log(`pr_id=${prId}`);
    console.log(`pr_url=${orgUrl}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${prId}`);
    return;
  }

  // Resolve the work item(s) to link: verify any inferred/passed id exists,
  // otherwise create one per task (each assigned to `assignee`).
  const wiIds: number[] = [];
  const existing = workItem ? Number(workItem) : NaN;
  let exists = false;
  if (!Number.isNaN(existing)) {
    try { exists = !!(await authFallback(() => wit.getWorkItem(existing)))?.id; } catch { exists = false; }
  }

  if (exists) {
    wiIds.push(existing);
    console.error(`>> linking existing work item ${existing}`);
  } else if (createWi) {
    const titles = tasks.length ? tasks : [title];
    for (const t of titles) {
      const document: any[] = [{ op: "add", path: "/fields/System.Title", value: t }];
      if (assignee) document.push({ op: "add", path: "/fields/System.AssignedTo", value: assignee });
      const created = await authFallback(() => wit.createWorkItem(null, document, project, wiType));
      const id = created.id!;
      console.error(`>> created ${wiType} #${id} assigned to ${assignee || "<unassigned>"}: ${t}`);
      console.log(`work_item_created=${id}`);
      wiIds.push(id);
    }
  } else if (workItem) {
    console.error(`>> WARNING: work item ${workItem} not found and --no-create-work-item set; PR will not link it`);
  }

  // Back-fill the AB#<...> placeholder (from assets/pr-template.md) with the resolved
  // id(s), so the work-item reference renders as a live link instead of literal text.
  if (wiIds.length && /AB#<[^>]*>/.test(body)) {
    body = body.replace(/AB#<[^>]*>/g, wiIds.map((id) => `AB#${id}`).join(" "));
    console.error(`>> substituted AB# placeholder -> ${wiIds.map((id) => `AB#${id}`).join(" ")}`);
  }

  // Resolve reviewers (optional + required) to identity GUIDs so they can ride
  // along in the create call — no separate add-reviewers round trip. Best-effort:
  // an unresolved name is warned + skipped, never blocking the PR.
  // Follow the credential the SDK calls ended up on: anything before creds[ci]
  // already failed authFallback and must not be reused here.
  const headers = creds.slice(ci).map(adoAuthHeader);
  const reviewerRefs: { id: string; isRequired: boolean; upn: string }[] = [];
  for (const [list, isRequired] of [[optionalReviewers, false], [requiredReviewers, true]] as const) {
    for (const upn of list) {
      const { id, why } = await resolveAzureIdentity(orgUrl, headers, upn);
      if (!id) {
        console.error(`>> WARNING: could not resolve reviewer '${upn}' (${why}); skipping`);
        console.log(`reviewer_skipped=${upn}`);
        continue;
      }
      reviewerRefs.push({ id, isRequired, upn });
    }
  }

  const pr = await authFallback(() => git.createPullRequest(
    {
      sourceRefName: `refs/heads/${sourceBranch}`,
      targetRefName: `refs/heads/${target}`,
      title,
      description: body || undefined,
      isDraft: draft || undefined,
      workItemRefs: wiIds.map((id) => ({ id: String(id) })),
      // Tags and reviewers packed into the create payload (one round trip).
      labels: tags.length ? tags.map((name) => ({ name })) : undefined,
      reviewers: reviewerRefs.length ? reviewerRefs.map(({ id, isRequired }) => ({ id, isRequired })) : undefined,
    },
    repo,
    project,
  ));

  const prId = pr.pullRequestId!;
  console.log("platform=azure");
  console.log(`pr_id=${prId}`);
  console.log(`pr_url=${orgUrl}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${prId}`);
  if (wiIds.length) console.log(`work_items=${wiIds.join(" ")}`);

  // Pre-arm the Complete dialog's "Complete linked work items after merging" box, so
  // whoever clicks Complete transitions the linked item instead of leaving it active
  // behind a merged PR. This CANNOT ride in the create payload: createPullRequest
  // silently drops completionOptions (PR 1050 came back with completionOptions=null),
  // so it is a PATCH right after create. Best-effort, like --transition: a failure warns
  // and the run continues. The printed value is read back from the response, never
  // echoed from the flag, so the output cannot claim a setting that did not land.
  // --no-complete-transition PATCHes an explicit false rather than skipping the call:
  // left unset (null), the dialog falls back to the completer's last choice, which ticked
  // the box and closed work item 1297 behind PR 1347 (2026-10-03) while this line printed false.
  // --related: link each of the PR's own items "Related" to each related item. The PR never
  // references the related item, so completing it cannot close that item. Idempotent: ADO
  // accepts a repeat of an existing relation and leaves it as is (no duplicate, no error).
  if (relatedIds.length && !wiIds.length)
    console.error(">> WARNING: --related given but the PR has no work item of its own to relate it to; nothing linked");
  for (const own of wiIds) {
    for (const rid of relatedIds) {
      try {
        await authFallback(() => wit.updateWorkItem(null, [{
          op: "add", path: "/relations/-",
          value: { rel: "System.LinkTypes.Related", url: `${orgUrl}/_apis/wit/workItems/${rid}`, attributes: { comment: `Related via PR ${prId}` } },
        }], own, project));
        console.log(`related_linked=${own}->${rid}`);
      } catch (e: any) {
        console.error(`>> WARNING: could not link work item ${own} Related to ${rid}: ${e?.message ?? e}`);
      }
    }
  }

  const wantTransition = !noCompleteTransition;
  try {
    const upd = await authFallback(() => git.updatePullRequest(
      { completionOptions: { transitionWorkItems: wantTransition } }, repo, prId, project));
    const got = upd.completionOptions?.transitionWorkItems;
    console.log(`complete_transitions_work_items=${got === undefined || got === null ? "unset" : got}`);
  } catch (e: any) {
    console.error(`>> WARNING: could not set "complete linked work items" to ${wantTransition} on PR ${prId}: ${e?.message ?? e}`);
    console.log("complete_transitions_work_items=unset");
  }

  // Best-effort: a bad/unsupported state name (process-specific — Agile uses Resolved,
  // Basic uses Doing) must not abort the run and skip tagging/reviewers below. Warn and
  // continue so the PR still gets its tags and reviewers.
  if (transition && wiIds.length) {
    for (const id of wiIds) {
      console.error(`>> transitioning work item ${id} -> ${transition}`);
      try {
        await authFallback(() => wit.updateWorkItem(null, [{ op: "add", path: "/fields/System.State", value: transition }], id, project));
        console.log(`work_item=${id} state=${transition}`);
      } catch (e: any) {
        console.error(`>> WARNING: could not transition work item ${id} -> ${transition}: ${e?.message ?? e}`);
      }
    }
  }

  // Tags + reviewers were attached in the create payload above — just report them.
  for (const name of tags) console.log(`tag_added=${name}`);
  for (const r of reviewerRefs) console.log(`reviewer_added=${r.upn} required=${r.isRequired}`);
}

async function runGitHub(): Promise<void> {
  if (relatedIds.length) console.error(">> NOTE: --related is Azure-only; on GitHub write \"Refs #<id>\" in the body (unlike \"Closes\", it does not close the issue)");
  const parsed = githubOwnerRepo(url);
  if (!parsed) fail(`could not parse owner/repo from ${url}`);
  const { owner, repo } = parsed;
  const token = githubToken(owner);
  if (!token) fail("no GitHub token: set GH_TOKEN/GITHUB_TOKEN or run `gh auth login`");

  const octokit = new Octokit({ auth: token });
  let data: Awaited<ReturnType<typeof octokit.pulls.create>>["data"];
  try {
    ({ data } = await octokit.pulls.create({
      owner, repo, base: target, head: sourceBranch, title,
      body: body || undefined, draft,
    }));
  } catch (e: any) {
    // GitHub refuses a second open PR for the same head with a 422 (nothing is created
    // before this call on GitHub, so the server's refusal is the whole guard). Report the
    // existing PR, which the push already updated, instead of failing.
    if (e?.status !== 422 || !/already exists/i.test(JSON.stringify(e?.response?.data ?? e?.message ?? ""))) throw e;
    const { data: open } = await octokit.pulls.list({ owner, repo, head: `${owner}:${sourceBranch}`, base: target, state: "open" });
    if (!open.length) throw e;
    console.error(`>> an open PR for '${sourceBranch}' -> '${target}' already exists; the push updated it, nothing created`);
    console.log("platform=github");
    console.log("pr_existing=true");
    console.log(`pr_url=${open[0].html_url}`);
    console.log(`pr_number=${open[0].number}`);
    return;
  }
  console.log("platform=github");
  console.log(`pr_url=${data.html_url}`);
  console.log(`pr_number=${data.number}`);

  if (tags.length) {
    // A PR is an issue on GitHub; labels go through the issues API. A missing
    // label is auto-created on the repo (random color).
    await octokit.issues.addLabels({ owner, repo, issue_number: data.number, labels: tags });
    for (const name of tags) console.log(`tag_added=${name}`);
  }

  // GitHub's create API takes no reviewers — request them in a follow-up call.
  // There's no per-PR "required" reviewer (that's a branch-protection rule), so
  // optional and required alike are simply requested.
  const ghReviewers = parseTags([...reviewerFlags, ...requiredReviewerFlags]);
  if (ghReviewers.length) {
    if (requiredReviewers.length) {
      console.error(">> note: GitHub has no per-PR required reviewer (that's branch protection); requesting them as normal reviewers");
    }
    try {
      await octokit.pulls.requestReviewers({ owner, repo, pull_number: data.number, reviewers: ghReviewers });
      for (const r of ghReviewers) console.log(`reviewer_added=${r}`);
    } catch (e: any) {
      console.error(`>> WARNING: requesting reviewers failed (${e?.message ?? e}); PR is open without them`);
    }
  }
}

async function main(): Promise<void> {
  switch (kind) {
    case "azure": await runAzure(); break;
    case "github": await runGitHub(); break;
    default: fail(`unknown platform for remote '${remote}' (${url}); set SHIP_PLATFORM=azure|github`);
  }
}

main().catch((err) => fail(err?.message ? `ship-pr failed: ${err.message}` : String(err)));
