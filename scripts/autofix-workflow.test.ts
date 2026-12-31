import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import portablePath from "../packages/portable-path/package.json" with { type: "json" };
import { repoRelativePath } from "../packages/portable-path/src/index";
import {
  GIT_LIST_FILES,
  trackedPaths,
} from "../packages/scripts/src/git-tracked-paths.ts";
import textNormalize from "../packages/text-normalize/package.json" with { type: "json" };
import { SAFE_AUTOFIX_RULES, safeAutofixRuleArgs } from "./autofix-safe-rules";
import { requiresTauriAlignment } from "./check-tauri-package-alignment";
import {
  CargoWasmError,
  cargoWasmGenerators,
  generatorsById,
  placeCargoWasm,
  selectCargoWasm,
  selectionOutputs,
} from "./dependabot-cargo-wasm";
import {
  CI_GENERATION_COMMANDS,
  type Generator,
  GENERATORS,
  generatorsForFiles,
  orderGenerators,
} from "./generated-files";
import { SCRIPT_TEST_TIMEOUT_MS } from "./script-test-timeout";
import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const WORKFLOW_URL = new URL(
  "../.github/workflows/autofix.yml",
  import.meta.url,
);
const CI_WORKFLOW_URL = new URL("../.github/workflows/ci.yml", import.meta.url);
const HELPER_URL = new URL("dependabot-changeset.ts", import.meta.url);
const HELPER_TEST_URL = new URL(
  "dependabot-changeset.test.ts",
  import.meta.url,
);
const CHANGESET_GUARD_URL = new URL("changeset-guard.ts", import.meta.url);
const RESOLUTION_SCRIPTS = [
  "scripts/check-resolution-ranges.ts",
  "scripts/check-resolutions-only-change.ts",
  "scripts/fix-resolution-ranges.ts",
  "scripts/json-text-edit.ts",
  "scripts/resolution-ranges.ts",
] as const;
const PATCH_SCRIPTS = [
  "scripts/check-patched-dependencies.ts",
  "scripts/fix-patched-dependencies.ts",
] as const;
const RESOLUTION_SOURCE_URLS = RESOLUTION_SCRIPTS.map(
  (script) => new URL(script.replace("scripts/", ""), import.meta.url),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// This test runs before the dependency install, so it narrows the workflow by
// hand instead of with a schema library. Undefined means no path filter.
const autofixTriggerPaths = (): string[] | undefined => {
  const workflow: unknown = Bun.YAML.parse(readFileSync(WORKFLOW_URL, "utf-8"));
  const on = isRecord(workflow) ? workflow["on"] : undefined;
  const pullRequest = isRecord(on) ? on["pull_request"] : undefined;
  if (!isRecord(pullRequest)) {
    throw new TypeError("autofix must trigger on pull_request");
  }
  expect(pullRequest["paths-ignore"]).toBeUndefined();
  const paths: unknown = pullRequest["paths"];
  if (paths === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(paths) ||
    !paths.every((entry): entry is string => typeof entry === "string")
  ) {
    throw new TypeError("autofix pull_request paths must be strings");
  }
  return paths;
};

// Workflow files are never format or lint targets, so only a workflow that a
// generator or the Tauri alignment reads (or this workflow) can need autofix.
// When every workflow is read, the trigger filters nothing.
test("the PR trigger drops exactly the workflow files autofix never reads", () => {
  const all = readdirSync(new URL("../.github/workflows", import.meta.url))
    .map((name) => `.github/workflows/${name}`)
    .toSorted();
  const workflows = all.filter(
    (file) =>
      file === ".github/workflows/autofix.yml" ||
      generatorsForFiles([file]).length > 0 ||
      requiresTauriAlignment([file]),
  );
  expect(workflows).toContain(".github/workflows/ci.yml");
  expect(autofixTriggerPaths()).toEqual(
    workflows.length === all.length
      ? undefined
      : ["**", "!.github/workflows/**", ...workflows],
  );
});

// Its outputs live under .github/, which the autofix action may not modify,
// so no edit selects the classification decision pruning as an autofix.
test("no edit selects the classification decision pruning as an autofix", () => {
  for (const file of [
    ".github/workflows/deploy-staging.yml",
    ".github/actions/ci-install/action.yml",
    ".github/ci-job-classification-decisions/**",
    "scripts/ci-job-classification/yaml.ts",
  ]) {
    expect(
      generatorsForFiles([file]).map(({ id }) => id),
      file,
    ).not.toContain("ci-job-classification-decisions");
  }
});

test("the bridge guard uses the merge-group base in merge queue runs", async () => {
  const workflow: unknown = Bun.YAML.parse(
    await Bun.file(CI_WORKFLOW_URL).text(),
  );
  const guard = namedCiStep(workflow, "Bridge-version guard");

  // The root-check plan selects the guard for pull requests and merge groups;
  // the step adds no event gate of its own.
  expect(guard["if"]).toContain("'ci-checks-rest/Bridge-version guard'");
  expect(guard["if"]).not.toContain("github.event_name");
  expect(guard["env"]).toMatchObject({
    BRIDGE_BASE_SHA: `\${{ github.event_name == 'merge_group' && needs.ci-plan.outputs.target_base_sha || '' }}`,
  });
});

const namedCiStep = (workflow: unknown, name: string) => {
  if (!isRecord(workflow)) {
    throw new TypeError("CI workflow must declare jobs");
  }
  const jobs = workflow["jobs"];
  if (!isRecord(jobs)) {
    throw new TypeError("CI workflow must declare jobs");
  }
  const steps = Object.keys(jobs).flatMap((jobId) => {
    const job = jobs[jobId];
    if (!isRecord(job) || !Array.isArray(job["steps"])) {
      return [];
    }
    const jobSteps = workflowJobSteps(workflow, jobId);
    return jobSteps.some((step) => step["name"] === name)
      ? [workflowStepByName(jobSteps, name)]
      : [];
  });
  const step = workflowStepByName(steps.slice(0, 1), name);
  // The same anchored guard runs in mutually exclusive event carriers.
  for (const match of steps.slice(1)) {
    expect(match).toEqual(step);
  }
  return step;
};

describe("Dependabot Bun autofix boundary", () => {
  test("keeps the runner read-only and hands off only verified autofixes", async () => {
    const workflow = await Bun.file(WORKFLOW_URL).text();
    const restrictionStep = workflow.indexOf(
      "- name: Restrict generated changes",
    );
    const trustedSourcesStep = workflow.indexOf(
      "- name: Verify trusted autofix sources",
    );
    const pushStep = workflow.indexOf("- name: Push autofixes");

    expect(workflow).toContain(
      "name: autofix.ci # autofix.ci uses this exact name as a security boundary",
    );
    expect(workflow).toContain("permissions:\n  contents: read");
    expect(workflow).not.toContain("contents: write");
    expect(workflow).not.toContain("secrets.");

    expect(workflow).toContain("github.actor != 'autofix-ci[bot]'");
    expect(workflow).toContain(
      "github.event.pull_request.user.login == 'dependabot[bot]'",
    );
    expect(workflow).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(workflow).toContain(
      "startsWith(github.event.pull_request.head.ref, 'dependabot/bun/')",
    );
    expect(workflow).toContain(
      `ref: \${{ github.event.pull_request.head.sha }}`,
    );
    expect(workflow).toContain("persist-credentials: false");

    expect(workflow).toContain(
      "bun --no-env-file dedupe --lockfile-only --ignore-scripts",
    );
    expect(workflow).toContain(
      `git diff --name-only "$HEAD_SHA" -- . ':(exclude)bun.lock' ':(exclude)package.json' ":(exclude)$DEPENDABOT_CHANGESET_PATH"`,
    );
    expect(workflow).toContain(
      `git ${GIT_LIST_FILES} --others --exclude-standard -- . ":(exclude)$DEPENDABOT_CHANGESET_PATH"`,
    );
    expect(restrictionStep).toBeGreaterThanOrEqual(0);
    expect(trustedSourcesStep).toBeGreaterThanOrEqual(0);
    expect(restrictionStep).toBeGreaterThan(trustedSourcesStep);
    expect(pushStep).toBeGreaterThan(restrictionStep);
    expect(workflow).toContain(
      "autofix-ci/action@c5b2d67aa2274e7b5a18224e8171550871fc7e4a # v1.3.4",
    );
    expect(workflow).toContain("- name: Verify trusted autofix sources");
    expect(workflow).toContain(`git diff --quiet "$BASE_SHA" "$HEAD_SHA" --`);
    expect(workflow).toContain(
      `if [[ "$(git rev-parse HEAD)" != "$HEAD_SHA" ]]; then`,
    );
    expect(workflow).toContain(
      "bun --no-install --no-env-file scripts/dependabot-changeset.ts",
    );

    const helperTest = await Bun.file(HELPER_TEST_URL).text();
    const externalTestImports = [...helperTest.matchAll(/from "([^"]+)"/gu)]
      .flatMap((match) => {
        const specifier = match.at(1);
        return specifier === undefined ? [] : [specifier];
      })
      .filter(
        (specifier) =>
          specifier !== "bun:test" &&
          !specifier.startsWith("node:") &&
          !specifier.startsWith("."),
      );
    expect(externalTestImports).toEqual([]);

    const sources = await Promise.all(
      [HELPER_URL, CHANGESET_GUARD_URL, ...RESOLUTION_SOURCE_URLS].map(
        async (url) => await Bun.file(url).text(),
      ),
    );
    // The job never installs, so every script it runs must resolve without
    // node_modules.
    for (const source of sources) {
      expect(source).not.toContain('from "better-result"');
    }
  });

  test("repairs a resolution pin that a bump pushed below its dependents' floor", async () => {
    const workflow = await Bun.file(WORKFLOW_URL).text();
    const trustedSourcesStep = workflow.indexOf(
      "- name: Verify trusted autofix sources",
    );
    const fixStep = workflow.indexOf(
      "- name: Raise resolutions to their dependents' floors",
    );
    const guardStep = workflow.indexOf("- name: Resolution range guard");
    const restrictionStep = workflow.indexOf(
      "- name: Restrict generated changes",
    );

    // The fixer runs only after its own sources are verified against the base,
    // so a Dependabot PR cannot smuggle in a modified fixer.
    for (const script of RESOLUTION_SCRIPTS) {
      expect(workflow.indexOf(script)).toBeGreaterThan(trustedSourcesStep);
      expect(workflow.indexOf(script)).toBeLessThan(fixStep);
    }
    expect(fixStep).toBeGreaterThan(trustedSourcesStep);
    expect(guardStep).toBeGreaterThan(fixStep);
    expect(restrictionStep).toBeGreaterThan(guardStep);

    expect(workflow).toContain(
      "bun --no-install --no-env-file scripts/fix-resolution-ranges.ts",
    );
    expect(workflow).toContain("--max-passes 4");
    // The lockfile refresh between passes lives in the fixer, which the
    // trusted-sources step pins to the base revision.
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- tests of the fixer replace its install; the real one asks the package registry
    const fixer = await Bun.file(
      new URL("fix-resolution-ranges.ts", import.meta.url),
    ).text();
    expect(fixer).toContain(`"install", "--lockfile-only", "--ignore-scripts"`);
    expect(workflow).toContain(
      "bun --no-install --no-env-file scripts/check-resolution-ranges.ts",
    );
    expect(workflow).toContain(
      `bun --no-install --no-env-file scripts/check-resolutions-only-change.ts --ref "$HEAD_SHA"`,
    );
    expect(workflow).toContain("git diff --check -- bun.lock package.json");
  });

  test("carries a patched dependency's patch to its bumped version inside the boundary", async () => {
    const workflow = await Bun.file(WORKFLOW_URL).text();
    const trustedSourcesStep = workflow.indexOf(
      "- name: Verify trusted autofix sources",
    );
    const patchStep = workflow.indexOf(
      "- name: Carry dependency patches to bumped versions",
    );
    const restrictionStep = workflow.indexOf(
      "- name: Restrict generated changes",
    );

    for (const script of PATCH_SCRIPTS) {
      expect(workflow.indexOf(script)).toBeGreaterThan(trustedSourcesStep);
      expect(workflow.indexOf(script)).toBeLessThan(patchStep);
    }
    expect(patchStep).toBeGreaterThan(trustedSourcesStep);
    expect(restrictionStep).toBeGreaterThan(patchStep);

    const step = workflow.slice(patchStep, restrictionStep);
    expect(step).toContain("id: patches");
    // The scratch installs fetch from the registry.
    expect(step).toContain("timeout-minutes: 5");
    expect(step).toContain(
      "bun --no-install --no-env-file scripts/fix-patched-dependencies.ts",
    );
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- tests of the fixer replace its installs; the real ones ask the package registry
    const fixer = await Bun.file(
      new URL("fix-patched-dependencies.ts", import.meta.url),
    ).text();
    expect(fixer).toContain(`"--ignore-scripts"`);
    expect(fixer).toContain(`"install", "--lockfile-only", "--ignore-scripts"`);

    // Only the patch files the fixer reports may change, and the manifest
    // boundary ties them to the moved keys.
    const restriction = workflow.slice(restrictionStep);
    expect(restriction).toContain(
      `PATCHES_ALLOWED: \${{ steps.patches.outputs.allowed }}`,
    );
    expect(restriction).toContain(
      'patch_excludes+=(":(exclude,literal)$path")',
    );
    expect(restriction).toContain(
      `":(exclude)$DEPENDABOT_CHANGESET_PATH" "\${tauri_excludes[@]}" "\${patch_excludes[@]}" "\${wasm_excludes[@]}")"`,
    );
    expect(restriction).toContain(
      `git ${GIT_LIST_FILES} --others --exclude-standard -- . ":(exclude)$DEPENDABOT_CHANGESET_PATH" "\${patch_excludes[@]}" "\${wasm_excludes[@]}")"`,
    );

    for (const url of PATCH_SCRIPTS.map(
      (script) => new URL(script.replace("scripts/", ""), import.meta.url),
    )) {
      expect(await Bun.file(url).text()).not.toContain('from "better-result"');
    }
  });

  test("adds a deterministic changeset for published dependency updates and verifies it before pushing", async () => {
    const workflow = await Bun.file(WORKFLOW_URL).text();
    const changesetStep = workflow.indexOf(
      "- name: Add missing Dependabot changeset",
    );
    const restrictionStep = workflow.indexOf(
      "- name: Restrict generated changes",
    );
    const pushStep = workflow.indexOf("- name: Push autofixes");
    const writeCall = `bun --no-install --no-env-file scripts/dependabot-changeset.ts
          --base "$BASE_SHA" --head "$HEAD_SHA" --output "$DEPENDABOT_CHANGESET_PATH"`;
    const checkCall = `bun --no-install --no-env-file scripts/dependabot-changeset.ts \\
            --base "$BASE_SHA" --head "$HEAD_SHA" --output "$DEPENDABOT_CHANGESET_PATH" --check`;

    // No path filter, or one that keeps every non-workflow file, so a
    // package.json-only bump still runs; the Dependabot job scopes itself by
    // head ref.
    const paths = autofixTriggerPaths();
    if (paths !== undefined) {
      expect(paths.slice(0, 2)).toEqual(["**", "!.github/workflows/**"]);
    }
    expect(workflow).toContain(
      `DEPENDABOT_CHANGESET_PATH: .changeset/dependabot-dependencies-\${{ github.event.pull_request.number }}.md`,
    );
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).toContain(writeCall);
    expect(workflow).toContain(checkCall);
    expect(workflow).toContain(`":(exclude)$DEPENDABOT_CHANGESET_PATH"`);
    expect(changesetStep).toBeGreaterThanOrEqual(0);
    expect(workflow.indexOf(writeCall)).toBeGreaterThan(changesetStep);
    expect(workflow.indexOf(writeCall)).toBeLessThan(restrictionStep);
    expect(workflow.indexOf(checkCall)).toBeGreaterThan(restrictionStep);
    expect(workflow.indexOf(checkCall)).toBeLessThan(pushStep);
    expect(restrictionStep).toBeGreaterThan(changesetStep);
    expect(pushStep).toBeGreaterThan(restrictionStep);
  });
});

