// Unit tests for the pure helpers in ship-lib.ts. Run: bun test (in the skill dir).
// These cover the parsing/derivation logic that has no side effects — git/network
// calls are intentionally out of scope here.

import { expect, test, describe } from "bun:test";
import {
  mentionsWorkItem,
  parseRelatedIds,
  githubOwnerRepo,
  parsePorcelainStatus,
  scopeAudit,
  defaultTagsFromTitle,
  parseTags,
  parseWorkItem,
  detectKind,
  adoParts,
  commitsAhead,
  patchesMissing,
  infraFiles,
  isK8sManifestContent,
  parsePorcelainZ,
  parseDiffNameStatusZ,
  validateTarget,
} from "./ship-lib.ts";

describe("infraFiles (infra review trigger)", () => {
  test("matches IaC, k8s/helm and GitOps paths", () => {
    const hits = [
      "envs/dev/main.tf", "envs/dev/terraform.tfvars", "envs/dev/prod.tfvars.json",
      "envs/dev/backend.tf.json", "backend.config.hcl", "infra/main.bicep", "infra/dev.bicepparam",
      "k8s/apps/web/deployment.yaml", "charts/api/templates/svc.yaml",
      "helm-charts/api/templates/svc.yaml", "helm-charts/api/templates/_helpers.tpl",
      "templates/_helpers.tpl", "overlays/prod/patch.yaml",
      "argocd/root.yaml", "argo-cd/apps/web.yaml", "flux-system/gotk-sync.yaml",
      "apps/web/values.prod.yaml", "base/kustomization.yaml", "chart/Chart.yaml",
      "deploy/my-application.yaml", "deploy/my-appproject.yaml", "deploy/secretproviderclass.yaml",
      "deploy/deployment.yaml", "deploy/service.yaml", "deploy/ingress.yaml",
      "deploy/networkpolicy.yaml", "deploy/externalsecret.yaml",
    ];
    expect(infraFiles(hits)).toEqual(hits);
  });
  test("ignores code and docs", () => {
    expect(infraFiles([
      "src/app.ts", "README.md", "skills/ship/SKILL.md",
      ".github/workflows/ci.yaml", "docs/values.md", "docs/deployment.md",
      "src/helm-client.ts", "config/microservices.yaml",
    ])).toEqual([]);
  });
  test("dedupes a path seen as committed and modified", () => {
    expect(infraFiles(["a/main.tf", "a/main.tf"])).toEqual(["a/main.tf"]);
  });
});

describe("isK8sManifestContent", () => {
  test("matches ordinary Kubernetes and ArgoCD Application YAML", () => {
    expect(isK8sManifestContent("apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: web\n")).toBe(true);
    expect(isK8sManifestContent("---\napiVersion: apps/v1\nkind: Deployment\n")).toBe(true);
    expect(isK8sManifestContent("{{- if .Values.enabled }}\napiVersion: v1\nkind: ConfigMap\n")).toBe(true);
  });
  test("ignores non-manifest YAML and comments", () => {
    expect(isK8sManifestContent("# apiVersion: v1\n# kind: Pod\nname: ci\non: push\n")).toBe(false);
    expect(isK8sManifestContent("services:\n  web:\n    image: nginx\n")).toBe(false);
  });
});

describe("parsePorcelainZ & parseDiffNameStatusZ (renames + commas)", () => {
  test("parsePorcelainZ keeps leading space on first line and captures rename source", () => {
    const res = parsePorcelainZ(" M first.txt\0R  docs/notes.txt\0infra/a,b.tf\0?? untracked,file.yaml\0");
    expect(res.status.staged).toEqual(["docs/notes.txt"]);
    expect(res.status.unstaged).toEqual(["first.txt"]);
    expect(res.status.untracked).toEqual(["untracked,file.yaml"]);
    expect(res.renamedFrom).toEqual(["infra/a,b.tf"]);
  });
  test("parseDiffNameStatusZ preserves both old and new paths on renames", () => {
    const out = parseDiffNameStatusZ("R100\0infra/old.tf\0docs/moved.txt\0M\0src/app.ts\0C100\0src/a.ts\0src/b.ts\0");
    expect(out).toEqual(["infra/old.tf", "docs/moved.txt", "src/app.ts", "src/b.ts"]);
  });
  test("validateTarget rejects option-like or refspec values", () => {
    expect(validateTarget("origin", "main")).toBeNull();
    expect(validateTarget("--upload-pack=x", "main")).not.toBeNull();
    expect(validateTarget("origin", "+main")).not.toBeNull();
    expect(validateTarget("origin", "a:b")).not.toBeNull();
  });
});

