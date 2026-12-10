# ManageSecrets

End-to-end operational workflows for setting up A2A OAuth 2.0 applications, rotating PAM passwords and SSH keys, injecting DSM secrets into CI/CD pipelines, and syncing Kubernetes secrets via External Secrets Operator.

## Ideal State

- Delivered configuration, pipeline YAML, Kubernetes manifests (`SecretStore`/`ExternalSecret`), or rotation plan includes exact A2A least-privilege scoping (one authorization per service, egress NAT IP allowlist), automated cleanup, and production TLS verification (mounted CA bundle, no `ignoreSslCertificate: true`).
- CI/CD DSM workflows run `dsm runb` from an isolated temp directory (or `SENHASEGURA_SECRETS_FILE` outside the repo), match `--tool-name` (`github`, `azure-devops`, `gitlab`, `linux`) to the actual runner for log masking, and clean `.runb.vars` in an `always()` / `after_script` block.
- Kubernetes ESO manifests preserve exact case (`provider.senhasegura` lowercase, `module: DSM` uppercase) and bind consuming pods via `resourceNames`-scoped RBAC.

## Anti-criteria

- Never builds a structurally wrong workflow on speculation: when the target environment (CI runner, Kubernetes namespace/ESO setup, PAM vs DSM vs MySafe module, or self-signed CA path) is unclear, asks at most three clarifying questions (with a `proceed` override) before editing project files; when workable yet ambiguous, ships best-effort with `"⚠️ Picking X over Y because R; redirect if wrong."`.
- Never writes `.runb.vars` into a git repo root, never uses `--tool-name linux` inside GitHub/Azure/GitLab runners, and never enables `ignoreSslCertificate: true` in production manifests.
- Never shares one A2A OAuth 2.0 credential across multiple unrelated services or environments.

## Safety gates

- **Credential isolation:** Keep `SENHASEGURA_CLIENT_ID` and `SENHASEGURA_CLIENT_SECRET` exclusively in CI secret stores, Kubernetes Secrets, or `~/.claude/.env`; never embed literals in manifests or code.
- **Wave rollout for password/SSH rotation:** Test rotation on a single non-critical credential or SSH key (`202` async job verified via `/api/v2/pam/jobs/{job-id}`) before expanding tag filters fleet-wide.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

## Tool contract

Validate referenced A2A/DSM/PAM endpoints locally with `Tools/Senhasegura.ts catalog-search` and base manifests on the verified templates in `Samples/`:

```bash
bun skills/Senhasegura/Tools/Senhasegura.ts catalog-search --module dsm
bun skills/Senhasegura/Tools/Senhasegura.ts catalog-search --module pam --query "ssh rotate"
```

### Intent-to-Flag Mapping

| User says | Reference / Sample | Effect |
|---|---|---|
| "set up A2A OAuth 2.0 application" | `References/Authentication.md` | Configures dedicated A2A app, authorization scope, and egress NAT IP whitelist |
| "inject secrets in GitHub / Azure DevOps / GitLab" | `Samples/ci-cd/` + `References/DsmAndKubernetes.md` | Configures `dsm runb` with matched `--tool-name`, temp dir, and `always()` cleanup |
| "sync DSM secrets to Kubernetes ESO" | `Samples/kubernetes/` + `References/DsmAndKubernetes.md` | Applies `SecretStore` (`senhasegura`/`DSM`), `ExternalSecret`, CA bundle, and RBAC |
| "rotate PAM passwords or Ed25519 SSH keys" | `References/ApiCatalog.md` + `Samples/rust-sdk/src/bin/ssh_key_rotate.rs` | Stages single-credential test, polls `/api/v2/pam/jobs/{job-id}`, rolls out in waves |

## References

- `References/DsmAndKubernetes.md` — DSM CLI `runb`, `mapping.json`, External Secrets Operator, and Kubernetes RBAC.
- `References/SecurityBestPractices.md` — Least-privilege A2A, CI log masking, TLS CA pinning, and audit trails.
- `Samples/` — Ready-to-adapt CI/CD (`ci-cd/`), Kubernetes ESO (`kubernetes/`), and DSM (`dsm/`) templates.
