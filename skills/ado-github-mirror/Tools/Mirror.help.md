# Mirror.ts — seed or re-sync a GitHub mirror of an Azure Repos repo

    bun Mirror.ts [--source <ado-git-url>] [--github-org <org>] [--github-host <host>]
                  [--name <repo>] [--visibility private|internal] [--ado-bearer]
                  [--dry-run] [--write-pipeline <checkout-dir>] [--timeout-ms <ms>]

| Flag | Default | Meaning |
|------|---------|---------|
| `--source` | `origin` of the current checkout | Azure Repos clone URL (HTTPS or SSH; `--ado-bearer` requires HTTPS) |
| `--github-org` | `githubOrg` in config.json | Target GitHub org |
| `--github-host` | `githubHost` in config.json, else `github.com` | GitHub host (`github.com` or GHES hostname) |
| `--name` | source repo name | Target repo name |
| `--visibility` | `visibility` in config.json, else `private` | `private` or `internal` only (`public` is rejected) |
| `--ado-bearer` | off | Authenticate the ADO fetch with the az login's AAD token (disables stale credential helpers) |
| `--dry-run` | off | Preflight only: auth, push/create checks, settings drift preview, no writes |
| `--write-pipeline` | off | Write the sync pipeline YAML into that checkout |
| `--timeout-ms` | `120000` | Per-command timeout in milliseconds |

Exit codes: 0 verified mirror · 1 command failed · 2 bad input · 3 auth/permission preflight failed · 4 ref mismatch after push.
Config: `$ADO_GITHUB_MIRROR_CONFIG` (default `~/.config/ado-github-mirror/config.json`).