describe("patchesMissing (already-shipped guard)", () => {
  // Fake git: rev-parse succeeds for refs in `known`; cherry answers by head.
  const fake = (known: string[], cherry: Record<string, string>) => (_cmd: string, args: string[]) => {
    if (args[0] === "rev-parse") return known.includes(args[3]) ? "abc123" : "";
    if (args[0] === "cherry") return cherry[args[2]] ?? "";
    return "";
  };

  test("0 when every commit already landed under another hash", () => {
    expect(patchesMissing("origin", "main", "feat/x", fake(["origin/feat/x"], { "origin/feat/x": "- a1\n- b2" }))).toBe(0);
  });
  test("counts only the commits the target lacks", () => {
    expect(patchesMissing("origin", "main", "feat/x", fake(["origin/feat/x"], { "origin/feat/x": "- a1\n+ b2\n+ c3" }))).toBe(2);
  });
  test("falls back to the local branch before the first push", () => {
    expect(patchesMissing("origin", "main", "feat/x", fake(["feat/x"], { "feat/x": "+ a1" }))).toBe(1);
  });
  test("null when neither ref exists", () => {
    expect(patchesMissing("origin", "main", "feat/x", fake([], {}))).toBeNull();
  });
});

describe("commitsAhead (empty-PR guard)", () => {
  // A fake `git rev-list --count` keyed by the range it is asked for.
  const fake = (answers: Record<string, string>) => (_cmd: string, args: string[]) => answers[args[2]] ?? "";

  test("0 when the pushed branch sits at the target's tip (failed commit)", () => {
    expect(commitsAhead("origin", "main", "feat/x", fake({ "origin/main..origin/feat/x": "0" }))).toBe(0);
  });
  test("counts the commits the target lacks", () => {
    expect(commitsAhead("origin", "main", "feat/x", fake({ "origin/main..origin/feat/x": "3" }))).toBe(3);
  });
  test("falls back to the local branch when the remote-tracking ref is unknown", () => {
    expect(commitsAhead("origin", "main", "feat/x", fake({ "origin/main..feat/x": "1" }))).toBe(1);
  });
  test("null, never 0, when no comparison can run", () => {
    expect(commitsAhead("origin", "main", "feat/x", fake({}))).toBeNull();
  });
});

describe("parsePorcelainStatus", () => {
  test("empty tree", () => {
    expect(parsePorcelainStatus("")).toEqual({ staged: [], unstaged: [], untracked: [] });
  });

  test("staged only", () => {
    const s = parsePorcelainStatus("M  src/a.ts\nA  src/b.ts");
    expect(s.staged).toEqual(["src/a.ts", "src/b.ts"]);
    expect(s.unstaged).toEqual([]);
    expect(s.untracked).toEqual([]);
  });

  test("unstaged only", () => {
    const s = parsePorcelainStatus(" M src/a.ts");
    expect(s.staged).toEqual([]);
    expect(s.unstaged).toEqual(["src/a.ts"]);
  });

  test("untracked", () => {
    const s = parsePorcelainStatus("?? docs/index.md");
    expect(s.untracked).toEqual(["docs/index.md"]);
    expect(s.staged).toEqual([]);
    expect(s.unstaged).toEqual([]);
  });

  test("ignored entries are skipped", () => {
    const s = parsePorcelainStatus("!! node_modules/");
    expect(s).toEqual({ staged: [], unstaged: [], untracked: [] });
  });

  test("rename records the new path", () => {
    const s = parsePorcelainStatus("R  old.ts -> new.ts");
    expect(s.staged).toEqual(["new.ts"]);
  });

  test("modified in both index and worktree shows in both", () => {
    const s = parsePorcelainStatus("MM src/a.ts");
    expect(s.staged).toEqual(["src/a.ts"]);
    expect(s.unstaged).toEqual(["src/a.ts"]);
  });

  test("mixed tree", () => {
    const s = parsePorcelainStatus("M  staged.ts\n M unstaged.ts\n?? new.ts");
    expect(s.staged).toEqual(["staged.ts"]);
    expect(s.unstaged).toEqual(["unstaged.ts"]);
    expect(s.untracked).toEqual(["new.ts"]);
  });
});

describe("scopeAudit", () => {
  test("clean when only staged", () => {
    const a = scopeAudit("M  staged.ts");
    expect(a.ok).toBe(true);
    expect(a.warning).toBeUndefined();
  });

  test("clean on empty tree", () => {
    expect(scopeAudit("").ok).toBe(true);
  });

  test("not ok with unstaged, warning names the file", () => {
    const a = scopeAudit(" M docs/index.md");
    expect(a.ok).toBe(false);
    expect(a.warning).toContain("docs/index.md");
    expect(a.warning).toContain("not staged");
  });

  test("not ok with untracked, warning names the file", () => {
    const a = scopeAudit("?? new.ts");
    expect(a.ok).toBe(false);
    expect(a.warning).toContain("new.ts");
    expect(a.warning).toContain("untracked");
  });

  test("warning covers both unstaged and untracked", () => {
    const a = scopeAudit(" M a.ts\n?? b.ts");
    expect(a.ok).toBe(false);
    expect(a.warning).toContain("a.ts");
    expect(a.warning).toContain("b.ts");
  });
});

