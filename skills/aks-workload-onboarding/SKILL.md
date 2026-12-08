---
name: aks-workload-onboarding
version: 1.0.0
description: Prepares private AKS workload environments using an existing Terraform and GitOps repository, coordinates bootstrap prerequisites, and verifies first-workload readiness. USE WHEN creating a new AKS workload environment, cloning a dev spoke baseline, preparing an AKS bootstrap handoff, or checking whether a new environment is ready. NOT FOR standalone cluster registration (argocd-aks-cluster-registration), application incident triage, or platform landing-zone creation (alz-accelerator).
metadata:
  short-description: "Prepare a repository-native private AKS environment and verify its first workload with evidence-backed operator handoffs."
evals:
  deterministic:
    - command: "bun test ./skills/aks-workload-onboarding/Tools/InspectRepository.test.ts"
      falsifier: "Inventory follows a repository symlink, reads configuration values, selects a baseline implicitly, or reports a missing target as deployed."
---

# AKS workload onboarding

Create a private AKS workload environment through the consuming repository's established Terraform and GitOps implementation. The deliverable joins the environment blueprint, source changes, operator bootstrap handoff and evidence for the first working workload. This is an infrastructure-operations skill: cloud writes remain operator actions; preparing code and verifying authorized read-only evidence are separate capabilities.

Coverage is **NET-NEW** at the environment boundary. Reuse `argocd-aks-cluster-registration` for registration and `argocd-advanced` for ApplicationSet mechanics. Discover the repository's CIDR, state, DNS and agent helpers rather than assuming that a separately installed skill exists. Read their current bodies; a generic example never overrides the consuming repository's rules.

## Ideal State

- The target environment and selected baseline are explicit, with source revisions and a justified difference map covering infrastructure and GitOps.
- Every bootstrap dependency has an owning root or external owner, a completion condition and evidence; a missing prerequisite cannot disappear behind a successful plan.
- Readiness identifies what was declared, applied and verified for the same environment and revision, including the first workload's actual runtime behavior.
- Estate names, identifiers, topology and evidence remain in the consuming repository's authorized records; this reusable skill contains only generic contracts.

## Intent Routing

| Intent | Trigger | File |
|--------|---------|------|
| **Prepare** | "create an AKS workload environment", "clone a dev spoke", "prepare the environment" | `Intents/Prepare.md` |
| **Bootstrap** | "prepare first apply", "bootstrap handoff", "continue environment bootstrap" | `Intents/Bootstrap.md` |
| **Verify** | "operator applied", "is the new environment ready", "verify first workload" | `Intents/Verify.md` |

| File | Read when |
| --- | --- |
| `Setup.md` | First use, prerequisites, supported layout and local smoke check |
| `References/Blueprint.md` | Selecting the baseline and mapping cross-root ownership |
| `References/Readiness.md` | Bootstrap prerequisites, acceptance evidence and misleading success signals |
| `Tools/` | Read-only repository inventory and its tests |

## Data & Config

`REPO` is the explicitly selected workload checkout; `ENV` is the target environment name; `SKILL_DIR` is this installed skill's directory. None has an estate-specific default. Conventional paths are discovered by `Tools/InspectRepository.ts`; a different repository layout needs an explicit mapping in the workload blueprint, not a rewrite of this shared skill.

The inventory uses filesystem metadata and local Git metadata only. It does not read configuration contents, credentials or state, contact Azure, run repository scripts, or certify readiness. Its test suite verifies those inventory boundaries. The intents' cloud/runtime acceptance is the separate evidence contract in `References/Readiness.md`.

The consuming repository owns authorization, sensitive-data handling, approved modules, naming, state layout, network allocations, production policy and release rules. Load its canonical instructions before preparing changes. Keep credentials in its existing secret-management path and minimize/redact command output.

## Gotchas

- A mature reference root can contain its own Argo CD, migration toggles or exceptions that a new hub-managed spoke must not inherit. Compare capabilities and ownership before copying.
- Cluster registration, repository authentication and kubelet image pulls are three different identity paths. A successful check of one proves neither of the others.
- A CRD consumer can enter GitOps before its AKS add-on or operator exists. Gate the consumer with the prerequisite in the same change.
- A CSI mount can succeed while the application ignores the mounted files. Require a sanitized application-level configuration/readiness signal before moving an existing setting.
- When the request is analysis or a plan, return that artifact and stop. This skill does not turn a planning request into permission to create resources.

## Examples

**New dev spoke:** "Create payments-dev using the current development baseline." Prepare returns the selected baseline, differences, code changes when authorized, and the bootstrap dependency map.

**Resume bootstrap:** "The operator applied the foundation; continue." Bootstrap reads the recorded result and rebuilds the outstanding handoff from current evidence, without repeating completed writes.

**First workload:** "Argo CD is green; can the team use this environment?" Verify checks registry access, secrets consumption, ingress where requested and telemetry; unavailable observations remain unknown.
