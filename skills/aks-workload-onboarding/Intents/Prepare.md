# Prepare

A repository-native environment blueprint and, when implementation is requested, the corresponding Terraform and GitOps changes.

## Ideal State

- The blueprint identifies the target, repository revision, canonical instructions, selected reference environment and capability differences. Existing target files and pending work are accounted for before any edit.
- Required inputs have an authoritative source or a named unresolved owner. No region, resource group, CIDR, identity, state container, ingress name or production classification is inferred from a copied literal.
- Each target secret reference resolves to a target-owned 1Password item field. Source-item fields are reconciled against the target `.env.tpl` references, classified as shared, target-specific, freshly minted, or unresolved, and never copied blindly.
- The source changes reuse the approved module compositions and span every owning surface in `References/Blueprint.md`, including hub-side dependencies. New environment references cannot silently retain the source environment's credentials, destinations or addresses.
- Local validation and rendered resource kinds are checked against the repository's existing checks and AppProject permissions. The report distinguishes source validation from a live plan and deployed readiness.
- The blueprint and unfinished dependencies are saved in the consuming repository's established planning location, so Bootstrap can resume without reconstructing decisions from chat.

## Anti-criteria

- No implementation on a plan-only request, no overwriting existing work, and no blind whole-directory clone of a reference environment.
- No new public endpoint, shared production/non-production state, credential literal, privilege expansion or policy exception as an incidental consequence of scaffolding.
- No blind copy of source-environment credentials, tenant/resource identifiers, pipeline IDs, or app-issued tokens into a target item.
- No fabricated recipe, source path, allocation or approval. If required context cannot be obtained from authorized sources, identify the missing input and complete only the independent work.
- No Terraform initialization described as read-only unless the existing backend state has been checked; a missing or zero-byte state can be written by initialization.

## Evals

- compiled: Assess the blueprint and diff against the required outcomes and exclusions in this intent; inventory-tool tests alone do not verify the blueprint.

## Inputs

Read the consuming repository's instructions, questionnaire/input schema, relevant decisions, source environment and selected platform/hub roots. Inspect each relevant `.env.tpl` as a list of required references. The inventory points to conventional locations without reading 1Password item contents; the operator owns item-field comparison and reconciliation. Read `References/Blueprint.md` for the ownership map.

## Safety gates

- Resolve workload scope and baseline class before source changes. Production eligibility follows the repository's explicit policy, never a development example.
- Treat a 1Password item create/update as an operator-owned secret write. Obtain explicit confirmation before touching the vault; do not resolve secret values into terminal output, logs, Git, or the blueprint. If the target item already exists, reconcile it field-by-field instead of replacing its target-specific values.
- Network allocations use the repository's ledger and authorized overlap probe. Shared resource groups are enumerated before cloud operations; existing ownership determines whether a resource is consumed, vended or imported.
- Execute only repository-approved validation/plan commands whose effects are understood. Applies, first-time backend creation and other live writes belong in the operator handoff.

## Tool contract

```bash
bun "$SKILL_DIR/Tools/InspectRepository.ts" --repo "$REPO" --env "$ENV" --json
```

Exit 0 means an inventory was produced, not that the target exists in Azure. Exit 1 means inspection failed; exit 2 means invalid arguments.

### Target 1Password item (operator-owned)

The operator owns all 1Password item reads and writes. Do not clone or bulk-copy a source item. Compare source fields against every target `.env.tpl` reference, then create the target item from only reviewed fields or reconcile an existing target field-by-field. Update each target `.env.tpl` reference to the intended target vault, item and field; matching labels alone do not establish that a reference points to the target item.

One operator owns a target item's creation or reconciliation at a time. Confirm the target item is absent immediately before creating it and that no other operator is creating or updating it. Afterward, verify the intended target item is unique and every target reference resolves to it. For an existing item, serialize field updates and verify the final item and all references after the complete reconciliation. If any step fails or is interrupted, keep consumers disabled and do not report the item reconciled until an operator completes a fresh comparison and read-back. Confirm reference resolution without printing values.

For each source value, record only its disposition: **shared and verified**, **target-specific and replaced**, **newly minted for target**, or **unresolved with owner**. Pipeline IDs, Entra object IDs, subscription/resource IDs and service endpoints need target-scope verification; app-issued credentials must be minted separately for the target, not copied and left in place. Retain unrelated extra fields unless their owner approves removal.

Item comparison and reconciliation are operator handoffs, not skill actions. The skill does not read, clone, edit or delete 1Password items itself.

### Intent-to-Flag Mapping

| Request | Flags | Effect |
| --- | --- | --- |
| Inspect the workload checkout | `--repo "$REPO" --env "$ENV"` | Human-readable metadata inventory |
| Prepare structured context | Add `--json` | Same inventory as JSON |
| See supported arguments | `--help` | Local help, no repository access |

## Output format

Return the blueprint path, selected baseline and differences, files changed or proposed, owning roots, validation evidence, and unresolved prerequisites. Use repository-relative paths in records; keep sensitive values in their authorized store.
