# Bootstrap and first-workload readiness

## Evidence contract

Each capability records the target, source/applied revision, observation time, relevant consumer/access context, sanitized evidence and verdict. **Declared** is a configuration fact; **applied** requires deployment evidence; **verified** requires the consumer outcome. Unknown is neither failure nor success. Not applicable requires a blueprint reason.

| Capability | Required proof | Misleading success signal |
| --- | --- | --- |
| Foundation and state | Owning root, existing nonempty backend or explicit first-write handoff, correct isolation and authorized access | Backend file exists; initialization was called read-only |
| Network and private DNS | Correct zone ownership/records/links, resolver path, connected peering and required bootstrap egress from the relevant networks | Resource exists or a laptop resolves a different name |
| API and human access | Private API reachable with the approved context; intended admin binding is effective | Control-plane Reader access or a downloaded kubeconfig |
| Node bootstrap | Ready nodes plus evidence that a new node can bootstrap when scale-up is part of the requirement | Quota, subnet capacity or autoscaler limits alone |
| Federation | Actual issuer/subject/audience match and successful token exchange for each consumer | Managed identity exists or a role assignment is declared |
| Registry transport | Approved PE connection, corresponding DNS and working authenticated access from each consumer | Anonymous registry challenge or a firewall IP allowlist |
| Registry artifacts | Required chart versions and image digests exist in the intended registry; consumers can pull them | Repository credentials exist |
| Hub chart credentials | Repository URL/project match, OCI/WIF configuration and repo-server identity path are effective | Spoke AcrPull grant or AppProject sourceRepos alone |
| GitOps registration | Unique intended registration, correct project/destination and successful first application comparison | A registration row exists; an unused cluster reads Unknown |
| Add-ons and CRDs | AKS add-on/operator is enabled and its live CRD is available before its consumers reconcile | Consumer YAML renders or its Application is present |
| Application/project contract | All rendered kinds and namespaces are permitted; workload children needed for operations are visible | Deployment is allowed while ConfigMap, Pod or ReplicaSet is omitted |
| Runtime and telemetry | Correct image/entrypoint, mounted config actually consumed, application readiness and required dependency/telemetry signals | Mount succeeds, controller is Healthy, or logs exist without expected signals |

## Cross-layer failure patterns

- **Helm registry 403:** distinguish identity/grant, repository credential URL/project, artifact presence, endpoint approval and transport. An endpoint service route can bypass a firewall route; inspect the real consumer path before changing permissions.
- **Federation failure:** a copied subject/issuer can disagree with the service connection that was actually created. Keep the relationship derived from current authoritative outputs.
- **Missing custom resource:** enablement of the operator/add-on and its CRD is a separate dependency from the GitOps consumer. Validate both sides, including what auto-sync will discover on merge.
- **Missing configuration resource:** compare rendered GroupKinds with the actual AppProject. Extend only the required permission scope through the approved change path.
- **Mounted but unused configuration:** verify the application's file/configuration provider, key names, entrypoint and reload behavior. A shell wrapper cannot be assumed to work in a distroless image. A .NET app needs its file provider configured before a setting can move from environment/configuration to CSI files.
- **Secret-policy mismatch:** preserve the consuming repository's file-only policy where required. Do not adopt a generic `secretObjects` or webhook-injected-ID example. API-only consumers such as Argo CD repository/cluster configuration require the repository's explicit exception mechanism, not a blanket exception.
- **Old pod after network repair:** startup-only downloads need evidence from a run after the change. Existing failure logs cannot establish whether the new network path works.
- **Partial bootstrap:** read current state and deployed prerequisites before preparing another stage. A guard refusal is a boundary to diagnose, not permission to weaken the guard.

## Optional exposure

Only when requested, include internal/public DNS ownership, application-specific TLS/CA requirements, ingress-class isolation, hub DNAT, origin authentication and access from the intended clients. Test which other hosts the shared socket serves. Delegate publication mechanics to the appropriate capability and retain this end-to-end acceptance requirement.

## Verification authority

Use the repository's approved read-only probes with explicit subscription/cluster context. A diagnostic pod, remote-command invocation that creates a pod, rollout restart, sync or permission write requires an operator action. Enumerate shared scopes and minimize outputs before authorized reads.

A verified report can consume already recorded operator evidence, provided its target, revision, time and context still match. No new node or workload is created merely to make this skill's acceptance report green.

## Public references

- [AKS private clusters](https://learn.microsoft.com/en-us/azure/aks/private-clusters): DNS reachability, private registry connectivity and private API limitations.
- [Key Vault CSI provider](https://learn.microsoft.com/en-us/azure/aks/csi-secrets-store-driver): mounting and rotation do not eliminate application reload requirements.
- [Argo CD declarative setup](https://argo-cd.readthedocs.io/en/stable/operator-manual/declarative-setup/): destinations, GroupKind filtering and credential scopes.

References checked 2026-11-30. Apply the consuming repository's stricter contracts and pinned-version documentation.
