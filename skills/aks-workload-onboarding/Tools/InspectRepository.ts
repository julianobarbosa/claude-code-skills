#!/usr/bin/env bun
/** Read-only path inventory. No configuration contents, Azure calls or repository scripts. */
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

type Kind = "file" | "directory" | "missing" | "symlink" | "other" | "unreadable";

const ENVIRONMENT_FILES = [
  "main.tf", "variables.tf", "providers.tf", "backend.config.hcl",
  "common.auto.tfvars", "inputs.csv", ".env.tpl", "wif-identity.tf",
  "portal-registration.tf", "portal-repo-server-acr-pull.tf", "ado-agent.tf",
] as const;

const SOURCE_PATHS = [
  "AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md", "docs/adr",
  "terraform/environments/NEW_ENVIRONMENT_QUESTIONNAIRE.md",
  "terraform/environments/NEW_ENVIRONMENT_INPUTS.csv",
  "terraform/justfile", "terraform/modules", "terraform/platform-handoff",
  "k8s/apps", "k8s/charts", "k8s/clusters", "scripts", "skills",
] as const;

function validateEnvironment(environment: string): void {
  if (environment.length > 63 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(environment)) {
    throw new Error("Environment must be 1-63 lowercase letters/digits separated by single hyphens.");
  }
}

/** Check every component so an intermediate symlink is never traversed. */
function kind(root: string, relativePath: string): Kind {
  let current = root;
  const parts = relativePath.split("/");
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part || part === "." || part === "..") throw new Error("Invalid relative inventory path.");
    current = join(current, part);
    try {
      const entry = lstatSync(current);
      if (entry.isSymbolicLink()) return "symlink";
      if (index < parts.length - 1) {
        if (!entry.isDirectory()) return "other";
      } else {
        if (entry.isDirectory()) return "directory";
        if (entry.isFile()) return "file";
        return "other";
      }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
    }
  }
  return "other";
}

function git(root: string, args: string[]): string {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).trim();
  } catch {
    // Raw Git errors may contain private paths or repository configuration.
    throw new Error("Local Git metadata is unavailable; provide an initialized workload checkout.");
  }
}

function environmentEntry(root: string, name: string) {
  const path = `terraform/environments/${name}`;
  return {
    name,
    path,
    kind: kind(root, path),
    files: Object.fromEntries(ENVIRONMENT_FILES.map((file) => [file, kind(root, `${path}/${file}`)])),
    gitops: { path: `k8s/apps/${name}`, kind: kind(root, `k8s/apps/${name}`) },
  };
}

export function inspectRepository(repository: string, environment: string) {
  validateEnvironment(environment);
  let root: string;
  try {
    root = realpathSync(resolve(repository));
  } catch {
    throw new Error("Repository directory is not accessible.");
  }
  if (realpathSync(git(root, ["rev-parse", "--show-toplevel"])) !== root) {
    throw new Error("Pass the workload repository root, not a subdirectory.");
  }
  const environments = "terraform/environments";
  if (kind(root, environments) !== "directory") {
    throw new Error("Expected a regular terraform/environments directory; map other layouts explicitly.");
  }
  const warnings: string[] = [];
  const names = readdirSync(join(root, environments), { withFileTypes: true })
    .filter((entry) => {
      if (entry.name.startsWith(".")) return false;
      if (entry.isSymbolicLink()) warnings.push(`Skipped symlink: ${environments}/${entry.name}`);
      return entry.isDirectory() && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name);
    })
    .map((entry) => entry.name)
    .sort();
  const candidates = names
    .filter((name) => kind(root, `${environments}/${name}/main.tf`) === "file")
    .map((name) => environmentEntry(root, name));
  return {
    schemaVersion: 1,
    repository: {
      revision: git(root, ["rev-parse", "HEAD"]),
      workingTreeStatus: "not-inspected",
    },
    target: environmentEntry(root, environment),
    selectedBaseline: null,
    candidates,
    sources: Object.fromEntries(SOURCE_PATHS.map((path) => [path, kind(root, path)])),
    liveState: "not-queried",
    warnings,
    limitations: [
      "Filesystem/Git metadata only; no file contents, credentials, Terraform state or cloud APIs were read.",
      "Candidates are source directories, not approved baselines or confirmed Azure deployments.",
      "Choose the baseline from current repository instructions, source contents and authorized evidence.",
    ],
  };
}

const HELP = `Read-only AKS repository inventory
Usage: bun InspectRepository.ts --repo <checkout-root> --env <target-env> [--json]
       bun InspectRepository.ts --help
Exit 0: inventory produced (not a readiness verdict); 1: inspection failed; 2: invalid arguments.
`;

function parseArgs(args: string[]): { repository: string; environment: string; json: boolean } {
  const values = new Map<string, string>();
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--json" && !json) { json = true; continue; }
    if ((flag !== "--repo" && flag !== "--env") || values.has(flag)) {
      throw new Error("Unknown or duplicate argument.");
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error("A required argument value is missing.");
    values.set(flag, value);
  }
  const repository = values.get("--repo");
  const environment = values.get("--env");
  if (!repository || !environment) throw new Error("Both --repo and --env are required.");
  validateEnvironment(environment);
  return { repository, environment, json };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(HELP);
  } else {
    let options: ReturnType<typeof parseArgs>;
    try {
      options = parseArgs(args);
    } catch (error) {
      console.error((error as Error).message);
      process.stderr.write(HELP);
      process.exit(2);
    }
    try {
      const inventory = inspectRepository(options.repository, options.environment);
      if (options.json) console.log(JSON.stringify(inventory, null, 2));
      else {
        console.log(`Target directory: ${inventory.target.path} (${inventory.target.kind})`);
        console.log(`Source revision: ${inventory.repository.revision}; working-tree changes: not inspected`);
        console.log(`Candidate source roots: ${inventory.candidates.map((item) => item.name).join(", ") || "none"}`);
        console.log("Baseline: not selected. Live state: not queried.");
        for (const warning of inventory.warnings) console.log(warning);
      }
    } catch (error) {
      console.error((error as Error).message);
      process.exitCode = 1;
    }
  }
}
