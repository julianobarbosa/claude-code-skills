# Verify

A readiness report for the exact environment and deployed revision, supported by authorized read-only observations and operator-produced proof where a write was required.

## Ideal State

- The report links the prepared blueprint and applied revision to a named target, records the observation time and access context, and distinguishes intended configuration from live evidence.
- Each applicable row in `References/Readiness.md` has evidence and a verdict. A missing observation is unknown; an inapplicable capability has a reason tied to the blueprint.
- The first real workload can pull its intended image, start with the intended configuration, reach its dependencies and satisfy its application-level readiness probe. CSI file existence is not substituted for configuration consumption.
- Portal authentication and sync, namespace/kind permissions, private registry access and telemetry are verified from the consumer's relevant context. Public exposure is assessed only if explicitly included in the blueprint.
- Every readiness blocker identifies the failing boundary, owning configuration and next proof; confirmed defects can be routed to the repository's triage capability without silently changing live state.

## Anti-criteria

- Never claim ready from a plan, a file inventory, an installed plugin, a registered cluster, a green Application badge or an anonymous HTTP challenge alone.
- Never create diagnostic pods, invoke remote commands that create resources, restart workloads, or sync Applications under a read-only label. Identify the smallest required operator proof instead.
- Never print Secret data, full environments, credential-bearing logs or sensitive configuration values as evidence.
- Never mark an unresolved requirement passed because a tool was unavailable. State what is missing and why the evidence cannot support readiness.

## Evals

- compiled: Check the report against this intent's outcome and exclusion criteria, with explicit separation of static inspection and live acceptance.

## Inputs

The Prepare blueprint, Bootstrap completion evidence, exact workload/release names and the repository's approved read-only tooling. Reuse the installed registration and triage capabilities when they cover the failing boundary; their generic examples remain subordinate to the consuming repository's rules.

## Safety gates

Azure and Kubernetes reads use explicitly resolved scopes and contexts. Permission failures stay permission failures. A live write needed to prove a behavior is listed for the operator with the target, effect and success signal; all independent read-only checks continue.

## Output format

| Capability | Declared/applied revision | Observation and context | Verdict | Owner / next proof |
| --- | --- | --- | --- | --- |
| One row per applicable readiness capability | Exact revision or unknown | Sanitized command/result reference and time | Verified, blocked, unknown, or not applicable | Required only when unresolved |

Conclude **ready** only when every required capability has current, relevant evidence. Otherwise conclude **not yet verified ready** and name the remaining boundaries. Keep the evidence in the consuming repository's authorized location.