// Every module a script loads at run time, from Bun's own import scan:
// static, side-effect, re-export and literal dynamic imports. A call it
// cannot follow (a computed import or a require) and undeclared
// package imports fail, so no loaded module goes unlisted. A shell script
// contributes every repository script its code names (as `scripts/x.sh`, or
// as a sibling such as `$(dirname "${BASH_SOURCE[0]}")/x.sh`).
const transpiler = new Bun.Transpiler({ loader: "ts" });
const importClosure = (
  entry: string,
  root = path.resolve(import.meta.dir, ".."),
  packages = new Map<string, string | null>(),
) => {
  const canonicalRoot = realpathSync(root);
  const seen = new Set<string>();
  const pending: string[] = [entry];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    if (file.endsWith(".sh")) {
      // Comments may name scripts the file never runs.
      const shell = readFileSync(path.join(root, file), "utf-8")
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      for (const [named] of shell.matchAll(/[\w./-]+\.(?:sh|ts)\b/gu)) {
        // The path as written, then relative to the script, then a sibling.
        const candidates: string[] = [
          named,
          path.join(path.dirname(file), named),
          path.join(path.dirname(file), path.basename(named)),
        ];
        for (const candidate of candidates) {
          if (candidate !== file && existsSync(path.join(root, candidate))) {
            pending.push(path.normalize(candidate));
            break;
          }
        }
      }
      continue;
    }
    if (!file.endsWith(".ts")) {
      continue;
    }
    const text = readFileSync(path.join(root, file), "utf-8");
    const { imports } = transpiler.scan(text);
    const calls = [...text.matchAll(/\b(?:import|require)\s*\(/gu)].length;
    const followed = imports.filter(
      ({ kind }) => kind === "dynamic-import",
    ).length;
    if (calls !== followed) {
      throw new TypeError(
        `${file} loads ${calls - followed} module(s) the closure cannot follow`,
      );
    }
    for (const { path: specifier } of imports) {
      if (/^(?:node|bun):/u.test(specifier)) {
        continue;
      }
      const dependency = packages.get(specifier);
      if (dependency !== undefined) {
        if (dependency !== null) {
          pending.push(dependency);
        }
        continue;
      }
      if (!/^\.{1,2}\//u.test(specifier)) {
        throw new TypeError(
          `${file} imports ${specifier}, outside the repository`,
        );
      }
      const resolved = Bun.resolveSync(
        specifier,
        path.join(canonicalRoot, path.dirname(file)),
      );
      pending.push(repoRelativePath(canonicalRoot, resolved));
    }
  }
  return [...seen].toSorted();
};

