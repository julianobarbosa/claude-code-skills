# Setup

## What it does

This skill joins environment preparation, operator bootstrap and first-workload verification for a repository that already manages private AKS workloads. It does not install a landing zone or carry a second Terraform implementation.

## Fill in

Provide the workload checkout and target environment. Resolve `SKILL_DIR` from the skill's actual installation directory.

```bash
export REPO="/path/to/workload-checkout"
export ENV="payments-dev"
export SKILL_DIR="/path/to/skills/aks-workload-onboarding"
bun "$SKILL_DIR/Tools/InspectRepository.ts" --repo "$REPO" --env "$ENV" --json
```

The inventory supports `terraform/environments/<env>/`, `terraform/modules/`, `terraform/platform-handoff/`, `k8s/apps/` and `k8s/clusters/`. It reports source-file presence and candidate environment directories, never a selected baseline or Azure deployment state. For a different layout, document the mapping in the consuming repository's blueprint and use direct authorized reads.

## Accounts and secrets

Local inventory requires Bun and Git only. Live verification requires the repository's existing Azure/Kubernetes access, private network reachability and approved operator preflight. No credentials are stored by this skill. Provisioning authority and shared-platform approvals stay with the existing owners.

No specialist is silently installed. Use available registration, DNS, state, chart and agent capabilities after reading their bodies; otherwise use the repository's existing implementation and report the missing capability.

## Prove it works

From this skills repository:

```bash
bun test ./skills/aks-workload-onboarding/Tools/InspectRepository.test.ts
```

Run the inventory command above against the workload checkout. Check that it reports the target directory accurately, finds the intended source candidates and returns `liveState: "not-queried"`. Its exit code verifies inspection only. The live acceptance conditions are in `References/Readiness.md`.
