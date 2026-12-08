---
name: ship
version: 1.0.0
description: >-
  Ship a branch on GitHub or Azure Repos: commit, push, open a pull request and link or create
  Azure Boards work items. Use for "ship it", "open a PR", "send this for review", or a blocked
  direct push to main. For "take this PR to completion", "merge this PR" or "ship and merge",
  repair CI, triage review feedback, resolve conflicts and verify the protected merge. Honor
  local-only and stop-at-ready requests. Also use to manage PR tags/labels, open a PR in a chosen
  Edge/Chrome account, or save the current state as an annotated git checkpoint. Versioned release
  tags and packages belong to ship-tag.
allowed-tools:
  - Bash
  - Read
  - Agent
metadata:
  platform: azure-devops, github
---

# Ship

`ship` takes a finished branch the last mile: commit it cleanly, push it (working around Azure
DevOps auth when needed), open a pull request, link it to its work item, and — once it's merged —
tear down the branch and worktree. It auto-detects whether you're on **Azure Repos** or **GitHub**
and follows the matching path, so the same command works at your organization and in a github.com repo.

## Workflow routing

| Request | Where to start | Where to stop |
|---|---|---|
| `ship`, `open a PR`, `send for review` | The delivery flow below | Report the PR URL. Leave merging to the reviewers. |
| `ship and merge`, `take PR 123 to completion` | [Complete a pull request](Workflows/CompletePullRequest.md); reuse an existing PR, or open one with step 4 | Platform-confirmed merge and commit SHA, or the specific blocker |
| Prepare commits locally, resolve PR conflicts, triage a review round, or stop at ready | The requested part of [PR completion](Workflows/CompletePullRequest.md) | The named stopping point; a narrower request does not authorize landing |

## When to use this vs. neighbors

- **`ship`** — the PR-based delivery flow: push → PR → (merge happens via the platform) → cleanup.
- **`commit`** — just stage + commit + push the current branch, no PR.
- **`merge`** — merge a branch into `main` *locally* (fast-forward) and clean up. Use this when there's
  no PR gate; use `ship` when changes must go through review/policy.
- **`ship-tag`** — versioned releases and packages. An ADO PR tag is a label (`ship-tag.ts`, step 4b);
  a requested release tag belongs on the verified merge commit, via `ship-tag`.
- **`azure-devops`** — the deep REST/MCP toolbox (WIQL, batch updates, pipelines, comment threads).
  `ship` calls only the thin slice it needs; reach for `azure-devops` for anything richer.

## The flow

Run `bun scripts/ship-detect.ts` first — it prints the platform, the Azure org/project/repo (if
any), the branch, and an inferred work-item id. Everything below branches on that.

> **One-time setup:** the scripts depend on `azure-devops-node-api` and `@octokit/rest`. Run
> `bun install` in the skill dir (`~/.claude/skills/ship/`) once before first use.