describe("defaultTagsFromTitle", () => {
  test("type + scope", () => {
    expect(defaultTagsFromTitle("docs(finops): OpenCost vs Infracost")).toEqual(["docs", "finops"]);
  });
  test("type only", () => {
    expect(defaultTagsFromTitle("fix: handle null token")).toEqual(["fix"]);
  });
  test("breaking-change bang is ignored for the tag", () => {
    expect(defaultTagsFromTitle("feat!: drop v1 API")).toEqual(["feat"]);
  });
  test("no conventional prefix falls back to needs-review", () => {
    expect(defaultTagsFromTitle("just some title")).toEqual(["needs-review"]);
  });
});

describe("parseTags", () => {
  test("splits CSV, trims, de-dupes, drops blanks", () => {
    expect(parseTags(["hotfix, do-not-merge", " hotfix ", ""])).toEqual(["hotfix", "do-not-merge"]);
  });
});

describe("parseWorkItem", () => {
  test("AB#1234", () => expect(parseWorkItem("AB#1234")).toBe("1234"));
  test("feature/837-foo", () => expect(parseWorkItem("feature/837-foo")).toBe("837"));
  test("no id", () => expect(parseWorkItem("main")).toBe(""));
});

describe("detectKind", () => {
  test("azure https", () => expect(detectKind("https://dev.azure.com/org/proj/_git/repo")).toBe("azure"));
  test("github ssh", () => expect(detectKind("git@github.com:user/repo.git")).toBe("github"));
  test("unknown", () => expect(detectKind("https://example.com/x.git")).toBe("unknown"));
});

describe("adoParts", () => {
  test("https dev.azure.com", () => {
    expect(adoParts("https://dev.azure.com/myorg/myproj/_git/myrepo")).toEqual({
      orgUrl: "https://dev.azure.com/myorg",
      project: "myproj",
      repo: "myrepo",
    });
  });
  test("non-azure url is null", () => {
    expect(adoParts("git@github.com:user/repo.git")).toBeNull();
  });
});

describe("githubOwnerRepo", () => {
  test("ssh github.com", () => {
    expect(githubOwnerRepo("git@github.com:user/repo.git")).toEqual({ owner: "user", repo: "repo" });
  });
  test("https github.com, no .git", () => {
    expect(githubOwnerRepo("https://github.com/user/repo")).toEqual({ owner: "user", repo: "repo" });
  });
  test("ssh host alias with github in the name (2026-10-07: PR 83 fell back to gh)", () => {
    expect(githubOwnerRepo("git@github-julianomb:julianobarbosa/.dotfiles.git")).toEqual({ owner: "julianobarbosa", repo: ".dotfiles" });
  });
  test("ssh:// form with alias", () => {
    expect(githubOwnerRepo("ssh://git@github.com-work/org/svc.git")).toEqual({ owner: "org", repo: "svc" });
  });
  test("non-github url is null", () => {
    expect(githubOwnerRepo("https://dev.azure.com/org/proj/_git/repo")).toBeNull();
  });
});

describe("parseRelatedIds", () => {
  test("CSV and repeated flags, deduped, AB#/# prefixes accepted", () => {
    expect(parseRelatedIds(["4242,1717", "AB#4242", " #77 "])).toEqual([4242, 1717, 77]);
    expect(parseRelatedIds([])).toEqual([]);
  });
  test("a non-numeric id throws instead of becoming a link", () => {
    expect(() => parseRelatedIds(["23a"])).toThrow("is not a work-item id");
    expect(() => parseRelatedIds(["0"])).toThrow();
  });
});

describe("mentionsWorkItem", () => {
  test("#id and AB#id are mentions", () => {
    expect(mentionsWorkItem("pending (AB#4242): x", 4242)).toBe(true);
    expect(mentionsWorkItem("see #4242.", 4242)).toBe(true);
    expect(mentionsWorkItem("#4242", 4242)).toBe(true);
  });
  test("a longer number, a bare number or a word-attached hash is not", () => {
    expect(mentionsWorkItem("#42420", 4242)).toBe(false);
    expect(mentionsWorkItem("issue 4242", 4242)).toBe(false);
    expect(mentionsWorkItem("x#4242", 4242)).toBe(false);
  });
});
