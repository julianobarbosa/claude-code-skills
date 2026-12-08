# Bootstrap

An evidence-backed operator handoff that advances the prepared environment through its remaining bootstrap dependencies.

## Ideal State

- A Prepare blueprint exists for this target and revision, or its missing context is explicitly recovered before a handoff is produced. Changes since the blueprint are reconciled against the current checkout.
- Every handoff names its owning root, backend, authorization, prerequisites, expected plan effects, operator command and read-back. Completed stages are recognized from evidence rather than replayed.
- Cluster bootstrap has its network, DNS and identity dependencies available; advanced resources that require the private API or a CRD are enabled only after their prerequisites have been demonstrated.
- Portal integration covers separate cluster-registration and repository-pull identities, credentials, network paths and mirrored artifacts. The workload's own image-pull path is also accounted for.
- Resumption after a partial apply starts from current state and ownership. Unrelated drift, replacement or destructive actions in a plan remain explicit blockers rather than being hidden behind an expected change count.

## Anti-criteria

- Never execute the handoff's applies, cluster syncs, permission grants, backend creation or destructive operations from this intent.
- Never bypass a failed guard, broaden a grant, swap the backend, or use a hand-typed target to make a partial plan look successful.
- Never assume a missing object from a forbidden or unreachable read. Required facts without authorized evidence remain unknown, with a named owner and falsifying probe.
- Never enable a top-level auto-reconciled Application before its dependencies merely because the Terraform plan is unchanged.

## Evals

- compiled: Evaluate the handoff's dependency coverage and authority boundaries against this intent, including partial-apply and missing-prerequisite cases.

## Inputs

The Prepare blueprint, current source diff, operator evidence already received, and `References/Readiness.md`. Use the repository's own recipe definitions and runbooks to derive exact commands; a historical README is not evidence that a recipe still exists.

## Safety gates

| Boundary | Required handoff condition |
| --- | --- |
| Foundation/state | Resource-group ownership and backend existence are known; first writes and imports are identified |
| Network to cluster | Required hub/spoke routes, DNS resolution and bootstrap egress are available; shared writes have their required approval |
| Cluster to platform | Private API is reachable by the operator and controllers; admin access, add-ons and required CRDs are present |
| Platform to workload | Registry authentication, mirrored artifacts, project permissions and runtime configuration contracts are satisfied |

Use committed stage flags for prerequisites that span applies. Resolve federation issuer and subject from the actual service connection or cluster issuer, not a historic subject template. Keep control-plane, kubelet, CSI, CI-agent and portal identities distinct in the handoff.

## Output format

For each remaining stage provide: owner, exact root/backend, preconditions, expected diff, operator command, completion probe and current status. Include a pause/resume point and the repository's approved recovery path. The final status is **handoff prepared**, never **environment ready** until Verify has supporting evidence.