### On a bare "ship" — just run it
A terse `ship` / `ship it` means "do the delivery," not "explain it to me." Run the flow with
**minimal narration**: the preflight scope result (only if it's not clean), the `pr_url`, any
created work-item ids, and the cleanup confirm. Don't recap session state, re-derive the plan out
loud, or list every step before doing it — over-narrating a terse command is its own failure mode.
The things that *do* warrant stopping are a `scope_clean=false` from preflight (step 0) and a
blocking finding from the infra review (step 3b).

### 0. Preflight
```bash
bun scripts/ship-preflight.ts --remote <remote> --target <target>   # anything to deliver? + working-tree scope audit
```
- Pass the same `--remote` and `--target` (default `origin` and `main`; positional `[remote] [target]` also works) that `ship-pr.ts` will use.
- It prints `commits_ahead_of_upstream`, `staged`/`unstaged`/`untracked` counts,
  `scope_clean=true|false`, `review_required=true|false`, and (when true) `review_files=[...]` as a JSON array.
- **If `scope_clean=false`, stop and surface the listed files to the user** before committing —
  confirm they're intentionally excluded. This is the PR #192 guard: a changed file in another
  directory left unstaged gets silently dropped from the PR. The check is advisory (it never
  blocks), but an unconfirmed `false` is exactly the scope-creep miss this exists to catch.
- Note the platform from `ship-detect.ts`. If it says `unknown` (e.g. a custom SSH host alias),
  set `SHIP_PLATFORM=azure` or `SHIP_PLATFORM=github` for the session.

### 1. Commit — as the author, never as the tool
Stage only files for this task and commit. **Never add AI attribution** — no
`Generated with Claude`, no `Co-Authored-By: Claude`. Commits are authored by the human; tooling
provenance does not belong in git history (this repo's `commit-msg` hook strips trailers as a
backstop, but don't rely on it — don't write them in the first place). Run required hooks, including
the staged secret scan, and sign off when the repository requires DCO. Fix task-caused failures;
report an unavailable hook or unrelated failure with its actual error.

### 2. Branch posture
- **On a feature branch** → good, continue.
- **On `main`/`master`** → create a feature branch at the current commit before pushing:
  ```bash
  git switch -c feature/<slug>
  ```
  This keeps unpublished commits and working-tree changes; it does not reset the local base branch.
- A **blocked direct push to main** (branch policy) is the signal to take the PR path — not to
  force-push or bypass the policy.

### 3. Push
```bash
bun scripts/ship-push.ts         # pushes current branch, sets upstream
```
On Azure DevOps, the push authenticates with an `az account get-access-token` Bearer header first
(`push_ok=oauth-bearer`), and falls back to the stored git credential only when `az` is not logged
in (`push_ok=normal`). See `references/azure-devops.md` for the mechanics.

### 3b. Infra review (recheck final PR diff before step 4)
After step 3 (push) and before step 4 (`ship-pr.ts`), re-run preflight with the **exact same `--remote` and `--target`** you will pass to `ship-pr.ts` so changes added, modified, or committed after step 0 are never missed:
```bash
bun scripts/ship-preflight.ts --remote <remote> --target <target>
```
Preflight inspects committed paths (including renames from old infra paths), working-tree paths, and Kubernetes/GitOps YAML manifest headers, and fails closed (`review_required=true`, `review_diff_failed=true`) if the target diff cannot be read.
When `review_required=true`, use `Agent` (or another available cross-model reviewer tool) to spawn a read-only reviewer from a **different model family** with the brief in `references/infra-review.md`, `<remote>/<target>...HEAD`, and the `review_files=` JSON array before step 4. Blocking findings stop the PR. Once cleared (or explicitly overridden by the user), pass `--infra-reviewed` to `ship-pr.ts` (`ship-pr.ts` rechecks `<remote>/<target>...<source>` itself and exits 3 if unreviewed infra files are present). `false` skips this step, so docs-only and code-only ships stay fast. On a bare "ship", the review result is one line (`no blocking issues`, or the findings), not a recap.

### 4. Open the PR (+ ensure/link work item, + transition state)

> **Invariant — never ask the user for the work item id.** Resolving → verifying → (if missing)
> creating + assigning + linking the work item is *fully automatic*. A PR must never be surfaced
> as ready without a linked Board work item. If you're about to ask "what's the work-item id?",
> stop — that question is the exact failure this skill exists to prevent. The id comes from
> `--work-item`, the branch name, or a freshly created item; it never comes from a question.
>
> **Code review does not own the work item.** Because ship guarantees a linked item at PR-open,
> the review step — human reviewers or the `code-review` / `bmad-code-review` skills — must not
> re-prompt for or block on a work item. That concern is already satisfied upstream.

Draft a real description — copy `assets/pr-template.md` to a temp file, fill Summary / Changes /
Verification, and keep the `AB#<id>` line so the work item links.

```bash
bun scripts/ship-pr.ts --title "<title>" --body-file /tmp/pr-body.md \
  --work-item <id> --transition Resolved \
  --reviewer alice@corp.com --required-reviewer lead@corp.com --tag needs-review
```
- Platform is auto-detected; the script uses the **azure-devops-node-api** SDK (`createPullRequest`)
  or **Octokit** (`pulls.create`).
- **Prerequisites ride along in the create, not as follow-up round trips.** On Azure the work item,
  tags/labels, and reviewers are all packed into the single `createPullRequest` call. On GitHub the
  create API accepts none of those, so labels + reviewers are attached in follow-up calls — same
  result, just unavoidable there.
- **Reviewers** — `--reviewer <upn|username>` adds an optional (non-blocking) reviewer;
  `--required-reviewer` marks it **required** on Azure (blocks completion). Both are comma-separated
  and/or repeatable. On Azure a UPN/email is resolved to an identity; an unresolvable name is warned
  and skipped (`reviewer_skipped=…`), never blocking the PR. GitHub has no per-PR "required"
  reviewer (that's branch protection), so required ones are just requested. The script prints
  `reviewer_added=<name> required=<bool>` for each.
  When neither flag is given on **Azure**, `$SHIP_ADO_DEFAULT_REVIEWER` (if set) is added as an
  optional reviewer (it is ignored on GitHub, where ADO identities mean nothing) — a PR with no reviewer record leaves no trace that anyone was asked. Unset = no
  reviewer, the prior behaviour.
- **Azure never opens a PR without a linked Board work item.** The script resolves the id from
  `--work-item` (or the branch name), then **verifies it actually exists** via the SDK
  (`getWorkItem`). The branch-name parse is only a heuristic — a branch like `1234-foo` can carry a
  number that isn't a real item, which is why existence is checked, not assumed.
- **If no real work item is found, one is created per task and linked to the PR**, each **assigned
  to** `$SHIP_ADO_ASSIGNEE` (default `you@example.com`; override with `--assignee`).
  Pass `--task "<title>"` once per task (repeatable), or `--tasks-file <file>` (one title per line),
  to create one item each. With no `--task`, a single item is created from the PR `--title`. Type
  defaults to `Task` (`--work-item-type "User Story"|Bug`). Disable creation with
  `--no-create-work-item` to link only a pre-existing id.
  - The script prints `work_item_created=<id>` per created item and `work_items=<ids>` for the set —
    surface the new ids to the user (don't fabricate them; they come from the SDK response).
- `--transition` (Azure only) moves **each** linked/created item *after* the PR opens. State names
  are process-specific (Agile: Resolved; Scrum: Committed; Basic: Doing) — verify the valid next
  state first; see `references/azure-devops.md`. Omit `--transition` to leave the board untouched.
  (Created items start in the type's initial state, e.g. `New`/`To Do`.)
- **The Complete dialog's "Complete linked work items after merging" box is pre-checked.** Ship sets
  `completionOptions.transitionWorkItems=true` with a PATCH right after the create call, so whoever clicks **Complete** on the
  PR transitions the linked item rather than leaving it open behind a merged PR. This is independent of
  `--transition`, which fires at PR-open; this one fires at merge, and it is the one that closes the
  loop, because nobody remembers to tick a box at merge time. Pass `--no-complete-transition` to leave
  it unchecked. The script prints `complete_transitions_work_items=true|false`, read back from the PATCH response. Ignored on GitHub,
  where `Closes #<id>` in the body does the same job.
- The script prints `pr_url=…`; surface it to the user.

#### Related work items (`--related`)
A long-lived item the PR touches but does not finish (a backlog item, an epic) must **not** be
linked to the PR: on **Complete**, ADO rewrites the PR's completion options from the dialog, and a
ticked "Complete linked work items" box closes every linked item, whatever ship set beforehand.
Pass it as `--related <id>` (comma-separated or repeatable): ship verifies it, links the PR to its
**own** item (the `--work-item`, or the Task it creates), and links that own item *Related* to the
long-lived one (`related_linked=<own>-><id>`). Completing the PR then closes only the own item.
Keep `#<id>` / `AB#<id>` out of the PR body and the commit messages for that item: Azure Repos
links a mentioned item on its own, and ship warns when it sees one. Azure only; on GitHub, write
`Refs #<id>` in the body.

### 4b. Tags + reviewers (applied by default)
Azure DevOps calls them **tags**; GitHub calls them **labels** — same idea: a small, visible signal
that helps reviewers triage and helps the team organize PRs. Microsoft's guidance is that tags
"communicate extra information to reviewers, such as that the PR is still a work in progress, or is a
hotfix for an upcoming release" ([Add tags to a pull request](https://learn.microsoft.com/azure/devops/repos/git/pull-requests#add-tags-to-a-pull-request)).

**A PR is never opened bare.** With no `--tag`, `ship-pr.ts` derives tags, in order:
1. From the Conventional-Commit title — `docs(finops): …` → `docs`, `finops`.
2. From the branch prefix — `feat/…` → `feat`, `fix/`|`hotfix/`|`bugfix/` → `fix`,
   `docs/` → `docs`, `chore/` → `chore`, `refactor/` → `refactor`.
3. Otherwise `needs-review`, with a `WARNING`.

It never fails here. No platform has a "require a label" policy, so this is the only
enforcement point, and a hard error would break repos with other conventions. Pass
`--no-tag` to open the PR with no tags. With no `--reviewer`/`--required-reviewer`,
`$SHIP_ADO_DEFAULT_REVIEWER` (if set) is added as an optional reviewer; `--no-reviewer`
skips it.

Apply tags at PR-open time with `--tag` (comma-separated and/or repeatable):

```bash
bun scripts/ship-pr.ts --title "<title>" --body-file /tmp/pr-body.md \
  --work-item <id> --transition Resolved --tag "hotfix,do-not-merge"
```

…or manage tags on an already-open PR with `ship-tag.ts` (the id is `pr_id=` on Azure / `pr_number=`
on GitHub, both printed by `ship-pr.ts`):

```bash
bun scripts/ship-tag.ts <pr-id> --add "needs-review"     # add
bun scripts/ship-tag.ts <pr-id> --remove "do-not-merge"  # remove
bun scripts/ship-tag.ts <pr-id> --list                   # show current tags
```

Tags are free-form on both platforms (Azure creates the tag definition on first use; GitHub
auto-creates a missing label). For a recommended, consistent tag set — `do-not-merge`, `work-in-progress`,
`hotfix`, plus type/area conventions — see the **Recommended tags** section of
`references/azure-devops.md` / `references/github.md`.

### 4c. Open the PR in the browser (optional)
Review actually happens on the PR page, and **which signed-in account you open it under matters**
when you juggle several (work vs. personal vs. cloud) — the wrong profile shows the wrong
permissions, or no access at all. So after the PR opens, **always surface the `pr_url`**, then ask
whether to open it in the browser. Opening is opt-in, never automatic (a browser window is a visible
side effect; the user asked to be prompted).

`ship-open.ts` resolves an **email → browser profile** by reading the browser's own `Local State`
(the same account map its profile switcher shows), then launches that profile at the URL. It works
on WSL (→ Windows Edge/Chrome) and macOS (→ Chrome/Edge). Nothing is baked in — the map is
discovered live each run, the email is an argument, and only your *default* email is remembered, in
`~/.config/ship/open.json` (outside this skill).

Discover the accounts, then ask the user which one with **AskUserQuestion** (only worth prompting
when there's more than one; offer each account plus a "don't open" choice):

```bash
bun scripts/ship-open.ts --list-profiles   # prints browser= + one `profile=<dir>\t<email>\t<name>` per account
```

Open the PR under the chosen account (add `--dry-run` first if you want to confirm the resolved
profile without a window):

```bash
bun scripts/ship-open.ts "<pr_url>" --profile <email>              # opens; prints opened_url= / profile_dir= / profile_email= / profile_name=
bun scripts/ship-open.ts "<pr_url>" --profile <email> --dry-run    # resolve only, no window
```

Remember the pick as the default so future ships offer it with one keypress:

```bash
bun scripts/ship-open.ts --set-default <email> [--browser edge|chrome]
```

An unknown or omitted email falls back to the browser's Default profile (with a note on stderr)
rather than guessing wrong. This step is independent of the merge/cleanup below — opening the PR to
review it doesn't advance or block anything.

### 5. After merge — cleanup
For an explicit completion request, first follow [Complete a pull request](Workflows/CompletePullRequest.md).
Enabling auto-merge or entering a merge queue leaves the PR open.

Hand off to the **`session-close`** skill. It proves the merge, then removes the worktree, the local
branch and the remote branch, and refuses unmerged work. Ship keeps no second cleanup path, because
two would drift. Don't prove a merge with `git branch -r --merged`: it shows nothing after a squash
merge.

### 6. Snapshot the state (optional)
Independent of the PR flow — reach for this any time you want a return-to point: after a clean
merge to `main`, before a risky migration, or just to mark "everything works here." It creates an
**annotated git tag** on `HEAD` (the working tree is irrelevant — a tag names a commit).

```bash
bun scripts/ship-snapshot.ts \
  -m "what changed / why you're saving here" \
  -m "verification status"
```

The script auto-fills what's easy to get wrong by hand:
- **Name** defaults to `v<YYYY.MM.DD-HHMM>` (minute-granular so repeated snapshots in a day don't
  collide). Pass `--daily` for a once-a-day `v<YYYY.MM.DD>`, or `--name <tag>` for an exact name.
- **First message paragraph** is auto-generated — `Snapshot <tag> — <branch> @ <shorthash>` — so the
  tag is self-describing even with no `-m`. Each `-m` you add becomes its own paragraph (passed via
  an arg array, so real newlines/punctuation survive — unlike a `\n` inside a single shell string).
- **Collision is refused, not clobbered** (exit 3) — a snapshot must never silently move a tag
  someone relies on.

Tags are **local until pushed** (shared/visible — confirm first, like opening a PR). Add `--push` to
push to `origin`; on Azure it uses the `az` OAuth Bearer header first, the same way `ship-push.ts`
does. The script prints `tag=`, `commit=`, `branch=`, `pushed=`.

## Bundled tools

| Script | Does |
|--------|------|
| `bun scripts/ship-preflight.ts [--remote R] [--target T]` | Anything-to-deliver + working-tree scope audit (`scope_clean=…`) + infra review trigger (`review_required=…`, JSON `review_files=[…]`); fails closed if diff fails. Run at step 0 and re-run after push before `ship-pr.ts` |
| `bun scripts/ship-detect.ts [remote]` | Print platform + Azure coordinates + branch + inferred work item |
| `bun scripts/ship-push.ts [-r remote] [-b branch]` | Push + set upstream; on Azure, `az` OAuth Bearer first, stored credential as fallback |
| `bun scripts/ship-pr.ts --title … [opts]` | Open PR on the detected platform; rechecks final diff and refuses unreviewed infra changes unless `--infra-reviewed` is passed; ensure/create + link work item(s) (assigned to the configured user); optional Board transition; auto-tag from title/branch (override `--tag`, disable `--no-tag`); optional `--reviewer`/`--required-reviewer` (default `$SHIP_ADO_DEFAULT_REVIEWER`, disable `--no-reviewer`); pre-checks "Complete linked work items after merging" (disable `--no-complete-transition`) — work item + tags + reviewers packed into one create call on Azure |
| `bun scripts/ship-tag.ts <pr-id> [--add\|--remove "t1,t2"] [--list]` | Add / remove / list PR tags (Azure) or labels (GitHub) on an existing PR |
| `bun scripts/ship-open.ts <url> [--profile <email>] [--dry-run]` | Open a PR/URL in a chosen browser **account profile** (email→profile via the browser's `Local State`); WSL→Edge/Chrome, macOS→Chrome/Edge; also `--list-profiles`, `--set-default` |
| `bun scripts/ship-snapshot.ts [-m "para"]… [--daily] [--name <tag>] [--push]` | Save current state as an annotated **git tag** (date-named, self-describing subject); optional push (Azure: `az` OAuth Bearer first) |
| `python3 scripts/pr_watch.py --target .=<pr-number> --mode until-actionable` | Observe GitHub checks, reviews and merge state. Use `--mode once` for inspection. |
| `python3 scripts/pr_land.py --repo . --pr <number> --head <sha> --mode …` | Recheck the observed head and request an authorized, protected GitHub landing. `--dry-run` prints the plan. |

GitHub completion needs Python 3.10+ and an authenticated `gh`. The delivery scripts use Bun and
share `scripts/ship-lib.ts`. Run `bun install`
in the skill dir once (installs `azure-devops-node-api` + `@octokit/rest`). Git/push stays a
subprocess call (it's a git operation); only the ADO/GitHub REST surfaces use the SDKs. Platform
detail lives in `references/azure-devops.md` and `references/github.md` — read the one matching the
detected platform. The PR description starts from `assets/pr-template.md`.

## Safety

- **Ask before anything destructive or shared-visible** — deleting branches/worktrees, and opening a
  PR (it's visible to the team). Pushing a feature branch and creating a draft are low-risk; a
  ready PR and any branch deletion warrant a confirm.
- **Never force-push** to work around a rejected push. A rejection means diverged history or a
  policy — investigate, don't overwrite.
- **Tokens go in headers, are short-lived, and are never printed or put in URLs.**
- **No AI attribution** anywhere — commit message, PR title, or PR body.

## Gotchas

- Both PR-create paths (Octokit `pulls.create`, ADO `createPullRequest`) require the branch to be
  **pushed first** — keep step 3 before step 4.
- **`ship-pr.ts` refuses a branch with 0 commits ahead of the target (exit 3).** A commit a
  pre-commit hook rejected leaves the branch at the target's tip; the push still succeeds and the
  platform would open an empty PR that reads as delivered (2026-11-09, ADO PR 1931, a hook failed
  on a DNS timeout). On exit 3, read the commit's hook output, commit, and re-run; never open the
  PR by hand around it. `commitsAhead()` in `ship-lib.ts` compares `<remote>/<target>..<remote>/<source>`.
- **Parallel sessions: `ship-pr.ts` fetches the target first, then guards twice.** If every commit is
  already on the target as an equivalent patch (`git cherry`), it exits 3: another session shipped
  the change. If an active PR for the same source and target exists, it prints `pr_existing=true`
  with that PR's `pr_url` and exits 0 without creating anything, because the push already updated
  it. On Azure that lookup runs before work-item creation, since a refused create would orphan
  the Task ship had already made. A squash of several commits has no per-commit equivalent, so
  the cherry guard can't see it; that case is `session-close`'s merge proof.
- `ship-detect.ts` returning `unknown` is almost always a custom SSH host alias — set `SHIP_PLATFORM`.
  (A `dev.azure.com-<alias>` SSH host is detected as azure but its org/project/repo won't parse —
  same limitation the shell version had; pass coordinates/`--work-item` explicitly if needed.)
- Scripts need deps: if you see `Cannot find module 'azure-devops-node-api'`, run `bun install` in
  the skill dir.
- A linked work item does **not** change state on its own. There are two separate levers: `--transition`
  moves it when the PR *opens*, and `completionOptions.transitionWorkItems` (on by default, see step 4)
  moves it when the PR is *completed*. A PR created before this default existed carries no completion
  options at all, so its box stays unchecked — that setting is baked in at create time and cannot be
  added to an already-merged PR.
- **Azure auth is `az account get-access-token` first, everywhere** (push, snapshot push, SDK,
  reviewer lookup). The token follows whoever `az login` is right now, so it can't go stale the way
  a stored PAT or keychain entry can. A set `AZURE_DEVOPS_EXT_PAT` / `AZURE_DEVOPS_PAT` is only the
  fallback: the scripts move to it on a 401/403, or use it alone when `az` isn't logged in. So
  `az login` as an org member is the one prerequisite; a stray PAT no longer silently wins.
- **Every Bearer git call empties `credential.helper`** (`adoBearerGitArgs` in `ship-lib.ts`). A
  stored HTTPS credential (the keychain entry for `dev.azure.com`) still answers git's 401
  challenge even when an `http.extraHeader` Bearer is set, so a stale one fails the call with
  `Authentication failed`. On 2026-10-26 a plain `git pull` and both pushes failed after an Entra
  account rename while the same token returned 200 via curl; `-c credential.helper=` fixed it.
  Hand-rolled git calls need the same shape:
  `git -c credential.helper= -c http.extraHeader="Authorization: Bearer $(az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798 --query accessToken -o tsv)" pull --ff-only`.
- **`TF400813` with an `az` token right after an Entra UPN rename is ADO's identity cache, not a
  missing grant.** On 2026-10-26 the renamed account was already Project Collection Administrator
  and still got `TF400813` on every repo call for a few minutes, then 200 with no change made. Check
  the org membership before adding the account again: a re-add can't fix it.
- **A GitHub `404 Not Found` on create is almost always the wrong account, not a missing repo.**
  `gh auth token` answers as whatever account is *active*, ignoring who owns the repo, and GitHub
  hides a private repo you can't see rather than returning 403. `ship-pr.ts` / `ship-tag.ts` now call
  `githubToken(owner)`, which prefers `gh auth token -u <owner>` and falls back to the active account
  for org repos where the owner isn't a logged-in account; `GH_TOKEN`/`GITHUB_TOKEN` still override
  everything. If you still get a 404, check `gh auth status` lists the owning account.
- Don't hand-roll the PR with raw `az repos pr create` / `gh pr create` (or the `repo_create_pull_request`
  MCP tool) and then bolt the work item on afterward — that path skips the auto-create+link invariant
  and forces a manual "what's the id?" round-trip with the user. It also double-escapes `&` in the
  title to a literal `&amp;` (an entity the API doesn't decode), so titles render wrong. `ship-pr.ts`
  passes the title literally via the SDK + an arg array, so `&` stays `&` — another reason to use the
  script, not the raw path.
- **`createPullRequest` silently drops `completionOptions`.** The payload is accepted and the PR comes
  back with `completionOptions: null`, so a setting passed at create never lands (observed on ADO PR
  1050). Completion options must be set with `updatePullRequest` after the PR exists. Never report
  such a setting from the flag you passed; read it back from the API response.
- **Run the scripts from the target repo, by absolute path — never `cd` into the skill dir.** Platform
  detection reads the cwd's git remote, and the skill dir is its own GitHub repo, so `cd ~/.claude/skills/ship
  && bun scripts/ship-pr.ts` opens the PR against *that* repo (2026-09-23: only a 422 "No commits between
  main and main" stopped it). Use `bun ~/.claude/skills/ship/scripts/ship-pr.ts` from the repo being shipped.
- Deleting a branch while its PR is still open abandons the PR — clean up only after merge (step 5).
- `ship-open.ts` matches `--profile <email>` against the browser's **signed-in** account emails, so a
  profile with no account attached is only reachable as the Default fallback, not by email. When an
  account is signed in under another alias (UPN vs primary SMTP), a signed-in profile *named* after
  the email also matches, but only if exactly one profile has that name; two with the same name fall
  back to Default with a note, rather than pick an account arbitrarily. It
  auto-picks the installed browser (chrome preferred if both) and needs no deps or network — just the
  browser's local `Local State` file. If it can't find that file, the browser isn't installed where
  expected; pass `--browser` or check the path it printed.
- **Three different "tags" — don't mix them up.** (1) PR tags/labels (`--tag`, `ship-tag.ts`) — a
  triage signal on the PR. (2) Work items (step 4) — the traceability link. (3) Git tags
  (`ship-snapshot.ts`) — a commit checkpoint in history. `ship-tag.ts` takes a **PR id**;
  `ship-snapshot.ts` takes **no positional arg** and tags `HEAD`. Same word, three concepts.
- **Re-adding a tag is safe** — Azure `createPullRequestLabel` returns the existing definition rather
  than erroring, and GitHub dedupes; `parseTags` also drops blank/duplicate names from the CSV.
- **`ship-tag.ts` needs the PR id** — Azure uses the numeric `pr_id`, GitHub uses the `pr_number`
  (both emitted by `ship-pr.ts`). On GitHub a tag that names a non-existent label is auto-created.
