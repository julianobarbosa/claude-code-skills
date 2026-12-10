# DSM & Kubernetes Integration

**Contents:** DSM CLI (`dsm runb`) · Mapping File (Write-Back) · External Secrets Operator (ESO) · Kubernetes RBAC & TLS

DevOps Secret Manager (DSM) delivers dynamic secrets to CI/CD pipelines (`dsm` CLI) and Kubernetes workloads (External Secrets Operator).

## DSM CLI (`dsm runb`)

Install `dsm` from <https://github.com/senhasegura/dsmcli/releases/latest> and verify `dsm --version`.

Run `dsm runb` from a dedicated temporary directory (or set `SENHASEGURA_SECRETS_FILE=/tmp/runb.$$.vars`) so `.runb.vars` can never be committed to a repository:

```bash
WORK_TMP=$(mktemp -d)
trap 'rm -rf "$WORK_TMP"' EXIT
cd "$WORK_TMP"
dsm runb --tool-name github --application my-app --system production --environment prod
source .runb.vars
```

- **`--tool-name` controls CI log masking:** Set `github`, `azure-devops`, `gitlab`, or `linux` to match the actual runner. Mismatched values fail to mask secrets in CI logs.
- **Full templates:** `Samples/ci-cd/GithubActionsExample.yaml`, `Samples/ci-cd/AzurePipelinesExample.yaml`, `Samples/ci-cd/GitlabCiExample.yaml`, and `Samples/dsm/DsmConfigExample.yaml`.

## Mapping File (Write-Back)

When pipelines register or update secrets in DSM (`access_keys`, `credentials`, `key_value`), point `SENHASEGURA_MAPPING_FILE` at a JSON mapping file following `Samples/dsm/MappingExample.json`.

## External Secrets Operator (ESO)

See `Samples/kubernetes/SecretStoreExample.yaml` and `Samples/kubernetes/ExternalSecretExample.yaml`.

- **Exact provider casing:** `provider.senhasegura` MUST be **lowercase** (`senhasegura`) and `module` MUST be **uppercase** (`DSM`). Mixed case causes silent `provider not found` reconciliation failures.
- **Egress IP allowlisting:** Allowlist the Kubernetes cluster's outbound NAT IP in **A2A -> Authorizations**, not pod CIDR IPs.
- **Polling interval:** Keep `refreshInterval: 1h` (avoid `< 5m` unless operationally required to avoid A2A rate limits).

## Kubernetes RBAC & TLS

- Mount internal CA bundles into ESO via the `ca` field instead of `ignoreSslCertificate: true`.
- Scope consuming pod RBAC `Role`s using explicit `resourceNames` for only the Secrets each workload needs.
