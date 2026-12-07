# CreateMirror

## Done means

1. `https://<githubHost>/<org>/<github-name>` exists with the configured visibility (`private` or `internal`), issues/wiki off, and description naming the ADO source.
2. Every `refs/heads/*` and `refs/tags/*` SHA on GitHub equals the ADO refs fetched by the run (`Mirror.ts` exit 0 is the evidence; quote its `✓ verified` line; pushes to ADO after that fetch wait for the next sync run).
3. The repo carries the sync pipeline file, delivered through a PR — not a direct push.
4. The operator knows the exact remaining actions (PAT, variable group + pipeline-only authorization + Branch control & Exclusive lock checks, pipeline registration, and optional GitHub push ruleset), each as a copy-pasteable command, and the first pipeline run is checked green once they're done.

## Sufficiency

Needs: the source repo (default: the current checkout's `origin`) and the target org (default: `config.json`). If the target name should differ from the source name, that must come from the user — ask.

## Tool contract

Resolve `SKILL_DIR` to the installed `ado-github-mirror` directory (for example `SKILL_DIR="$(dirname "$(readlink -f ~/.claude/skills/ado-github-mirror/SKILL.md)")"`), and pass `--write-pipeline` a checkout of the resolved source repository (`Mirror.ts` rejects a checkout whose `origin` differs from `--source`).

```bash
T="$SKILL_DIR/Tools"
bun "$T/Mirror.ts" --dry-run                       # auth + permission checks, ref count, no writes
bun "$T/Mirror.ts" --write-pipeline "$PWD"         # create/reconcile + seed + verify + write pipeline YAML
bun "$T/Mirror.ts" --ado-bearer ...                # when ADO git credentials fail but az is logged in
```

| User says | Flag |
|-----------|------|
| "to org X" | `--github-org X` |
| "on enterprise host H" | `--github-host H` |
| "call it Y" | `--name Y` |
| "internal to the enterprise" | `--visibility internal` |
| "just check" / "dry run" | `--dry-run` |

Exit 3 = auth/permission preflight failed: relay the printed fix to the principal (interactive logins are theirs: `! gh auth login -h <host>`, `! az login`), then re-run.

## Operator actions (the agent cannot do these)

```bash
# 1. Fine-grained PAT in the GitHub org: repo <org>/<github-name>, Contents: Read and write
#    (plus Workflows: Read and write if the repo has .github/workflows/*, and Administration: Read and write
#    if the pipeline should auto-update default_branch on renames), then SSO-authorize it.
#    (Optional: add a GitHub repository ruleset restricting branch/tag pushes to the sync identity so the mirror is enforced read-only.)
# 2. Variable group in the ADO project that owns the repo — do NOT authorize all project pipelines (--authorize false):
az pipelines variable-group create --org <org-url> --project <project> --name <variableGroup> --variables placeholder=1 --authorize false
az pipelines variable-group variable create --org <org-url> --project <project> --group-id <id> --name <tokenVariable> --secret true   # prompts via stdin (or set AZURE_DEVOPS_EXT_PIPELINE_VAR_<tokenVariable>)
# 3. After the PR merges, register the pipeline against the ADO source repository (<ado-repo>) on its default branch (<pipeline-file> defaults to /.azure-pipeline-mirror-github.yaml):
az pipelines create --org <org-url> --project <project> --name mirror-github-<github-name> --repository <ado-repo> --repository-type tfsgit --branch <default-branch> --yml-path <pipeline-file>
# 4. In ADO Project Settings -> Pipelines -> Library -> <variableGroup>:
#    - Pipeline permissions: authorize ONLY mirror-github-<github-name>.
#    - Approvals and checks: add "Branch control" (allowed branches: refs/heads/<default-branch>) and "Exclusive lock".
```
If the variable group already exists (one PAT covering several repos), add the new repo to that PAT's repository list and authorize the new pipeline instead of creating another group.
