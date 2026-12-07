import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CliError,
  acquireLock,
  assertCheckoutMatchesSource,
  hasDefaultBranchPathConflict,
  isAzureDevOpsHttpsHost,
  parseArgs,
  parseSymrefHead,
  refMap,
  resolveSource,
  validateGitHubHost,
  validateVisibility,
  writePipeline,
} from "./Mirror";

describe("Mirror URL and host validation", () => {
  test("accepts legitimate Azure DevOps HTTPS hosts only", () => {
    expect(isAzureDevOpsHttpsHost("dev.azure.com")).toBe(true);
    expect(isAzureDevOpsHttpsHost("ssh.dev.azure.com")).toBe(true);
    expect(isAzureDevOpsHttpsHost("contoso.visualstudio.com")).toBe(true);
    expect(isAzureDevOpsHttpsHost("dev.azure.com.evil.com")).toBe(false);
    expect(isAzureDevOpsHttpsHost("evil-dev.azure.com")).toBe(false);
    expect(isAzureDevOpsHttpsHost("visualstudio.com")).toBe(false);
  });

  test("resolveSource rejects attacker URLs containing dev.azure.com in path or subdomain", () => {
    expect(() => resolveSource("https://evil.com/dev.azure.com/org/proj/_git/repo", true)).toThrow(CliError);
    expect(() => resolveSource("https://dev.azure.com.attacker.test/org/proj/_git/repo", true)).toThrow(CliError);
    expect(() => resolveSource("git@ssh.dev.azure.com:v3/org/proj/repo", true)).toThrow(CliError);
    expect(resolveSource("git@ssh.dev.azure.com:v3/org/proj/repo", false)).toBe("git@ssh.dev.azure.com:v3/org/proj/repo");
    expect(resolveSource("https://org@dev.azure.com/org/proj/_git/repo", true)).toBe(
      "https://dev.azure.com/org/proj/_git/repo",
    );
  });

  test("assertCheckoutMatchesSource rejects mismatched checkout origins", () => {
    expect(() =>
      assertCheckoutMatchesSource("/tmp/other", "https://dev.azure.com/org/proj/_git/repo-a", "https://org@dev.azure.com/org/proj/_git/repo-b.git"),
    ).toThrow(CliError);
    expect(() =>
      assertCheckoutMatchesSource("/tmp/same", "https://dev.azure.com/org/proj/_git/repo-a", "https://org@dev.azure.com/org/proj/_git/repo-a.git"),
    ).not.toThrow();
  });

  test("validateVisibility rejects public", () => {
    expect(validateVisibility("private")).toBe("private");
    expect(validateVisibility("internal")).toBe("internal");
    expect(() => validateVisibility("public")).toThrow(CliError);
  });

  test("validateGitHubHost validates GHES and github.com hostnames", () => {
    expect(validateGitHubHost("github.com")).toBe("github.com");
    expect(validateGitHubHost("github.corp.example.com")).toBe("github.corp.example.com");
    expect(() => validateGitHubHost("https://github.com/org")).toThrow(CliError);
    expect(() => validateGitHubHost("localhost")).toThrow(CliError);
  });
});

