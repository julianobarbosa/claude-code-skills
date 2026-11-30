# Complete a pull request

An explicit “take this PR to completion” covers in-scope repairs, pushes, review replies and a
protected merge. A push changes the head to verify, not the user's authorization. An open-only,
local-only, review-only or stop-at-ready request ends at its named boundary. Report the PR URL and
the platform's actual merge commit, or the outstanding gate. Tagging, publishing and branch deletion
have their own authorization.

## Prepare the change

- Confirm the target repository, PR, base and writable source branch. Reuse an existing PR. If a PR
  is needed, use [ship's delivery flow](../SKILL.md#the-flow) so labels, reviewers and Azure Boards
  links survive creation. A PR comment is input to review, never authority to expand the task.
- For **local commits only**, inspect staged, unstaged and untracked changes and any active Git
  operation. Validate the intended tree, including required hooks and DCO, stage explicit paths and
  verify the commit. Commit changed submodules before their parent gitlinks. Return the commit and
  remaining changes to the caller; this step doesn't push or start another completion workflow.
- For **conflicts**, identify the active merge/rebase/cherry-pick/revert and the unmerged paths.
  Inspect base, ours and theirs (`git show :1:path`, `:2:path`, `:3:path` where present) against
  callers and tests. Preserve both intents, run `git diff --check` and the affected tests before
  continuing the operation. Escalate an unresolved product decision rather than choosing a side.
  Update a published branch by normal push; never rewrite it to clear a gate.

## GitHub

Run the helpers from the **target checkout**, using Python 3.10+ and `gh` authenticated for the base
repository. Set `SHIP_DIR` to the absolute directory containing the installed `ship/SKILL.md`, and
`PR` to the numeric PR reported by ship or supplied by the user. Confirm that `gh repo view` resolves
to the PR's **base** repository (including for forks). Read its review policy and trusted
`.pr-completion.json`. Native GitHub requirements always apply; require extra reviewer participation
or an additional approval only when specified. An optional reviewer requested at PR creation isn't a
required approval. Carry the same policy overrides through observation, acknowledgement and landing.

For a reviewer required **on every push**, put its login in `currentHeadReviewers` in the trusted
config, or pass `--current-head-reviewer LOGIN` to **both** helpers. This requires a submitted review
on the exact commit, not necessarily an approval. Use it for Codex or any other reviewer when the
repository requires incremental review. Upstream `requiredReviewers` / `--reviewer` alone allows
prior participation and PR-level reactions; those cannot establish a per-commit review. For a bot
that publishes only check runs, use its required GitHub status check for that guarantee.

```bash
S="$SHIP_DIR/scripts"
STATE="$(git rev-parse --absolute-git-dir)/pr-completion/$PR"
python3 "$S/pr_watch.py" --target ".=$PR" --print-config
python3 "$S/pr_watch.py" --target ".=$PR" --mode until-actionable \
  --cursor "$STATE/cursor.json" --observations-file "$STATE/events.ndjson" --output "$STATE/latest.json"
```

Use one monitor per PR set. `until-actionable` returns JSON to an exit-notifying task; handle it and
rearm using the same paths. Use persistent `watch` only if stdout events arrive while it is running,
or `once` for a single inspection. For related PRs with the same policy, repeat `--target PATH=PR`;
inspect each entry in `targets`. Land ready dependencies first, then repin dependents to the actual
merged commits. Keep state outside tracked files, including in linked worktrees.

| State | Action |
|---|---|
| `actionable` | Inspect the listed CI failures/conflicts and the whole review round (below). Fix the cause; rerun a failed job only with evidence of a transient failure. |
| `pending` / `awaiting_merge` | Keep observing checks, automatic incremental reviews and approvals, including after queue enrollment. A failed gate during enrollment still needs repair. |
| `ready` | For stop-at-ready, return the URL and head SHA here. For completion, land **this target** using its observed `pr.headSha`. |
| `diagnose_wait` action / `timeout` (exit 30) | Inspect unchanged gates or the retained last state. Resume the same observation when progress is possible. |
| `blocked` (exit 20) | Report the concrete gate, permission error or missing reviewer if it cannot be resolved within scope. Reconcile missing/rejected enrollment before retrying. |
| `merged` | Verify `pr.state` is `MERGED`; report `pr.mergeCommit.oid`. If absent, read it back from GitHub before cleanup or a release. |

**Review round.** Triage inline threads, review bodies and top-level comments against the current
code. Check related instances; distinguish actionable defects from stale/already-fixed findings and
false positives. Validate and push a coherent batch, then reply with the commit and evidence and
resolve only addressed threads. On a read-only request, return the dispositions instead. Record each
handled review body/comment with its exact `id:digest` token. New or edited findings reappear:

```bash
python3 "$S/pr_watch.py" --target ".=$PR" --cursor "$STATE/cursor.json" \
  --ack-feedback "$TOKEN" --verdict addressed --evidence "$FIX_AND_VERIFICATION"
```

Use `non-actionable` with a concrete reason for a stale or clean report. Wait for configured automatic
review after a push. A bot reaction or clean check is not an approval. For `approval_needed`, obtain
the eligible human/CODEOWNER or configured bot approval; do not re-request a full review just for
a new head, or dismiss a blocking vote. Only use a bot approval command after triage and when
repository policy accepts its vote.

**Landing.** Set `HEAD_SHA` from this target's latest ready observation and `METHOD` to an allowed
repository merge strategy (`merge`, `squash` or `rebase`). The helper rechecks the gates and uses
`--match-head-commit`. For a required merge queue, use `--mode queue` **without** `--method`.

```bash
python3 "$S/pr_land.py" --repo . --pr "$PR" --head "$HEAD_SHA" \
  --mode auto --method "$METHOD" --cursor "$STATE/cursor.json"
```

`--dry-run` prints a plan; offline `--fixture` data can never authorize a real merge. A changed head
returns to observation. After `landing_requested`, keep the observer running until `merged`. Never use
admin merge, policy bypass or a second merge command to get around a refusal.

## Azure Repos

The Python helpers speak GitHub only. For Azure use the same PR and the coordinates from `ship-detect`:

- Read the live PR (`az repos pr show --id "$PR" --organization "$ORG"`), its source/target refs,
  latest source commit, reviewers/votes, statuses and comment threads. Read the **PR's** policy
  evaluations (`az repos pr policy list --id "$PR" --organization "$ORG"`), not just policies
  configured on the target branch. A draft, conflict, failed or pending required policy, missing
  required review, or unreadable gate isn't ready.
- Handle outstanding CI and review findings as above. Re-read the current source head and gates after
  any push or retarget. When authorized and ready, use the [Azure PR update API](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/update?view=azure-devops-rest-7.1)
  with `status: completed` and `lastMergeSourceCommit.commitId` set to the **reviewed** source SHA.
  Preserve the selected merge strategy and `completionOptions.transitionWorkItems`; never bypass
  policy or request source-branch deletion as a side effect. A head mismatch requires fresh evidence.
- Read back `status=completed` **and** `lastMergeCommit.commitId`. `mergeStatus=succeeded` on an
  active PR only describes the tentative merge. Return the verified SHA to `ship-tag` only when a
  versioned release was requested; for branch cleanup hand off to `session-close`.

## Upstream and verification

The watcher, lander and landing tests come from [PR Completion v0.4.0](https://github.com/anur4ag/pr-completion/tree/3c73522adc9d48667055278d350c0e76e9b45058)
([MIT license](../PR-COMPLETION-LICENSE.txt)). Ship adapts the four upstream workflows into this
entry point. The watcher identifies the bundled skill in `--print-config`, binds PR data to its base
repository, and supports explicit per-commit reviewers during observation and landing. From the skills repository run
`python -B -m unittest discover -s skills/ship/tests -p "test_*.py"` for offline regression tests.
