import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import {
  isInstallSource,
  isTrackedLockfile,
} from "./check-standalone-lockfiles";
import { CLASSIFICATION_INPUT_GLOBS } from "./ci-job-classification/inputs";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readYaml = (file: string): unknown =>
  Bun.YAML.parse(readFileSync(new URL(file, import.meta.url), "utf-8"));

// An unknown command must receive an explicit policy decision before it can
// introduce compiler or repository-wide work into every push.
const assertLightweightPush = (config: unknown) => {
  expect(isRecord(config)).toBe(true);
  const push = isRecord(config) ? config["pre-push"] : undefined;
  expect(isRecord(config) ? config["extends"] : undefined).toBeUndefined();
  // Rename detection reads file contents, which a partial clone would fetch
  // one by one; without it the filter reads only trees.
  const pushFiles = "git diff --no-renames --name-only origin/main...HEAD";
  expect(push).toEqual({
    parallel: true,
    commands: {
      changeset: { run: "bun scripts/changeset-guard.ts" },
      typecheck: {
        run: "bun scripts/pre-push-typecheck.ts --base origin/main",
      },
      "migration-order": {
        files: pushFiles,
        glob: "{apps/api/drizzle/**,apps/api/src/lib/db/migration-alias-inventory.json,apps/api/src/lib/db/migration-ledger.ts,scripts/check-migration-order.ts}",
        run: "bun scripts/check-migration-order.ts origin/main",
      },
      secrets: { use_stdin: true, run: "bun run secrets:check:pushed" },
      // Reads one commit header per published commit; no compiler work.
      signatures: {
        use_stdin: true,
        run: "bash scripts/check-pushed-signatures.sh",
      },
      "ai-skills": {
        files: pushFiles,
        glob: "{.ai/**,.agents/skills/**,.claude/skills/**,.claude/commands/**,.gitmodules,.coderabbit.yaml,scripts/check-ai-skill-sync.sh,scripts/check-ai-skill-sources.sh,AGENTS.md,GEMINI.md,**/AGENTS.md,**/GEMINI.md}",
        run: "bash scripts/check-ai-skill-sources.sh",
      },
      lockfiles: {
        files: pushFiles,
        glob: "{bun.lock,bun.lockb,bunfig.toml,npm-shrinkwrap.json,package-lock.json,pnpm-lock.yaml,yarn.lock,**/bun.lock,**/bun.lockb,**/bunfig.toml,**/npm-shrinkwrap.json,**/package-lock.json,**/pnpm-lock.yaml,**/yarn.lock,package.json,lefthook.yml,*.sh,**/*.sh,.github/**,scripts/check-standalone-lockfiles.ts,scripts/check-stll-quarantine-excludes.ts,packages/scripts/src/**}",
        run: "bun run check:standalone-lockfiles",
      },
      "job-classification": {
        files: pushFiles,
        glob: `{${CLASSIFICATION_INPUT_GLOBS.join(",")}}`,
        run: "bash scripts/pre-push-job-classification.sh",
      },
    },
  });
};

test("every push limits compiler work to touched TypeScript packages", () => {
  assertLightweightPush(readYaml("../lefthook.yml"));
});

test.each([
  "bun scripts/typecheck-baseline.ts --check-delta base.json",
  "bun run typecheck",
  "bun run lint",
  "bun run verify",
])("adding %s to pre-push violates its lightweight policy", (run) => {
  const config = readYaml("../lefthook.yml");
  if (!isRecord(config) || !isRecord(config["pre-push"])) {
    throw new TypeError("Expected pre-push configuration");
  }
  const push = config["pre-push"];
  if (!isRecord(push["commands"])) {
    throw new TypeError("Expected pre-push commands");
  }
  push["commands"]["heavy"] = { run };
  expect(() => assertLightweightPush(config)).toThrow("toEqual");
});

test.each([
  { key: "scripts", value: { "heavy.sh": { runner: "bash" } } },
  { key: "jobs", value: [{ name: "heavy", run: "bun run typecheck" }] },
])("adding pre-push $key violates its lightweight policy", ({ key, value }) => {
  const config = readYaml("../lefthook.yml");
  if (!isRecord(config) || !isRecord(config["pre-push"])) {
    throw new TypeError("Expected pre-push configuration");
  }
  config["pre-push"][key] = value;
  expect(() => assertLightweightPush(config)).toThrow("toEqual");
});

const runCommands = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(runCommands);
  }
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, nested]) =>
    key === "run" && typeof nested === "string"
      ? [nested]
      : runCommands(nested),
  );
};

test("CI retains full merge-base typecheck measurements and runs the push policy guard", () => {
  const commands = runCommands(readYaml("../.github/workflows/ci.yml"));
  expect(
    commands.some((run) => run.includes("scripts/prepare-typecheck-base.sh")),
  ).toBe(true);
  expect(
    readFileSync(
      new URL("prepare-typecheck-base.sh", import.meta.url),
      "utf-8",
    ),
  ).toContain("bun scripts/typecheck-baseline.ts --measure");
  expect(
    commands.some((run) =>
      run.includes(
        'bun scripts/typecheck-baseline.ts --check-delta "$RUNNER_TEMP/typecheck-base.json"',
      ),
    ),
  ).toBe(true);
  expect(
    commands.some((run) => run.includes("scripts/pre-push-policy.test.ts")),
  ).toBe(true);
});

test("the lockfile hook runs for every kind of file its check reads", () => {
  const config = readYaml("../lefthook.yml");
  const push = isRecord(config) ? config["pre-push"] : undefined;
  const commands = isRecord(push) ? push["commands"] : undefined;
  const lockfiles = isRecord(commands) ? commands["lockfiles"] : undefined;
  const pattern = isRecord(lockfiles) ? lockfiles["glob"] : undefined;
  if (typeof pattern !== "string") {
    throw new TypeError("The lockfiles hook has no glob");
  }
  const glob = new Bun.Glob(pattern);
  const names = [
    "bun.lock",
    "bun.lockb",
    "npm-shrinkwrap.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "setup.sh",
  ];
  const read = [
    ...names.flatMap((name) => [name, `tools/nested/${name}`]),
    "package.json",
    "lefthook.yml",
    ".github/dependabot.yml",
    ".github/workflows/ci.yml",
  ];
  for (const file of read) {
    expect(isTrackedLockfile(file) || isInstallSource(file), file).toBe(true);
    expect(glob.match(file), file).toBe(true);
  }
  for (const file of ["bunfig.toml", "tools/nested/bunfig.toml"]) {
    expect(glob.match(file), file).toBe(true);
  }
  expect(glob.match("docs/note.md")).toBe(false);
});

test("hooks skip Git LFS only while no attribute sends files through it", () => {
  const config = readYaml("../lefthook.yml");
  expect(isRecord(config) ? config["skip_lfs"] : undefined).toBe(true);
  const root = path.resolve(import.meta.dirname, "..");
  const attributeFiles = trackedPaths(root).filter(
    (file) => path.basename(file) === ".gitattributes",
  );
  expect(attributeFiles).toContain(".gitattributes");
  for (const file of attributeFiles) {
    expect(readFileSync(path.join(root, file), "utf-8"), file).not.toMatch(
      /\b(?:filter|diff|merge)=lfs\b/u,
    );
  }
});
