# Environment blueprint

## Source contract

Resolve this map from the consuming repository's current instructions, decisions, input schema and code. Conventional paths are discovery hints, not proof of ownership. Record the selected source revision and the actual paths in the blueprint.

| Surface | Typical discovery location | Required decision |
| --- | --- | --- |
| Instructions | `AGENTS.md`, `CLAUDE.md`, repository docs | Which rules govern this environment and its operators? |
| Inputs | Environment questionnaire, `inputs.csv`, variables | Which values are authoritative, sensitive or still missing? |
| Reference roots | `terraform/environments/` | Which root matches workload class and current topology? |
| Modules | `terraform/modules/` | Which approved wrappers and pinned/vendored modules must be reused? |
| Foundation | `terraform/platform-handoff/` | Who vends the resource groups and owns their lifecycle? |
| State | Backend configs and state-layout decision | Which container/key and identities provide isolation? |
| Network | CIDR ledger, hub/spoke roots, DNS ownership docs | Which allocations, routes, links and shared writes are required? |
| Identity | WIF, service connection, CSI and portal declarations | Which principal is each consumer actually using? |
| GitOps | `k8s/clusters/`, ApplicationSets and AppProjects | Which controller owns reconciliation, and when does merge activate it? |
| Workload | `k8s/apps/`, charts and deploy-stage templates | Which namespace, paths, image and runtime configuration contract apply? |

## Baseline difference map

Compare the target's required capabilities with the chosen baseline: private API and DNS model; outbound type; node provisioning and placement; admin access; CSI; registry; platform add-ons; CI agents; hub registration; observability; and the first application. Mark each **inherit**, **change**, **exclude** or **unresolved**, with its source and rationale.

A source root's temporary public-access exception, local Argo CD, migration toggle or application-specific grant is not a baseline default. A dev root is not a production authorization. Existing resources require ownership/import analysis instead of an assumed greenfield copy.

## Shared ownership

Capture both ends of every cross-root dependency. A spoke's registry grant alone does not configure a hub repository credential; an AppProject source entry does not mirror a chart; a DNS record without the consumer's resolver path does not provide connectivity.

State and identity naming follow the consuming repository's exact grammar. Federation matches the actual issuer, subject and audience; service connections can use different issuer formats. Use provider-computed outputs where the repository supports them instead of encoding a historic subject string.

When foundation and environment roots hand off a resource, preserve the repository's existing vend/import/release mechanism. Do not give two states continuing ownership of the same resource.

## Source changes

The authorized implementation updates all selected surfaces together: inputs and secret references, backend, environment module composition, shared-platform handoffs, project destinations/kinds, ApplicationSet elements and per-environment values. Discover pipeline-owned values paths from their consumers before choosing a layout.

Check for inherited source names, addresses, service connections, org/project bindings and sensitive values across the full changed set. Prefer a committed prerequisite flag over an operator remembering a targeted apply. Format and validate only the intended changes through the repository's established tooling.

## Public references

- [AKS private clusters](https://learn.microsoft.com/en-us/azure/aks/private-clusters): private API and custom DNS requirements. A public FQDN and a public API endpoint are different properties.
- [Argo CD declarative setup](https://argo-cd.readthedocs.io/en/stable/operator-manual/declarative-setup/): Application destinations, AppProject permissions and project-scoped credentials.
- [Argo CD Azure Workload Identity](https://github.com/argoproj/argo-cd/blob/v3.5.1/docs/user-guide/private-repositories.md): repository authentication is distinct from cluster registration.

References checked 2026-11-30. Re-check vendor behavior against the consuming repository's pinned versions before producing commands. Public examples describe APIs; they do not authorize broad roles, public endpoints or alternate deployment paths.
