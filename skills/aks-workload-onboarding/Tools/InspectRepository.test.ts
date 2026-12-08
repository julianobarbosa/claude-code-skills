import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectRepository } from "./InspectRepository";

const scratch: string[] = [];

function directory() {
  const path = mkdtempSync(join(tmpdir(), "aks-inventory-"));
  scratch.push(path);
  return path;
}

function put(root: string, path: string, content = "") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function repository() {
  const root = directory();
  execFileSync("git", ["init", "--quiet", root]);
  execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--allow-empty", "-m", "fixture"]);
  put(root, "terraform/environments/reference-dev/main.tf", "# source composition\n");
  return root;
}

afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

test("a greenfield target remains missing and no baseline or live readiness is inferred", () => {
  const root = repository();
  const result = inspectRepository(root, "payments-dev");
  expect(result.target.kind).toBe("missing");
  expect(result.candidates.map((candidate) => candidate.name)).toEqual(["reference-dev"]);
  expect(result.selectedBaseline).toBeNull();
  expect(result.liveState).toBe("not-queried");
  expect(result.repository.workingTreeStatus).toBe("not-inspected");
});

test("configuration, credential and state values never enter the inventory", () => {
  const root = repository();
  const marker = "SENSITIVE_CONFIGURATION_SENTINEL";
  for (const path of [".env", "terraform/environments/reference-dev/.env.tpl", "terraform/environments/reference-dev/main.tf", "terraform/environments/reference-dev/terraform.tfstate"]) {
    put(root, path, marker);
  }
  const result = inspectRepository(root, "reference-dev");
  expect(result.target.files[".env.tpl"]).toBe("file");
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(JSON.stringify(result)).not.toContain("terraform.tfstate");
  expect(JSON.stringify(result)).not.toContain(root);
});

test("symlinked environments and files are reported without inspecting their targets", () => {
  const root = repository();
  const outside = directory();
  put(outside, "main.tf", "private external content");
  symlinkSync(outside, join(root, "terraform/environments/external-dev"), "dir");
  symlinkSync(join(outside, "main.tf"), join(root, "terraform/environments/reference-dev/providers.tf"));
  const result = inspectRepository(root, "external-dev");
  expect(result.target.kind).toBe("symlink");
  expect(result.target.files["main.tf"]).toBe("symlink");
  expect(result.candidates.map((candidate) => candidate.name)).toEqual(["reference-dev"]);
  expect(result.candidates[0].files["providers.tf"]).toBe("symlink");
  expect(result.warnings).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain(outside);
});

test("an intermediate symlink cannot turn an unsupported checkout into an accepted layout", () => {
  const root = repository();
  const outside = directory();
  mkdirSync(join(outside, "environments"));
  rmSync(join(root, "terraform"), { recursive: true });
  symlinkSync(outside, join(root, "terraform"), "dir");
  expect(() => inspectRepository(root, "payments-dev")).toThrow("regular terraform/environments");
});

test("explicit scope rejects path traversal and repository subdirectories", () => {
  const root = repository();
  expect(() => inspectRepository(root, "../another-repo")).toThrow("Environment must");
  expect(() => inspectRepository(root, "payments-dev;echo")).toThrow("Environment must");
  expect(() => inspectRepository(join(root, "terraform"), "payments-dev")).toThrow("repository root");
});

test("CLI fails closed on missing or unknown arguments and help performs no inspection", () => {
  const tool = fileURLToPath(new URL("./InspectRepository.ts", import.meta.url));
  for (const args of [[], ["--repo", "/path/does-not-exist"], ["--apply"], ["--env", "a", "--env", "b"]]) {
    const result = Bun.spawnSync([process.execPath, tool, ...args]);
    expect(result.exitCode).toBe(2);
  }
  const help = Bun.spawnSync([process.execPath, tool, "--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout.toString()).toContain("not a readiness verdict");
});