describe("Dependabot image autofix boundary", () => {
  const JOB = "dependabot-docker-autofix";
  const INVENTORY = "scripts/ci-service-images.json";
  const workflow = (): unknown =>
    Bun.YAML.parse(readFileSync(WORKFLOW_URL, "utf-8"));
  const job = (id: string) => {
    const jobs = (() => {
      const parsed = workflow();
      return isRecord(parsed) ? parsed["jobs"] : undefined;
    })();
    const definition = isRecord(jobs) ? jobs[id] : undefined;
    if (!isRecord(definition)) {
      throw new TypeError(`autofix must declare ${id}`);
    }
    return definition;
  };
  const steps = () => workflowJobSteps(workflow(), JOB);
  const stepIndex = (name: string) => {
    const all = steps();
    return all.indexOf(workflowStepByName(all, name));
  };
  const runOf = (name: string) => {
    const run = workflowStepByName(steps(), name)["run"];
    if (typeof run !== "string") {
      throw new TypeError(`${name} must run a command`);
    }
    return run;
  };

  test("the import closure follows every import form and refuses what it cannot follow", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autofix-import-closure-"));
    try {
      const files: Record<string, string> = {
        "entry.ts": [
          'import { a } from "./static";',
          'import "./side-effect";',
          'export { b } from "./re-export";',
          'export * from "./star";',
          'import data from "./data.json" with { type: "json" };',
          'import type { T } from "./type-only";',
          'import path from "node:path";',
          'const lazy = await import("./dynamic");',
          "console.log(a, data, path, lazy);",
        ].join("\n"),
        "static.ts": "export const a = 1;\n",
        "side-effect.ts": "\n",
        "re-export.ts": 'export const b = 2;\nimport "./nested/index";\n',
        "nested/index.ts": "\n",
        "star.ts": "export const c = 3;\n",
        "data.json": "{}\n",
        "type-only.ts": "export type T = 1;\n",
        "dynamic.ts": "export const d = 4;\n",
        "computed.ts": "const name = './static';\nawait import(name);\n",
        "required.ts": "require('./static');\n",
        "package.ts": 'import { x } from "some-package";\nconsole.log(x);\n',
      };
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), text);
      }
      expect(importClosure("entry.ts", root)).toEqual([
        "data.json",
        "dynamic.ts",
        "entry.ts",
        "nested/index.ts",
        "re-export.ts",
        "side-effect.ts",
        "star.ts",
        "static.ts",
      ]);
      expect(() => importClosure("computed.ts", root)).toThrow("cannot follow");
      expect(() => importClosure("required.ts", root)).toThrow("cannot follow");
      expect(() => importClosure("package.ts", root)).toThrow(
        "outside the repository",
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("runs only for Dependabot's Docker and Compose updates of this repository", () => {
    const condition = job(JOB)["if"];
    expect(typeof condition).toBe("string");
    for (const clause of [
      "github.actor != 'autofix-ci[bot]'",
      "github.event.pull_request.user.login == 'dependabot[bot]'",
      "github.event.pull_request.head.repo.full_name == github.repository",
      // Dependabot names a branch after the ecosystem's package manager.
      "startsWith(github.event.pull_request.head.ref, 'dependabot/docker/')",
      "startsWith(github.event.pull_request.head.ref, 'dependabot/docker_compose/')",
    ]) {
      expect(condition).toContain(clause);
    }
    expect(condition).not.toContain("dependabot/bun/");
    expect(job("dependabot-bun-autofix")["if"]).not.toContain(
      "dependabot/docker",
    );
    expect(job(JOB)["permissions"]).toBeUndefined();
    expect(JSON.stringify(job(JOB))).not.toContain("secrets.");
    expect(
      workflowStepByName(steps(), "Checkout Dependabot head")["with"],
    ).toMatchObject({
      "persist-credentials": false,
      ref: `\${{ github.event.pull_request.head.sha }}`,
    });
  });

  test("runs the base's inventory code and pushes only after the change guard", () => {
    const trusted = runOf("Verify trusted inventory sources");
    expect(trusted).toContain(`git diff --quiet "$BASE_SHA" "$HEAD_SHA" --`);
    // bun reads bunfig.toml and tsconfig files before it runs any script.
    for (const file of [
      "bunfig.toml",
      "':(glob)**/tsconfig*.json'",
      "':(glob)**/jsconfig*.json'",
      ...importClosure("scripts/ci-service-images.ts"),
    ]) {
      expect(trusted.split(/\s+/u), file).toContain(file);
    }
    expect(runOf("Sync CI image inventory")).toBe(
      "bun --no-install --no-env-file scripts/ci-service-images.ts --sync-sources",
    );
    expect(runOf("Validate CI image inventory")).toBe(
      "bun --no-install --no-env-file scripts/ci-service-images.ts",
    );
    const order = [
      "Checkout Dependabot head",
      "Verify trusted inventory sources",
      "Sync CI image inventory",
      "Validate CI image inventory",
      "Restrict inventory changes",
      "Push inventory sync",
    ].map(stepIndex);
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((left, right) => left - right));
    expect(order.at(-1)).toBe(steps().length - 1);
    expect(workflowStepByName(steps(), "Push inventory sync")["uses"]).toBe(
      "autofix-ci/action@c5b2d67aa2274e7b5a18224e8171550871fc7e4a",
    );
  });

  describe("the change guard", () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) {
        rmSync(root, { force: true, recursive: true });
      }
    });
    const guard = (change: (root: string) => void) => {
      const root = mkdtempSync(path.join(tmpdir(), "autofix-image-guard-"));
      roots.push(root);
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], { cwd: root });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        return result.stdout.toString().trim();
      };
      git("init", "-q");
      mkdirSync(path.join(root, "scripts"));
      writeFileSync(path.join(root, INVENTORY), "[]\n");
      writeFileSync(path.join(root, "docker-compose.yml"), "services: {}\n");
      git("add", ".");
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "head",
      );
      const head = git("rev-parse", "HEAD");
      change(root);
      return Bun.spawnSync(
        ["bash", "-c", runOf("Restrict inventory changes")],
        {
          cwd: root,
          env: { ...process.env, HEAD_SHA: head },
        },
      );
    };

    test("admits a synced inventory and nothing else", () => {
      expect(guard(() => undefined).exitCode).toBe(0);
      expect(
        guard((root) => {
          writeFileSync(path.join(root, INVENTORY), "[\n]\n");
        }).exitCode,
      ).toBe(0);
      for (const [label, change] of [
        [
          "a tracked file",
          (root: string) => {
            writeFileSync(path.join(root, "docker-compose.yml"), "services:\n");
          },
        ],
        [
          "an untracked file",
          (root: string) => {
            writeFileSync(path.join(root, "scripts/extra.json"), "{}\n");
          },
        ],
        [
          "trailing whitespace in the inventory",
          (root: string) => {
            writeFileSync(path.join(root, INVENTORY), "[] \n");
          },
        ],
      ] as const) {
        const result = guard(change);
        expect(result.exitCode, label).not.toBe(0);
      }
    });
  });
});