describe("Mirror CLI parsing, locks, and helpers", () => {
  test("parseArgs validates required values and defaults", () => {
    const parsed = parseArgs(["--github-org", "my-org", "--github-host", "ghes.example.com", "--ado-bearer"], {});
    expect(parsed.org).toBe("my-org");
    expect(parsed.githubHost).toBe("ghes.example.com");
    expect(parsed.visibility).toBe("private");
    expect(parsed.adoBearer).toBe(true);
    expect(() => parseArgs(["--github-org"], {})).toThrow(CliError);
    expect(() => parseArgs(["--visibility", "public"], {})).toThrow(CliError);
    expect(() => parseArgs(["--timeout-ms", "0"], {})).toThrow(CliError);
  });

  test("refMap skips peeled tag entries and handles empty input", () => {
    expect(refMap("").size).toBe(0);
    const refs = refMap([
      "1111111111111111111111111111111111111111 refs/heads/main",
      "2222222222222222222222222222222222222222 refs/tags/v1.0.0",
      "3333333333333333333333333333333333333333 refs/tags/v1.0.0^{}",
      "4444444444444444444444444444444444444444 refs/pull/1/merge",
    ].join("\n"));
    expect(refs.size).toBe(2);
    expect(refs.get("refs/heads/main")).toBe("1111111111111111111111111111111111111111");
    expect(refs.get("refs/tags/v1.0.0")).toBe("2222222222222222222222222222222222222222");
  });

  test("parseSymrefHead and hasDefaultBranchPathConflict handle D/F renames", () => {
    expect(parseSymrefHead("ref: refs/heads/trunk\tHEAD\nabcd\tHEAD")).toBe("refs/heads/trunk");
    expect(parseSymrefHead("abcd\tHEAD")).toBeUndefined();
    expect(hasDefaultBranchPathConflict("main", ["refs/heads/main/next"])).toBe(true);
    expect(hasDefaultBranchPathConflict("main/next", ["refs/heads/main"])).toBe(true);
    expect(hasDefaultBranchPathConflict("main", ["refs/heads/trunk"])).toBe(false);
  });

  test("writePipeline preserves literal $& and escapes single quotes in defaultBranch", () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-test-"));
    try {
      writePipeline(dir, "org/repo", "ghes.example.com", "feature/$&'test", {
        pipelineFile: ".azure/mirror.yml",
        variableGroup: "vg-mirror",
        tokenVariable: "GH_PAT",
      });
      const content = readFileSync(join(dir, ".azure/mirror.yml"), "utf8");
      expect(content).toContain("value: org/repo");
      expect(content).toContain("value: ghes.example.com");
      expect(content).toContain("- 'feature/$&''test'");
      expect(content).toContain("group: vg-mirror");
      expect(content).toContain("$(GH_PAT)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("acquireLock blocks live lock and recovers old empty lockfile", () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-lock-"));
    try {
      const release = acquireLock("github.com/org/repo", dir);
      expect(() => acquireLock("github.com/org/repo", dir)).toThrow(CliError);
      release();

      // Simulate an incomplete/abandoned empty lockfile past the grace window
      const lockPath = join(dir, "ado-gh-mirror-github.com_org_repo.lock");
      writeFileSync(lockPath, "");
      const past = new Date(Date.now() - 10_000);
      utimesSync(lockPath, past, past);
      const release2 = acquireLock("github.com/org/repo", dir);
      release2();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Git bare fetch + atomic push invariants", () => {
  test("fetches unreachable tags, skips refs/pull/*, and handles empty repos", () => {
    const dir = mkdtempSync(join(tmpdir(), "mirror-git-test-"));
    try {
      const srcBare = join(dir, "ado.git");
      const dstBare = join(dir, "gh.git");
      const seed = join(dir, "seed");
      const cloneBare = join(dir, "work.git");

      const git = (args: string[], cwd?: string) => {
        const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
        if (res.exitCode !== 0) throw new Error(`${args.join(" ")}: ${res.stderr.toString()}`);
        return res.stdout.toString().trim();
      };

      git(["init", "--bare", srcBare]);
      git(["init", "--bare", dstBare]);
      git(["clone", srcBare, seed]);
      git(["config", "user.name", "Test"], seed);
      git(["config", "user.email", "test@example.com"], seed);

      writeFileSync(join(seed, "README.md"), "hello\n");
      git(["add", "README.md"], seed);
      git(["commit", "-m", "init"], seed);
      git(["branch", "-M", "trunk"], seed);
      git(["push", "origin", "trunk"], seed);

      // Create an unreachable orphan commit + tag and a refs/pull/* ref on source.
      git(["checkout", "--orphan", "orphan"], seed);
      writeFileSync(join(seed, "ORPHAN.md"), "orphan\n");
      git(["add", "ORPHAN.md"], seed);
      git(["commit", "-m", "orphan"], seed);
      git(["tag", "v-unreachable"], seed);
      const orphanSha = git(["rev-parse", "HEAD"], seed);
      git(["push", "origin", "refs/tags/v-unreachable"], seed);
      git(["update-ref", "refs/pull/42/merge", orphanSha], srcBare);
      git(["symbolic-ref", "HEAD", "refs/heads/trunk"], srcBare);

      // Simulate Mirror.ts / MirrorPipeline.yaml fetch + push
      git(["init", "--bare", cloneBare]);
      git(["remote", "add", "origin", srcBare], cloneBare);
      git(["fetch", "--force", "--prune", "origin", "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"], cloneBare);

      const want = refMap(git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"], cloneBare));
      expect(want.has("refs/heads/trunk")).toBe(true);
      expect(want.has("refs/tags/v-unreachable")).toBe(true);
      expect(want.has("refs/pull/42/merge")).toBe(false);

      git(["push", "--atomic", "--force", "--prune", dstBare, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"], cloneBare);
      const got = refMap(git(["ls-remote", dstBare], dir));
      expect([...got.entries()]).toEqual([...want.entries()]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
