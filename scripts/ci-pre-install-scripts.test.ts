/**
 * Every script or test invoked by `.github/workflows/ci.yml` before
 * `Install dependencies` runs without `node_modules`, so its transitive import
 * graph may load only `node:*`, `bun:*`, and relative files.
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const CI_WORKFLOW_PATH = path.join(ROOT, ".github/workflows/ci.yml");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const transpiler = new Bun.Transpiler({ loader: "ts" });

const resolveRelativeImport = (
  fromFile: string,
  specifier: string,
): string | null => {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
};

const isInstallStep = (step: Record<string, unknown>): boolean => {
  const uses = typeof step["uses"] === "string" ? step["uses"] : "";
  const name = typeof step["name"] === "string" ? step["name"] : "";
  const run = typeof step["run"] === "string" ? step["run"] : "";
  return (
    uses.includes("/.github/actions/ci-install") ||
    /^Install\b.*\bdependencies\b/iu.test(name) ||
    /\bbun\s+install\b/u.test(run)
  );
};

const extractPreInstallBunTargets = (ciYaml: unknown): string[] => {
  if (!isRecord(ciYaml) || !isRecord(ciYaml["jobs"])) {
    throw new TypeError("Expected jobs map in .github/workflows/ci.yml");
  }
  const targets = new Set<string>();
  const bunScriptRe =
    /\bbun(?:\s+test)?(?:\s+--[\w-]+(?:=\S+)?)*\s+((?:scripts|packages|apps)\/[^\s"'`;&|)]+\.(?:ts|mts|js|mjs))\b/gu;

  for (const job of Object.values(ciYaml["jobs"])) {
    if (!isRecord(job) || !Array.isArray(job["steps"])) {
      continue;
    }
    for (const step of job["steps"]) {
      if (!isRecord(step)) {
        continue;
      }
      if (isInstallStep(step)) {
        break;
      }
      const run = typeof step["run"] === "string" ? step["run"] : "";
      if (run.length === 0) {
        continue;
      }
      for (const match of run.matchAll(bunScriptRe)) {
        const target = match[1];
        if (target !== undefined && existsSync(path.join(ROOT, target))) {
          targets.add(target);
        }
      }
    }
  }
  return [...targets].toSorted();
};

const findBarePackageImports = (entryRelativePath: string): string[] => {
  const violations: string[] = [];
  const visited = new Set<string>();
  const queue = [path.join(ROOT, entryRelativePath)];

  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || visited.has(file)) {
      continue;
    }
    visited.add(file);
    if (!/\.[cm]?[jt]sx?$/u.test(file)) {
      continue;
    }
    const source = readFileSync(file, "utf-8").replace(/^#!.*\n/u, "");
    const relFile = file.startsWith(`${ROOT}${path.sep}`)
      ? file.slice(ROOT.length + 1).replaceAll(path.sep, "/")
      : file;
    for (const imp of transpiler.scanImports(source)) {
      if (
        imp.kind === "import-statement" ||
        imp.kind === "dynamic-import" ||
        imp.kind === "require-call" ||
        imp.kind === "import-rule"
      ) {
        const spec = imp.path;
        if (spec.startsWith("node:") || spec.startsWith("bun:")) {
          continue;
        }
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const resolved = resolveRelativeImport(file, spec);
          if (resolved !== null) {
            queue.push(resolved);
          }
          continue;
        }
        violations.push(`${relFile} -> ${spec}`);
      }
    }
  }
  return violations;
};

test("CI scripts and tests run before Install dependencies import no node_modules packages", () => {
  const ciYaml = Bun.YAML.parse(readFileSync(CI_WORKFLOW_PATH, "utf-8"));
  const targets = extractPreInstallBunTargets(ciYaml);
  expect(targets).toContain("scripts/check-parser-versions.ts");
  expect(targets).toContain("scripts/check-parser-versions.test.ts");

  const allViolations: string[] = [];
  for (const target of targets) {
    for (const violation of findBarePackageImports(target)) {
      allViolations.push(`[${target}] ${violation}`);
    }
  }
  expect(allViolations).toEqual([]);
});