describe("changed-file autofix boundary", () => {
  const jobOf = (workflow: string): string => {
    const start = workflow.indexOf("  regenerate-scope:");
    expect(start).toBeGreaterThanOrEqual(0);
    return workflow.slice(start);
  };

  test("autofixes only same-repository pull requests through the app", async () => {
    const job = jobOf(await Bun.file(WORKFLOW_URL).text());

    expect(job).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(job).toContain(
      "github.event.pull_request.user.login != 'dependabot[bot]'",
    );
    expect(job).toContain(`ref: \${{ github.event.pull_request.head.sha }}`);
    expect(job).toContain("persist-credentials: false");
    expect(job).toContain('NPM_TOKEN: ""');
    expect(job).not.toContain("secrets.");

    const preparationStep = job.indexOf(
      "- name: Prepare selected MCP app exports",
    );
    const fixesStep = job.indexOf("- name: Fix changed files");
    expect(preparationStep).toBeGreaterThan(0);
    expect(fixesStep).toBeGreaterThan(preparationStep);
    const restrictionStep = job.indexOf("- name: Restrict autofix changes");
    const pushStep = job.indexOf("- name: Push autofixes");
    expect(restrictionStep).toBeGreaterThanOrEqual(0);
    expect(pushStep).toBeGreaterThan(restrictionStep);
    expect(job.indexOf("autofix-ci/action@")).toBeGreaterThan(pushStep);
  });

  test("finds a named CI guard inside a nested parallel group", () => {
    const workflow = {
      jobs: {
        generated: {
          steps: [
            {
              parallel: [
                {
                  parallel: [
                    {
                      name: "Generated files manifest guard",
                      run: "bun scripts/generated-files-guard.ts --guard-b",
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    };

    expect(namedCiStep(workflow, "Generated files manifest guard")["run"]).toBe(
      "bun scripts/generated-files-guard.ts --guard-b",
    );
  });

  test("shared CI guards preserve identical commands and inputs in every carrier", () => {
    const source = `jobs:
  pull-request:
    steps: &shared
      - name: Generated files manifest guard
        run: bun scripts/generated-files-guard.ts --guard-b
        env:
          MODE: check
  other-events:
    steps: *shared
`;
    expect(
      namedCiStep(Bun.YAML.parse(source), "Generated files manifest guard")[
        "run"
      ],
    ).toBe("bun scripts/generated-files-guard.ts --guard-b");
    const changed = `jobs:
  pull-request:
    steps:
      - name: Generated files manifest guard
        run: bun scripts/generated-files-guard.ts --guard-b
        env:
          MODE: check
  other-events:
    steps:
      - name: Generated files manifest guard
        run: bun scripts/generated-files-guard.ts --guard-b
        env:
          MODE: write
`;
    expect(() =>
      namedCiStep(Bun.YAML.parse(changed), "Generated files manifest guard"),
    ).toThrow("toEqual");
    const duplicate = `jobs:
  check:
    steps:
      - &guard
        name: Generated files manifest guard
        run: bun scripts/generated-files-guard.ts --guard-b
      - *guard
`;
    expect(() =>
      namedCiStep(Bun.YAML.parse(duplicate), "Generated files manifest guard"),
    ).toThrow("Expected one workflow step");
  });

  test("every selected generator finishes after every source-rewriting fixer", async () => {
    const steps = workflowJobSteps(
      Bun.YAML.parse(await Bun.file(WORKFLOW_URL).text()),
      "regenerate-derived-files",
    );
    const generatorCommands = GENERATORS.filter(({ autofix }) => autofix).map(
      ({ write }) => write.join(" "),
    );
    const sourceFixer =
      /\bbun lint\b[^\n]*--fix\b|\bbun fmt\b|scripts\/fix-[\w-]+\.ts|i18n-lint\.ts"? --fix\b|scripts\/typecheck-coverage\.ts[^\n]*--autofix\b/u;
    const isGenerator = (run: string) =>
      /scripts\/autofix-plan\.ts run\b/u.test(run) ||
      generatorCommands.some((command) => run.includes(command));
    const terminalGenerators = (pipeline: typeof steps) => {
      const positions = new Map<string, number>();
      for (const [position, step] of pipeline.entries()) {
        const run = step["run"];
        if (typeof run !== "string") {
          continue;
        }
        if (/scripts\/autofix-plan\.ts run\b/u.test(run)) {
          positions.set("selected generators", position);
        }
        for (const command of generatorCommands) {
          if (run.includes(command)) {
            positions.set(command, position);
          }
        }
      }
      return [...new Set(positions.values())];
    };
    const violations = (pipeline: typeof steps) => {
      const fixers = pipeline.flatMap((step, position) =>
        typeof step["run"] === "string" && sourceFixer.test(step["run"])
          ? [position]
          : [],
      );
      const generators = terminalGenerators(pipeline);
      expect(fixers.length).toBeGreaterThan(0);
      expect(generators.length).toBeGreaterThan(0);
      return generators.flatMap((generator) =>
        fixers.filter((fixer) => fixer >= generator),
      );
    };
    expect(violations(steps)).toEqual([]);
    // Mutate every enumerated producer/fixer pair, including future manifest
    // generator commands. A new writer must satisfy the same ordering guard.
    for (const [generator, producer] of steps.entries()) {
      if (
        typeof producer["run"] !== "string" ||
        !isGenerator(producer["run"]) ||
        !terminalGenerators(steps).includes(generator)
      ) {
        continue;
      }
      for (const [fixer, writer] of steps.entries()) {
        if (
          typeof writer["run"] !== "string" ||
          !sourceFixer.test(writer["run"])
        ) {
          continue;
        }
        const mutated = [...steps];
        mutated[generator] = writer;
        mutated[fixer] = producer;
        expect(violations(mutated).length).toBeGreaterThan(0);
      }
    }
  });

  test("runs the manifest plan and keeps the generated diff restricted", async () => {
    const job = jobOf(await Bun.file(WORKFLOW_URL).text());
    const ci = await Bun.file(
      new URL("../.github/workflows/ci.yml", import.meta.url),
    ).text();
    const ciWorkflow = Bun.YAML.parse(ci);
    const preparationStep = job.indexOf(
      "- name: Prepare selected MCP app exports",
    );
    const fixesStep = job.indexOf("- name: Fix changed files");
    expect(preparationStep).toBeGreaterThan(0);
    expect(fixesStep).toBeGreaterThan(preparationStep);
    const restrictionStep = job.indexOf("- name: Restrict autofix changes");
    const fetchStep = job.indexOf("- name: Fetch changed paths");
    const checkoutStep = job.indexOf("- name: Checkout pull request head");
    const planStep = job.indexOf("- name: Match generator inputs");
    const runStep = job.indexOf("- name: Regenerate selected files");
    expect(job).toContain("scripts/autofix-plan.ts plan");
    expect(job).toContain('scripts/autofix-plan.ts run "$GENERATOR_IDS"');
    expect(job).toContain(`allowed: \${{ steps.scope.outputs.allowed }}`);
    expect(job).toContain(
      `GENERATOR_ALLOWED: \${{ needs.regenerate-scope.outputs.allowed }}`,
    );
    expect(job).toContain(
      "IFS='|' read -r -a generated <<< \"$GENERATOR_ALLOWED\"",
    );
    expect(fetchStep).toBeGreaterThanOrEqual(0);
    expect(checkoutStep).toBeGreaterThan(fetchStep);
    expect(planStep).toBeGreaterThan(checkoutStep);
    expect(job.slice(checkoutStep, planStep)).toContain(
      "sparse-checkout-cone-mode: false",
    );
    expect(job.slice(checkoutStep, planStep)).toContain("/scripts/");
    expect(job.slice(checkoutStep, planStep)).toContain("/package.json");
    expect(runStep).toBeGreaterThan(planStep);
    expect(restrictionStep).toBeGreaterThan(runStep);
    expect(job.slice(fetchStep, planStep)).toContain("GH_TOKEN:");
    expect(job.slice(planStep, runStep)).not.toContain("GH_TOKEN:");
    expect(
      job.slice(restrictionStep, job.indexOf("- name: Push autofixes")),
    ).toContain("Autofix cannot recreate the retired ratchet baseline.");
    expect(job).toContain(
      'if [[ "$(git rev-parse HEAD)" != "$HEAD_SHA" ]]; then',
    );
    expect(job).toContain(`git diff --name-only -- . "\${excludes[@]}"`);
    expect(job).toContain(
      `git ${GIT_LIST_FILES} --others --exclude-standard -- . "\${excludes[@]}"`,
    );
    expect(job).not.toContain("inputs='^");
    expect(job).not.toContain("generated=(");
    const ordered = orderGenerators(
      GENERATORS.filter((generator) => generator.autofix),
    );
    expect(
      ordered.findIndex(({ id }) => id === "capability-catalog"),
    ).toBeLessThan(ordered.findIndex(({ id }) => id === "capability-runtime"));
    expect(
      ordered.findIndex(({ id }) => id === "capability-runtime"),
    ).toBeLessThan(ordered.findIndex(({ id }) => id === "cli-registry"));
    expect(ordered.findIndex(({ id }) => id === "cli-registry")).toBeLessThan(
      ordered.findIndex(({ id }) => id === "cli-runtime"),
    );
    for (const generator of ordered) {
      if (generator.check) {
        expect(
          namedCiStep(ciWorkflow, "Generated files manifest guard")["run"],
        ).toContain("bun scripts/generated-files-guard.ts --guard-b");
      } else {
        // The null-check families use the named CI guard paired in the manifest.
        expect(generator.checkedBy).toBeDefined();
        expect(
          namedCiStep(ciWorkflow, generator.checkedBy ?? ""),
        ).toBeDefined();
      }
    }
  });

  test("bounds the merged lockfile network refresh", async () => {
    const workflow: unknown = Bun.YAML.parse(
      await Bun.file(WORKFLOW_URL).text(),
    );
    const refresh = namedCiStep(workflow, "Refresh merged lockfile");

    expect(refresh["timeout-minutes"]).toBe(5);
    expect(refresh["run"]).toContain("refresh-lock --repo");
  });

  test("each named CI guard runs its generator command or check form", async () => {
    const ci = await Bun.file(
      new URL("../.github/workflows/ci.yml", import.meta.url),
    ).text();
    const ciWorkflow = Bun.YAML.parse(ci);
    for (const generator of orderGenerators(GENERATORS)) {
      if (!generator.checkedBy) {
        continue;
      }
      const step = namedCiStep(ciWorkflow, generator.checkedBy);
      const run = step["run"];
      if (typeof run !== "string") {
        throw new TypeError(`${generator.checkedBy} has no run command`);
      }
      const commands = new Set(run.split("\n").map((line) => line.trim()));
      if (commands.has("bun scripts/ci-generated-sources.ts prepare")) {
        for (const command of CI_GENERATION_COMMANDS) {
          commands.add(command.join(" "));
        }
      }
      // Runtime flags don't change what a command checks; an improvements-only
      // writer is guarded by the full check.
      const write = generator.write.filter(
        (part) => part !== "--no-install" && part !== "--no-env-file",
      );
      const writesBaseline = (part: string) =>
        part === "--write" || part === "--write-improvements-only";
      const check = write.some(writesBaseline)
        ? write.map((part) => (writesBaseline(part) ? "--check" : part))
        : [...write, "--check"];
      const render = (argv: readonly string[]) => {
        const cwd = argv.at(1);
        if (cwd?.startsWith("--cwd=")) {
          return `(cd ${cwd.slice("--cwd=".length)} && bun ${argv.slice(2).join(" ")})`;
        }
        return argv.join(" ");
      };
      expect(
        [write, generator.check ?? generator.checkedWith ?? check].some(
          (argv) => commands.has(argv.join(" ")) || commands.has(render(argv)),
        ),
        `${generator.id}: ${generator.checkedBy}`,
      ).toBe(true);
    }
  });

  test("runs safe fixes for changed files without a selected generator", async () => {
    const job = jobOf(await Bun.file(WORKFLOW_URL).text());
    const scopeStep = job.indexOf("- name: Match generator inputs");
    const changedStep = job.indexOf("- name: Record changed paths");
    const generatorStep = job.indexOf("- name: Regenerate selected files");
    const fixStep = job.indexOf("- name: Fix changed files");
    const restrictionStep = job.indexOf("- name: Restrict autofix changes");
    const pushStep = job.indexOf("- name: Push autofixes");
    const selectStep = job.indexOf("- name: Select fix paths");
    const preflightStep = job.indexOf(
      "- name: Check whether fixers can change files",
    );
    const installStep = job.indexOf("- name: Install dependencies");
    const selection = job.slice(selectStep, preflightStep);
    const fix = job.slice(fixStep, restrictionStep);

    expect(job).toContain("needs: regenerate-scope");
    expect(job).toContain("needs.regenerate-scope.result == 'success'");
    expect(job).toContain("needs.regenerate-scope.outputs.ready == 'true'");
    expect(job).toContain("github.actor != 'autofix-ci[bot]'");
    expect(job.slice(generatorStep, restrictionStep)).toContain(
      "needs.regenerate-scope.outputs.run == 'true'",
    );
    expect(job).toContain("scripts/autofix-plan.ts plan");
    expect(job).toContain("scripts/autofix-plan.ts plan --all");
    // A capped file list regenerates rather than skipping.
    expect(job).toContain("-ge 3000");
    expect(changedStep).toBeGreaterThan(scopeStep);
    expect(generatorStep).toBeGreaterThan(changedStep);
    expect(fixStep).toBeGreaterThan(changedStep);
    expect(generatorStep).toBeGreaterThan(fixStep);
    expect(restrictionStep).toBeGreaterThan(fixStep);
    expect(pushStep).toBeGreaterThan(restrictionStep);
    expect(preflightStep).toBeLessThan(installStep);
    const linkStep = job.indexOf("- name: Link catalog fixer dependencies");
    const catalogStep = job.indexOf(
      "- name: Fix stella prepositions in changed catalogs",
    );
    expect(linkStep).toBeGreaterThan(installStep);
    expect(catalogStep).toBeGreaterThan(linkStep);
    for (const name of [
      "Install dependencies",
      "Prepare environment",
      "Link catalog fixer dependencies",
      "Fix stella prepositions in changed catalogs",
      "Fix changed files",
      "Restrict autofix changes",
      "Push autofixes",
    ]) {
      const step = job.indexOf(`- name: ${name}`);
      expect(job.slice(step, step + 220)).toContain(
        "if: steps.preflight.outputs.run == 'true'",
      );
    }

    expect(job).toContain(
      'git diff --name-only -z --diff-filter=ACMR "$BASE_SHA"..."$HEAD_SHA" -- > "$RUNNER_TEMP/autofix-changed-paths"',
    );
    expect(job).toContain("- name: Raise stale bridge version");
    expect(job).toContain("bash scripts/fix-bridge-version.sh");
    expect(job).toContain("BRIDGE_VERSION_ALLOWED");
    // Path filtering lives in one helper shared with the local verify entry;
    // its filtering is tested directly in autofix-select-paths.test.ts.
    expect(selection).toContain("bun scripts/autofix-select-paths.ts");
    expect(selection).toContain('"$RUNNER_TEMP/autofix-format-paths"');
    expect(selection).toContain('"$RUNNER_TEMP/autofix-lint-paths"');
    const catalogFix = job.slice(
      job.indexOf("- name: Fix stella prepositions in changed catalogs"),
      job.indexOf("- name: Prepare selected MCP app exports"),
    );
    expect(catalogFix).toContain('done < "$RUNNER_TEMP/autofix-format-paths"');
    expect(fix).toContain(
      `bun lint --no-script --flavor=oxlint -c oxlint.config.ts --no-error-on-unmatched-pattern --type-aware --fix "\${safe_rule_args[@]}" "\${lint_paths[@]}"`,
    );
    expect(fix).toContain("lint_status > 1");
    expect(fix).toContain('done < "$RUNNER_TEMP/autofix-format-paths"');
    expect(fix).toContain('done < "$RUNNER_TEMP/autofix-lint-paths"');
    const prepare = fix.indexOf("bun scripts/ci-generated-sources.ts prepare");
    const typecheck = fix.indexOf(
      "bun scripts/typecheck-coverage.ts --autofix",
    );
    const autofix = fix.indexOf("--type-aware --fix");
    expect(prepare).toBeGreaterThan(0);
    // The fixer runs on the prepared type graph; its rewrites are checked
    // afterwards and restored when their project does not type-check, and
    // the step continues so formatting and generators still push.
    expect(autofix).toBeGreaterThan(prepare);
    expect(typecheck).toBeGreaterThan(autofix);
    // A syntactic pass with the same rules runs first, reads nothing it
    // would rewrite, and only its clean exit skips the type graph.
    const precheck = fix.indexOf(
      `bun lint --no-script --flavor=oxlint -c oxlint.config.ts --no-error-on-unmatched-pattern --max-warnings 0 "\${safe_rule_args[@]}" "\${lint_paths[@]}" || precheck_status=$?`,
    );
    expect(precheck).toBeGreaterThan(0);
    expect(prepare).toBeGreaterThan(precheck);
    expect(fix.slice(precheck, prepare)).toContain(
      `bun scripts/autofix-type-aware-precheck.ts "\${lint_paths[@]}" || precheck_status=$?`,
    );
    expect(fix.slice(precheck, prepare)).toContain(
      "if (( precheck_status == 0 )); then",
    );
    expect(fix.slice(precheck, prepare)).not.toContain("--fix");
    expect(fix.slice(precheck, prepare)).not.toContain("--type-aware");
    expect(fix.slice(typecheck)).toContain("restore_lint_paths");
    expect(fix.slice(typecheck)).not.toContain('exit "$typecheck_status"');
    expect(fix).toContain("set -euo pipefail");
    expect(fix).toContain(`bun fmt --ignore-unknown "\${format_paths[@]}"`);
    for (const unsafe of ["--fix-suggestions", "--fix-dangerously"]) {
      expect(fix).not.toContain(unsafe);
    }
    expect(job.slice(restrictionStep, pushStep)).toContain(
      'excludes+=(":(exclude,literal)$path")',
    );
    expect(job.slice(restrictionStep, pushStep)).toContain(
      'if [[ "$path" == .github/workflows/* || "$path" == scripts/ratchet-baseline.json ]]; then',
    );
    expect(job).not.toContain("git commit");
    expect(job).not.toContain("git push");
    expect(job).toContain(
      "autofix-ci/action@c5b2d67aa2274e7b5a18224e8171550871fc7e4a",
    );
  });

  test("scopes a later push to what changed since the settled commit", async () => {
    const job = jobOf(await Bun.file(WORKFLOW_URL).text());
    const settledStep = job.indexOf("- name: Find settled autofix commit");
    const planStep = job.indexOf("- name: Match generator inputs");
    const derivedJob = job.indexOf("  regenerate-derived-files:");
    const changedStep = job.indexOf("- name: Record changed paths");
    const tauriStep = job.indexOf("- name: Align Tauri counterparts");
    const fixStep = job.indexOf("- name: Fix changed files");
    const pruneStep = job.indexOf("- name: Prune stale baseline entries");
    const restrictionStep = job.indexOf("- name: Restrict autofix changes");
    const pushStep = job.indexOf("- name: Push autofixes");

    expect(settledStep).toBeGreaterThan(0);
    expect(planStep).toBeGreaterThan(settledStep);
    expect(job.slice(0, derivedJob)).toContain("checks: read");
    expect(job.slice(0, settledStep)).toContain("fetch-depth: 21");
    expect(job.slice(settledStep, planStep)).toContain(
      "github.event.action == 'synchronize'",
    );
    expect(job.slice(settledStep, planStep)).toContain(
      "scripts/autofix-push-scope.ts settled",
    );
    expect(job.slice(planStep, derivedJob)).toContain(
      'scripts/autofix-plan.ts plan --since "$RUNNER_TEMP/push-paths"',
    );
    // An older planner prints no `needed` or `prune`; empty means run.
    expect(job.slice(derivedJob, changedStep)).toContain(
      "needs.regenerate-scope.outputs.needed != 'false'",
    );
    expect(job.slice(pruneStep, restrictionStep)).toContain(
      "needs.regenerate-scope.outputs.prune != 'false'",
    );
    // Fixers read the push scope; the rewrite boundary stays the whole PR.
    const changed = job.slice(changedStep, tauriStep);
    expect(changed).toContain(
      'git diff --name-only -z --no-renames "$SINCE_SHA" "$HEAD_SHA"',
    );
    expect(changed).toContain(
      'cp "$RUNNER_TEMP/autofix-changed-paths" "$RUNNER_TEMP/autofix-fix-paths"',
    );
    // A changed fixer input drops the push scope for the fixers.
    expect(changed).toContain(
      `SINCE_SHA: \${{ needs.regenerate-scope.outputs.refix != 'true' && needs.regenerate-scope.outputs.since || '' }}`,
    );
    expect(job.slice(0, derivedJob)).toContain(
      `refix: \${{ steps.scope.outputs.refix }}`,
    );
    const selectStep = job.indexOf("- name: Select fix paths");
    expect(selectStep).toBeGreaterThan(changedStep);
    expect(job.slice(selectStep, fixStep)).toContain(
      'bun scripts/autofix-select-paths.ts \\\n            "$RUNNER_TEMP/autofix-fix-paths"',
    );
    expect(job.slice(fixStep, pruneStep)).toContain(
      'done < "$RUNNER_TEMP/autofix-format-paths"',
    );
    expect(job.slice(fixStep, pruneStep)).not.toContain(
      "autofix-changed-paths",
    );
    expect(job.slice(restrictionStep, pushStep)).toContain(
      'done < "$RUNNER_TEMP/autofix-changed-paths"',
    );
  });

  test("skips an old head without the planner but detects a broken sparse checkout", async () => {
    const job = jobOf(await Bun.file(WORKFLOW_URL).text());
    const availability = job.indexOf("- name: Check planner availability");
    const plan = job.indexOf("- name: Match generator inputs");
    const scope = job.slice(availability, plan);

    expect(availability).toBeGreaterThanOrEqual(0);
    expect(plan).toBeGreaterThan(availability);
    expect(job).toContain(`ready: \${{ steps.planner.outputs.ready }}`);
    expect(scope).toContain(
      "scripts/autofix-plan.ts scripts/autofix-protected-paths.ts scripts/baseline-paths.ts scripts/generated-files.ts packages/scripts/src/generated-files.ts",
    );
    expect(scope).toContain('git cat-file -e "HEAD:$path"');
    expect(scope).toContain('echo "ready=false" >> "$GITHUB_OUTPUT"');
    expect(scope).toContain('echo "ready=true" >> "$GITHUB_OUTPUT"');
    expect(job.slice(plan)).toContain(
      "if: steps.planner.outputs.ready == 'true'",
    );
    expect(job).toContain("needs.regenerate-scope.outputs.ready == 'true'");
  });
});

test("type-aware autofix fixtures require a successful dependency install", async () => {
  // Pooled checks are steps of their job; see scripts/workflow-steps.ts.
  const steps = workflowJobSteps(
    Bun.YAML.parse(
      await Bun.file(
        new URL("../.github/workflows/ci.yml", import.meta.url),
      ).text(),
    ),
    "ci-checks-rest",
  );
  const named = (name: string) => {
    const step = steps.find((candidate) => candidate["name"] === name);
    expect(step, name).toBeDefined();
    return { condition: String(step?.["if"]), run: String(step?.["run"]) };
  };
  const step = named("Test type-aware autofix");
  expect(step.condition).toContain("steps.install.outcome == 'success'");
  expect(step.condition).toContain(
    "needs.ci-plan.outputs.package_checks_required == 'true'",
  );
  expect(step.run).toContain(
    `bun test --timeout ${SCRIPT_TEST_TIMEOUT_MS} scripts/autofix-type-aware.test.ts`,
  );
  const invariants = named("Test CI workflow invariants").run;
  expect(invariants).not.toContain("scripts/autofix-type-aware.test.ts");
  expect(invariants).not.toContain(
    "apps/api/scripts/refresh-test-durations.test.ts",
  );
});

test("source fixes use only the documented safe-rule allowlist and never save PR caches", () => {
  const workflow = readFileSync(WORKFLOW_URL, "utf-8");
  const steps = workflowJobSteps(
    Bun.YAML.parse(workflow),
    "regenerate-derived-files",
  );
  const fix = workflowStepByName(steps, "Fix changed files")["run"];
  expect(fix).toContain("bun scripts/autofix-safe-rules.ts");
  expect(fix).toContain(`"\${safe_rule_args[@]}" "\${lint_paths[@]}"`);
  expect(safeAutofixRuleArgs()).toEqual([
    "--allow",
    "all",
    ...Object.keys(SAFE_AUTOFIX_RULES).flatMap((rule) => ["--deny", rule]),
  ]);
  for (const reason of Object.values(SAFE_AUTOFIX_RULES)) {
    expect(reason.length).toBeGreaterThan(20);
  }
  expect(workflow).not.toContain("save: true");
  expect(workflow).not.toContain("--fix-dangerously");
  const refresh = steps.indexOf(
    workflowStepByName(steps, "Refresh merged lockfile"),
  );
  expect(refresh).toBeLessThan(
    steps.indexOf(workflowStepByName(steps, "Install dependencies")),
  );
  expect(workflowStepByName(steps, "Refresh merged lockfile")["run"]).toContain(
    'refresh-lock --repo "$GITHUB_WORKSPACE"',
  );
});

test("runs lockfile and catalog tooling from the workflow revision, not the pull request", () => {
  const steps = workflowJobSteps(
    Bun.YAML.parse(readFileSync(WORKFLOW_URL, "utf-8")),
    "regenerate-derived-files",
  );
  const checkout = workflowStepByName(steps, "Checkout lockfile tooling");
  const checkoutInputs = checkout["with"];
  if (!isRecord(checkoutInputs)) {
    throw new TypeError("Lockfile tooling checkout inputs must be a mapping");
  }
  expect(checkoutInputs).toMatchObject({
    repository: `\${{ github.repository }}`,
    ref: `\${{ github.workflow_sha }}`,
    path: ".workflow-tooling",
    "persist-credentials": false,
    "sparse-checkout-cone-mode": false,
  });
  const sparseCheckout = String(checkoutInputs["sparse-checkout"]);
  for (const source of [
    "packages/scripts/src/generated-files.ts",
    "scripts/autofix-protected-paths.ts",
    "scripts/baseline-paths.ts",
    "scripts/bun-lock-text.ts",
    "scripts/generated-conflicts.ts",
    "scripts/generated-files.ts",
  ]) {
    expect(sparseCheckout.split("\n")).toContain(source);
  }
  expect(
    workflowStepByName(
      steps,
      "Preserve lockfile tooling across source checkout",
    )["run"],
  ).toContain('rm -rf "$GITHUB_WORKSPACE/.workflow-tooling"');

  const fixer = "packages/scripts/src/i18n-lint.ts";
  const catalogRun = String(
    workflowStepByName(steps, "Fix stella prepositions in changed catalogs")[
      "run"
    ],
  );
  expect(catalogRun).toContain(
    `bun --no-install --no-env-file "$RUNNER_TEMP/workflow-tooling/${fixer}" --fix`,
  );
  expect(catalogRun).not.toMatch(
    /(?:^|\s)\.?\/?packages\/scripts\/src\/i18n-lint\.ts/u,
  );

  // This guard runs before installation. Follow the workflow's workspace links
  // and leave only third-party packages to the isolated Bun install.
  const links = String(
    workflowStepByName(steps, "Link catalog fixer dependencies")["run"],
  );
  const packages = new Map<string, string | null>();
  const listed = sparseCheckout.split("\n");
  for (const manifest of [portablePath, textNormalize]) {
    const name = manifest.name.replace(/^@stll\//u, "");
    expect(links).toContain(
      `ln -s "$tooling/packages/${name}" "$modules/@stll/${name}"`,
    );
    expect(listed).toContain(`packages/${name}/package.json`);
    packages.set(
      manifest.name,
      path.join("packages", name, manifest.exports["."]),
    );
  }
  for (const name of ["@formatjs/icu-messageformat-parser", "better-result"]) {
    expect(links).toContain(`ln -s "$installed/${name}" "$modules/${name}"`);
    packages.set(name, null);
  }
  for (const file of importClosure(fixer, undefined, packages)) {
    expect(
      listed.some(
        (entry) =>
          entry === file || (entry.endsWith("/") && file.startsWith(entry)),
      ),
      file,
    ).toBe(true);
  }

  for (const name of ["Refresh merged lockfile", "Restrict autofix changes"]) {
    const run = String(workflowStepByName(steps, name)["run"]);
    expect(run).toContain(
      '"$RUNNER_TEMP/workflow-tooling/scripts/generated-conflicts.ts"',
    );
    expect(run).not.toMatch(
      /(?:^|[;&|]\s*)bun(?:\s+--[\w-]+)*\s+scripts\/generated-conflicts\.ts\b/mu,
    );
  }
});

test("rechecks refresh-approved lockfile pins at the final collection boundary", () => {
  const steps = workflowJobSteps(
    Bun.YAML.parse(readFileSync(WORKFLOW_URL, "utf-8")),
    "regenerate-derived-files",
  );
  expect(workflowStepByName(steps, "Refresh merged lockfile")["run"]).toContain(
    'cp -- bun.lock "$RUNNER_TEMP/autofix-frozen-bun.lock"',
  );
  const restriction: unknown = workflowStepByName(
    steps,
    "Restrict autofix changes",
  )["run"];
  if (typeof restriction !== "string") {
    throw new TypeError("Restrict autofix changes must be a shell step");
  }
  expect(restriction).toContain(
    'assert-frozen-lock --repo "$GITHUB_WORKSPACE"',
  );
  expect(restriction).toContain(
    '--frozen "$RUNNER_TEMP/autofix-frozen-bun.lock"',
  );
  expect(restriction.indexOf("assert-frozen-lock")).toBeLessThan(
    restriction.indexOf('excludes+=(":(exclude,literal)bun.lock")'),
  );
});

describe("Dependabot Cargo WebAssembly autofix boundary", () => {
  const BUILD_JOB = "dependabot-cargo-wasm";
  const PUSH_JOB = "dependabot-bun-autofix";
  const SCRIPT = "scripts/dependabot-cargo-wasm.ts";
  const parsed = (): unknown =>
    Bun.YAML.parse(readFileSync(WORKFLOW_URL, "utf-8"));
  const job = (id: string) => {
    const document = parsed();
    const jobs = isRecord(document) ? document["jobs"] : undefined;
    const definition = isRecord(jobs) ? jobs[id] : undefined;
    if (!isRecord(definition)) {
      throw new TypeError(`autofix must declare ${id}`);
    }
    return definition;
  };
  const step = (jobId: string, name: string) =>
    workflowStepByName(workflowJobSteps(parsed(), jobId), name);
  const stepOrder = (jobId: string, names: readonly string[]) => {
    const steps = workflowJobSteps(parsed(), jobId);
    return names.map((name) => steps.indexOf(workflowStepByName(steps, name)));
  };
  const generator = ({
    id,
    outputs = [`packages/${id}/generated/*`],
    inputs = [`packages/${id}/Cargo.lock`, `packages/${id}/Cargo.toml`],
    outputKind = "committed",
  }: {
    readonly id: string;
    readonly outputs?: readonly string[];
    readonly inputs?: readonly string[];
    readonly outputKind?: Generator["outputKind"];
  }): Generator => ({
    id,
    outputKind,
    outputs,
    inputs,
    write: ["bun", "run", "build:wasm"],
    check: null,
    unchecked: "fixture",
    autofix: false,
    after: [],
  });

  // A crate whose committed output the manifest does not name would never be
  // rebuilt by the autofix, and its Dependabot pull requests would stay red.
  test("the manifest names every Cargo crate that commits generated files", () => {
    const files = trackedPaths(path.resolve(import.meta.dir, ".."));
    const crates = files
      .filter((file) => path.posix.basename(file) === "Cargo.lock")
      .map((file) => path.posix.dirname(file))
      .filter((dir) =>
        files.some((file) => file.startsWith(`${dir}/generated/`)),
      )
      .toSorted();

    expect(crates.length).toBeGreaterThan(0);
    expect(
      cargoWasmGenerators()
        .map(({ crateDir }) => crateDir)
        .toSorted(),
    ).toEqual(crates);
  });

  test("selects only the crates whose Cargo files the update changed", () => {
    const ids = (paths: readonly string[]) =>
      selectCargoWasm(paths).map(({ id }) => id);
    expect(ids(["packages/heic-decoder/Cargo.lock"])).toEqual([
      "heic-decoder-wasm",
    ]);
    expect(
      ids([
        "packages/pst-reader/Cargo.toml",
        "packages/scan-engine/Cargo.lock",
      ]),
    ).toEqual(["scan-engine-wasm", "pst-reader-wasm"]);
    // The recording reader builds the desktop's recording crate.
    expect(ids(["apps/desktop/src-tauri/crates/recording/Cargo.toml"])).toEqual(
      ["recording-wasm"],
    );
    expect(ids(["apps/desktop/src-tauri/Cargo.lock"])).toEqual([]);
    expect(ids(["packages/heic-decoder/src/lib.rs"])).toEqual([]);

    expect(
      selectionOutputs(selectCargoWasm(["packages/heic-decoder/Cargo.lock"])),
    ).toBe(
      "ids=heic-decoder-wasm\noutputs=packages/heic-decoder/generated/*\n",
    );
    expect(selectionOutputs([])).toBe("ids=\noutputs=\n");
  });

  test("refuses a Cargo generator that commits anything but its generated directory", () => {
    expect(cargoWasmGenerators([generator({ id: "crate" })])).toEqual([
      {
        id: "crate",
        crateDir: "packages/crate",
        cargoInputs: ["packages/crate/Cargo.lock", "packages/crate/Cargo.toml"],
        outputDir: "packages/crate/generated",
        outputGlob: "packages/crate/generated/*",
        write: ["bun", "run", "build:wasm"],
      },
    ]);
    for (const overrides of [
      { outputs: ["packages/crate/generated/*", "packages/crate/README.md"] },
      { outputs: ["packages/crate/src/*"] },
      { outputKind: "derived" as const },
      {
        inputs: ["packages/crate/Cargo.lock", "packages/other/Cargo.lock"],
      },
    ]) {
      expect(() =>
        cargoWasmGenerators([generator({ id: "crate", ...overrides })]),
      ).toThrow(CargoWasmError);
    }
    expect(() => generatorsById(["web-route-tree"])).toThrow(
      "is not a Cargo WebAssembly generator",
    );
    expect(() => generatorsById([])).toThrow(CargoWasmError);
  });

  test("places only regular files and replaces the whole generated directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "cargo-wasm-place-"));
    try {
      const [crate] = cargoWasmGenerators([generator({ id: "crate" })]);
      if (crate === undefined) {
        throw new TypeError("fixture generator missing");
      }
      const from = path.join(root, "artifact");
      const repo = path.join(root, "repo");
      mkdirSync(path.join(repo, crate.outputDir), { recursive: true });
      writeFileSync(path.join(repo, crate.outputDir, "stale.js"), "old\n");

      expect(() => placeCargoWasm(from, [crate], repo)).toThrow("is missing");
      mkdirSync(path.join(from, crate.outputDir), { recursive: true });
      expect(() => placeCargoWasm(from, [crate], repo)).toThrow("is empty");

      writeFileSync(path.join(from, crate.outputDir, "crate_bg.wasm"), "wasm");
      symlinkSync("/etc/passwd", path.join(from, crate.outputDir, "crate.js"));
      expect(() => placeCargoWasm(from, [crate], repo)).toThrow(
        "crate.js is not a regular file",
      );
      expect(readdirSync(path.join(repo, crate.outputDir))).toEqual([
        "stale.js",
      ]);

      rmSync(path.join(from, crate.outputDir, "crate.js"));
      writeFileSync(path.join(from, "packages", "elsewhere.ts"), "x\n");
      placeCargoWasm(from, [crate], repo);
      expect(readdirSync(path.join(repo, crate.outputDir))).toEqual([
        "crate_bg.wasm",
      ]);
      expect(readdirSync(path.join(repo, "packages"))).toEqual(["crate"]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("builds only for Dependabot's Cargo updates and hands off an artifact, never a push", () => {
    const build = job(BUILD_JOB);
    const condition = build["if"];
    expect(typeof condition).toBe("string");
    for (const clause of [
      "github.actor != 'autofix-ci[bot]'",
      "github.event.pull_request.user.login == 'dependabot[bot]'",
      "github.event.pull_request.head.repo.full_name == github.repository",
      "startsWith(github.event.pull_request.head.ref, 'dependabot/cargo/')",
    ]) {
      expect(condition).toContain(clause);
    }
    expect(condition).not.toContain("dependabot/bun/");
    expect(build["permissions"]).toBeUndefined();
    // Each crate's rust-toolchain.toml pins its toolchain; an override
    // here would build with another one.
    expect(JSON.stringify(build)).not.toContain("RUSTUP_TOOLCHAIN");
    const text = JSON.stringify(build);
    expect(text).not.toContain("secrets.");
    expect(text).not.toContain("autofix-ci/action");
    expect(step(BUILD_JOB, "Checkout Dependabot head")["with"]).toMatchObject({
      "persist-credentials": false,
      ref: `\${{ github.event.pull_request.head.sha }}`,
    });
    expect(step(BUILD_JOB, "Select WebAssembly to rebuild")["run"]).toContain(
      `bun --no-install --no-env-file ${SCRIPT} select`,
    );
    expect(step(BUILD_JOB, "Build WebAssembly")["run"]).toContain(
      `bun --no-env-file ${SCRIPT} build "$RUNNER_TEMP/cargo-wasm"`,
    );
    const upload = step(BUILD_JOB, "Upload WebAssembly");
    expect(upload["with"]).toMatchObject({
      name: "dependabot-cargo-wasm",
      path: `\${{ runner.temp }}/cargo-wasm/`,
      "if-no-files-found": "error",
    });
    const order = stepOrder(BUILD_JOB, [
      "Checkout Dependabot head",
      "Select WebAssembly to rebuild",
      "Install dependencies",
      "Build WebAssembly",
      "Upload WebAssembly",
    ]);
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((left, right) => left - right));
  });

  test("the pushing job selects from trusted sources and admits only the selected output", () => {
    const push = job(PUSH_JOB);
    expect(push["needs"]).toBe(BUILD_JOB);
    const condition = push["if"];
    expect(typeof condition).toBe("string");
    expect(condition).toContain("!cancelled()");
    expect(condition).toContain(
      "needs.dependabot-cargo-wasm.result == 'success'",
    );
    expect(condition).toContain(
      "needs.dependabot-cargo-wasm.result == 'skipped'",
    );

    const trusted = step(PUSH_JOB, "Verify trusted autofix sources")["run"];
    if (typeof trusted !== "string") {
      throw new TypeError("trusted sources must be a command");
    }
    for (const file of importClosure(SCRIPT)) {
      expect(trusted.split(/\s+/u), file).toContain(file);
    }
    expect(step(PUSH_JOB, "Select rebuilt WebAssembly")["run"]).toContain(
      `bun --no-install --no-env-file ${SCRIPT} select`,
    );
    expect(push["permissions"]).toEqual({
      actions: "read",
      contents: "read",
    });
    for (const file of importClosure("scripts/download-run-artifact.sh")) {
      expect(trusted.split(/\s+/u), file).toContain(file);
    }
    expect(step(PUSH_JOB, "Download rebuilt WebAssembly")["run"]).toBe(
      'bash scripts/download-run-artifact.sh --name dependabot-cargo-wasm --path "$RUNNER_TEMP/cargo-wasm"',
    );
    expect(step(PUSH_JOB, "Place rebuilt WebAssembly")["run"]).toContain(
      `bun --no-install --no-env-file ${SCRIPT} place "$RUNNER_TEMP/cargo-wasm" "\${ids[@]}"`,
    );
    const restrict = step(PUSH_JOB, "Restrict generated changes");
    expect(restrict["env"]).toMatchObject({
      WASM_ALLOWED: `\${{ steps.wasm.outputs.outputs }}`,
    });
    expect(restrict["run"]).toContain(
      'wasm_excludes+=(":(exclude,glob)$output")',
    );
    const order = stepOrder(PUSH_JOB, [
      "Verify trusted autofix sources",
      "Select rebuilt WebAssembly",
      "Download rebuilt WebAssembly",
      "Place rebuilt WebAssembly",
      "Restrict generated changes",
      "Push autofixes",
    ]);
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((left, right) => left - right));
  });
});
