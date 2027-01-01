import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import * as v from "valibot";

import { drawPropertySamples } from "@stll/property-testing";

import { markdownReaders } from "./ci-package-scope";
import {
  type ChangedFileScopeDetectors,
  type ChangedFileScopeInput,
  computeChangedFileScope,
  DEFAULT_DETECTORS,
  DESKTOP_RUST_PACKAGES,
  desktopRustDefinitionChanged,
  desktopRustJobs,
  desktopRustPackagesChanged,
  failClosedServiceSuites,
  PRIVATE_IMAGE_OUTPUTS,
  type ScopeOutput,
} from "./ci-plan-scope";
import {
  ENTRY_SCOPED_OUTPUTS,
  requiresEveryEntryGreen,
  resolveEntryBase,
} from "./ci-queue-entry-scope";
import { sourceImportClosure } from "./detect-route-smoke-changes";
import { GENERATORS } from "./generated-files";

markdownReaders();

type SelectorCase = {
  files: readonly string[];
  outputs: readonly ScopeOutput[];
  suiteDepth?: string;
  // What the landing deploy scope answers; it reads git, so tests pin it.
  e2eLandingRequired?: string;
  event?: string;
  title?: string;
  armed?: boolean;
};
const planSelector = <C extends SelectorCase>(cases: readonly C[]) =>
  cases.map((item) => {
    const scope = computeChangedFileScope(
      {
        changedFiles: item.files,
        comparisonBase: "",
        scopeUnknown: false,
        eventName: item.event ?? "pull_request",
        suiteDepth: item.suiteDepth ?? "fast",
        heavyOnly: false,
        prTitle: item.title ?? "",
        armed: item.armed ?? false,
      },
      {
        ...DEFAULT_DETECTORS,
        landingDeploy: () => item.e2eLandingRequired === "true",
      },
    );
    return {
      item,
      plan: item.outputs.map((output) => scope[output]),
    };
  });
const runSelector = (
  files: readonly string[],
  outputs: readonly ScopeOutput[],
  suiteDepth = "fast",
  e2eLandingRequired = "false",
  event = "pull_request",
  title = "",
) =>
  planSelector([
    { files, outputs, suiteDepth, e2eLandingRequired, event, title },
  ])[0]!.plan;

const detectorInput = (eventName: string): ChangedFileScopeInput => ({
  changedFiles: ["apps/api/src/server.ts"],
  comparisonBase: "base",
  scopeUnknown: false,
  eventName,
  suiteDepth: "fast",
  heavyOnly: false,
  prTitle: "",
});

const detectors = (
  overrides: Partial<ChangedFileScopeDetectors> = {},
): ChangedFileScopeDetectors => ({
  packageChecks: () => true,
  landingBuild: () => false,
  landingDeploy: () => false,
  desktopBrowser: () => false,
  desktopRustDefinition: () => false,
  desktopRustPackages: () => false,
  ...overrides,
});

test("one plan asks the disk about a path once or twice, however often it is imported", () => {
  const run = Bun.spawnSync(
    [
      process.execPath,
      nodePath.join(import.meta.dir, "__fixtures__/count-plan-file-lookups.ts"),
    ],
    { cwd: nodePath.resolve(import.meta.dir, ".."), stderr: "pipe" },
  );
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  const { paths, lookups } = v.parse(
    v.object({ paths: v.number(), lookups: v.number() }),
    JSON.parse(run.stdout.toString().trim().split("\n").at(-1) ?? ""),
  );
  // The whole import graph of the API, not an early return.
  expect(paths).toBeGreaterThan(1000);
  expect(lookups).toBeLessThan(2 * paths);
});

test("pull requests and merge groups fail closed when package detection is unavailable or malformed", () => {
  for (const eventName of ["pull_request", "merge_group"]) {
    for (const { packageChecks, expected } of [
      { packageChecks: () => false, expected: "false" },
      { packageChecks: () => true, expected: "true" },
      {
        packageChecks: () => {
          throw new Error("package detector unavailable");
        },
        expected: "true",
      },
      { packageChecks: () => "invalid", expected: "true" },
    ]) {
      const scope = computeChangedFileScope(
        detectorInput(eventName),
        detectors({ packageChecks }),
      );
      expect(scope.package_checks_required).toBe(expected);
    }
  }
});

test("a ci.yml or package.json change runs the desktop Rust jobs only when it changes what they run", () => {
  for (const file of [".github/workflows/ci.yml", "package.json"]) {
    for (const { desktopRustDefinition, expected } of [
      { desktopRustDefinition: () => false, expected: "false" },
      { desktopRustDefinition: () => true, expected: "true" },
      {
        desktopRustDefinition: () => {
          throw new Error("base unreadable");
        },
        expected: "true",
      },
      { desktopRustDefinition: () => "invalid", expected: "true" },
    ]) {
      const scope = computeChangedFileScope(
        { ...detectorInput("pull_request"), changedFiles: [file] },
        detectors({ desktopRustDefinition }),
      );
      expect(
        { file, required: scope.desktop_rust_checks_required },
        String(desktopRustDefinition),
      ).toEqual({ file, required: expected });
    }
  }
  let consulted = false;
  computeChangedFileScope(
    { ...detectorInput("pull_request"), changedFiles: ["docs/guide.md"] },
    detectors({
      desktopRustDefinition: () => {
        consulted = true;
        return true;
      },
    }),
  );
  expect(consulted).toBe(false);
});

const gatedWorkflow = ({
  rustRun = "cargo test",
  otherRun = "bun test",
  extraJob = "",
  header = "",
} = {}) =>
  [
    header,
    "jobs:",
    "  desktop-rust-tests:",
    "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
    "    steps:",
    `      - run: ${rustRun}`,
    "  ci-checks:",
    "    steps:",
    `      - run: ${otherRun}`,
    extraJob,
    "",
  ].join("\n");

const MANIFEST = JSON.stringify({
  packageManager: "bun@1.4.5",
  engines: { bun: ">=1.4.5" },
  scripts: { lint: "oxlint" },
  devDependencies: { oxlint: "1.0.0" },
});

type DefinitionFiles = { workflow?: string; manifest?: string };

/** The planner's Rust scope when ci.yml and package.json change. */
const rustScope = (base: DefinitionFiles, head: DefinitionFiles) =>
  computeChangedFileScope(
    {
      ...detectorInput("pull_request"),
      changedFiles: [".github/workflows/ci.yml", "package.json"],
    },
    detectors({
      desktopRustDefinition: (range) =>
        desktopRustDefinitionChanged({
          ...range,
          read: (revision, file) => {
            const side = revision === range.base ? base : head;
            return file === "package.json"
              ? (side.manifest ?? MANIFEST)
              : (side.workflow ?? gatedWorkflow());
          },
        }),
    }),
  ).desktop_rust_checks_required;

const rustScopeForWorkflow = (base: string, head: string) =>
  rustScope({ workflow: base }, { workflow: head });

const rustScopeForManifest = (head: Record<string, unknown>) =>
  rustScope(
    {},
    { manifest: JSON.stringify({ ...JSON.parse(MANIFEST), ...head }) },
  );

test.each([
  ["single-quoted", "needs['ci-plan'].outputs['desktop_rust_checks_required']"],
  ["double-quoted", 'needs["ci-plan"].outputs["desktop_rust_checks_required"]'],
  ["mixed", "needs[ 'ci-plan' ].outputs.desktop_rust_checks_required"],
])(
  "a job gated through the %s index form counts as a desktop Rust job",
  (_label, reference) => {
    const workflow = (run: string) =>
      [
        "jobs:",
        "  desktop-rust-indexed:",
        `    if: \${{ ${reference} == 'true' }}`,
        "    steps:",
        `      - run: ${run}`,
        "",
      ].join("\n");

    expect(Object.keys(desktopRustJobs(workflow("cargo test")))).toEqual([
      "desktop-rust-indexed",
    ]);
    expect(
      rustScopeForWorkflow(
        workflow("cargo test"),
        workflow("cargo test --locked"),
      ),
    ).toBe("true");
  },
);

test("the desktop Rust jobs run when a gated job changes, appears or disappears", () => {
  const base = gatedWorkflow();
  expect(rustScopeForWorkflow(base, base)).toBe("false");
  expect(
    rustScopeForWorkflow(base, gatedWorkflow({ otherRun: "bun test --bail" })),
  ).toBe("false");
  expect(
    rustScopeForWorkflow(
      base,
      gatedWorkflow({ rustRun: "cargo test --locked" }),
    ),
  ).toBe("true");
  const gatedJob = [
    "  desktop-rust-lint:",
    "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
    "    steps:",
    "      - run: cargo clippy",
  ].join("\n");
  expect(
    rustScopeForWorkflow(base, gatedWorkflow({ extraJob: gatedJob })),
  ).toBe("true");
  expect(
    rustScopeForWorkflow(gatedWorkflow({ extraJob: gatedJob }), base),
  ).toBe("true");
});

test.each([
  ["defaults", "defaults:\n  run:\n    shell: sh"],
  ["env", "env:\n  CI_STRICT: '1'"],
  ["permissions", "permissions:\n  contents: write"],
])(
  "the desktop Rust jobs run when the workflow %s they inherit change",
  (_label, header) => {
    expect(
      rustScopeForWorkflow(gatedWorkflow(), gatedWorkflow({ header })),
    ).toBe("true");
  },
);

test("the desktop Rust jobs ignore workflow keys jobs do not inherit", () => {
  expect(
    rustScopeForWorkflow(
      gatedWorkflow(),
      gatedWorkflow({ header: "concurrency:\n  group: ci\nname: CI" }),
    ),
  ).toBe("false");
});

test("the desktop Rust jobs run when the Bun version package.json names changes", () => {
  expect(rustScopeForManifest({ packageManager: "bun@1.4.6" })).toBe("true");
  expect(rustScopeForManifest({ engines: { bun: ">=1.4.6" } })).toBe("true");
  expect(
    rustScopeForManifest({
      scripts: { lint: "oxlint --deny-warnings" },
      devDependencies: { oxlint: "1.1.0" },
    }),
  ).toBe("false");
});

test("the desktop Rust jobs run when ci.yml or package.json does not parse", () => {
  expect(rustScopeForWorkflow(gatedWorkflow(), "jobs: [unclosed")).toBe("true");
  expect(rustScopeForWorkflow(gatedWorkflow(), "name: no jobs\n")).toBe("true");
  expect(rustScope({}, { manifest: "{ unclosed" })).toBe("true");
});

test("the desktop Rust definition comparison ignores key order", () => {
  const head = gatedWorkflow().replace(
    "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'\n    steps:\n      - run: cargo test",
    () =>
      "    steps:\n      - run: cargo test\n    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
  );
  expect(head).not.toBe(gatedWorkflow());
  expect(rustScopeForWorkflow(gatedWorkflow(), head)).toBe("false");
});

type LockVersions = {
  loaded?: string;
  transitive?: string;
  unrelated?: string;
  nested?: string;
  peer?: string;
  typescript?: string;
  /** null leaves the entry out. */
  contractEntry?: string | null;
  contractLoadedRange?: string;
  contractOtherRange?: string;
};

/**
 * A bun.lock, trailing commas included. @stll/api and the workspace package
 * @fixture/contract load `loaded`, which depends on `transitive` and the
 * required peer `peer`, with `typescript` an optional peer; `unrelated`
 * installs its own copy of `loaded` below it.
 */
const lockText = ({
  loaded = "1.0.0",
  transitive = "1.0.0",
  unrelated = "1.0.0",
  nested = "0.9.0",
  peer = "1.0.0",
  typescript = "5.0.0",
  contractEntry = "@fixture/contract@workspace:packages/contract",
  contractLoadedRange = "^1.0.0",
  contractOtherRange = "^1.0.0",
}: LockVersions = {}) => {
  const lock = {
    lockfileVersion: 1,
    workspaces: {
      "": { name: "root", devDependencies: { typescript: "^5.0.0" } },
      "apps/api": {
        name: "@stll/api",
        dependencies: {
          "@fixture/contract": "workspace:*",
          loaded: "^1.0.0",
          unrelated: "^1.0.0",
        },
      },
      "packages/contract": {
        name: "@fixture/contract",
        dependencies: {
          loaded: contractLoadedRange,
          unrelated: contractOtherRange,
        },
      },
    },
    packages: {
      "@stll/api": ["@stll/api@workspace:apps/api"],
      ...(contractEntry === null
        ? {}
        : { "@fixture/contract": [contractEntry] }),
      loaded: [
        `loaded@${loaded}`,
        "",
        {
          dependencies: { transitive: "^1.0.0" },
          peerDependencies: { peer: "^1.0.0", typescript: ">=5" },
          optionalPeers: ["typescript"],
        },
        `sha512-loaded-${loaded}`,
      ],
      transitive: [
        `transitive@${transitive}`,
        "",
        {},
        `sha512-transitive-${transitive}`,
      ],
      peer: [`peer@${peer}`, "", {}, `sha512-peer-${peer}`],
      typescript: [
        `typescript@${typescript}`,
        "",
        {},
        `sha512-typescript-${typescript}`,
      ],
      unrelated: [
        `unrelated@${unrelated}`,
        "",
        { dependencies: { loaded: "^0.9.0" } },
        `sha512-unrelated-${unrelated}`,
      ],
      "unrelated/loaded": [
        `loaded@${nested}`,
        "",
        {},
        `sha512-loaded-${nested}`,
      ],
    },
  };
  // bun.lock closes every non-empty object and array with a trailing comma.
  return `${JSON.stringify(lock, null, 2).replaceAll(/\n(\s*)([}\]])/gu, ",\n$1$2")}\n`;
};

type PackageRevision = {
  lock?: string;
  patchedLock?: boolean;
  patch?: string;
  /** Workspace manifest overrides, by path. */
  manifests?: Record<string, string>;
};

const CONTRACT_MANIFEST = {
  name: "@fixture/contract",
  version: "1.0.0",
  type: "module",
  exports: { ".": "./src/index.ts" },
  scripts: { build: "tsc" },
  dependencies: { loaded: "^1.0.0", unrelated: "^1.0.0" },
  devDependencies: { tooling: "^1.0.0" },
};

const WORKSPACE_MANIFESTS: Record<string, string> = {
  "apps/api/package.json": JSON.stringify({
    name: "@stll/api",
    dependencies: {
      "@fixture/contract": "workspace:*",
      loaded: "^1.0.0",
      unrelated: "^1.0.0",
    },
  }),
  "packages/contract/package.json": JSON.stringify(CONTRACT_MANIFEST),
};

const contractManifest = (overrides: Record<string, unknown>) => ({
  manifests: {
    "packages/contract/package.json": JSON.stringify({
      ...CONTRACT_MANIFEST,
      ...overrides,
    }),
  },
});

const PATCHED_LOCK = lockText().replace(
  '"packages": {',
  () =>
    '"patchedDependencies": { "transitive@1.0.0": "patches/transitive@1.0.0.patch", },\n  "packages": {',
);

/** The planner's Rust scope when the given install inputs change. */
const rustScopeForLock = (
  base: PackageRevision,
  head: PackageRevision,
  changedFiles: readonly string[] = ["bun.lock"],
) =>
  computeChangedFileScope(
    { ...detectorInput("pull_request"), changedFiles },
    detectors({
      desktopRustPackages: (range) =>
        desktopRustPackagesChanged({
          ...range,
          packages: ["loaded"],
          workspaces: { "apps/api": [], "packages/contract": ["."] },
          read: (revision, file) => {
            const side = revision === range.base ? base : head;
            if (file.startsWith("patches/")) {
              return side.patch ?? "patch";
            }
            if (file.endsWith("package.json")) {
              const manifest =
                side.manifests?.[file] ?? WORKSPACE_MANIFESTS[file];
              if (manifest === undefined) {
                return panic(`unexpected manifest read ${file}`);
              }
              return manifest;
            }
            return (
              side.lock ??
              (side.patchedLock === true ? PATCHED_LOCK : lockText())
            );
          },
        }),
    }),
  ).desktop_rust_checks_required;

test("a lockfile change runs the desktop Rust jobs only when it moves a package they load", () => {
  expect(rustScopeForLock({}, {})).toBe("false");
  expect(rustScopeForLock({}, { lock: lockText({ loaded: "1.1.0" }) })).toBe(
    "true",
  );
  expect(
    rustScopeForLock({}, { lock: lockText({ transitive: "1.0.1" }) }),
  ).toBe("true");
  expect(rustScopeForLock({}, { lock: lockText({ nested: "0.9.1" }) })).toBe(
    "true",
  );
  expect(rustScopeForLock({}, { lock: lockText({ unrelated: "2.0.0" }) })).toBe(
    "false",
  );
});

test("a lockfile change runs the desktop Rust jobs when a required peer moves, but not an optional one", () => {
  expect(rustScopeForLock({}, { lock: lockText({ peer: "1.1.0" }) })).toBe(
    "true",
  );
  expect(
    rustScopeForLock({}, { lock: lockText({ typescript: "5.1.0" }) }),
  ).toBe("false");
});

test("a lockfile change runs the desktop Rust jobs when a workspace package they load moves", () => {
  expect(
    rustScopeForLock(
      {},
      {
        lock: lockText({
          contractEntry: "@fixture/contract@workspace:packages/moved",
        }),
      },
    ),
  ).toBe("true");
  expect(
    rustScopeForLock({}, { lock: lockText({ contractEntry: null }) }),
  ).toBe("true");
});

test("a lockfile change runs the desktop Rust jobs when a loaded workspace's range for a loaded package changes", () => {
  expect(
    rustScopeForLock({}, { lock: lockText({ contractLoadedRange: "^1.0.1" }) }),
  ).toBe("true");
  expect(
    rustScopeForLock({}, { lock: lockText({ contractOtherRange: "^2.0.0" }) }),
  ).toBe("false");
});

test("a patch change runs the desktop Rust jobs only when it patches a package they load", () => {
  const patchedBase = { patchedLock: true, patch: "before" };
  expect(
    rustScopeForLock(patchedBase, { patchedLock: true, patch: "after" }, [
      "patches/transitive@1.0.0.patch",
    ]),
  ).toBe("true");
  expect(
    rustScopeForLock(patchedBase, patchedBase, ["patches/other@1.0.0.patch"]),
  ).toBe("false");
});

test("the desktop Rust jobs run when the lockfile does not parse or lacks a package they load", () => {
  expect(rustScopeForLock({}, { lock: '{ "packages": { unclosed' })).toBe(
    "true",
  );
  expect(rustScopeForLock({}, { lock: "[]" })).toBe("true");
  expect(
    rustScopeForLock(
      {},
      {
        lock: lockText().replace('"loaded": [', '"renamed": ['),
      },
    ),
  ).toBe("true");
  expect(
    rustScopeForLock(
      {},
      {
        lock: lockText().replace('"name": "@fixture/contract"', '"name": "x"'),
      },
    ),
  ).toBe("true");
});

test.each(["bunfig.toml", ".npmrc"])(
  "a change to Bun's root setting %s runs the desktop Rust jobs",
  (file) => {
    expect(
      computeChangedFileScope(
        { ...detectorInput("pull_request"), changedFiles: [file] },
        detectors(),
      ).desktop_rust_checks_required,
    ).toBe("true");
  },
);

const CONTRACT_CHANGE = ["packages/contract/package.json"];

test("a loaded workspace manifest change runs the desktop Rust jobs only when it changes how its modules resolve", () => {
  for (const overrides of [
    { exports: { ".": "./dist/index.js" } },
    { imports: { "#internal": "./src/internal.ts" } },
    { main: "./dist/index.js" },
    { type: "commonjs" },
    { name: "@fixture/renamed" },
    { dependencies: { loaded: "^1.1.0", unrelated: "^1.0.0" } },
  ]) {
    expect(
      rustScopeForLock({}, contractManifest(overrides), CONTRACT_CHANGE),
      JSON.stringify(overrides),
    ).toBe("true");
  }
  for (const overrides of [
    { version: "1.1.0" },
    { scripts: { build: "tsc -b" } },
    { exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" } },
    { devDependencies: { tooling: "^2.0.0" } },
    { dependencies: { loaded: "^1.0.0", unrelated: "^2.0.0" } },
  ]) {
    expect(
      rustScopeForLock({}, contractManifest(overrides), CONTRACT_CHANGE),
      JSON.stringify(overrides),
    ).toBe("false");
  }
});

test("the desktop Rust jobs run when a loaded workspace manifest does not parse", () => {
  expect(
    rustScopeForLock(
      {},
      { manifests: { "packages/contract/package.json": "{ unclosed" } },
      CONTRACT_CHANGE,
    ),
  ).toBe("true");
});

test("only an install input or a workspace manifest consults the desktop Rust package detector", () => {
  const consulted: string[] = [];
  for (const file of [
    "bun.lock",
    "package.json",
    "patches/x.patch",
    "packages/contract/package.json",
    "docs/guide.md",
    "docs/package.json.md",
  ]) {
    computeChangedFileScope(
      { ...detectorInput("pull_request"), changedFiles: [file] },
      detectors({
        desktopRustPackages: () => {
          consulted.push(file);
          return false;
        },
      }),
    );
  }
  expect(consulted).toEqual([
    "bun.lock",
    "package.json",
    "patches/x.patch",
    "packages/contract/package.json",
  ]);
});

test("the repository lockfile installs every package the desktop Rust jobs load", () => {
  const root = nodePath.resolve(import.meta.dir, "..");
  const read = (_revision: string, file: string) =>
    readFileSync(nodePath.join(root, file), "utf-8");

  expect(DESKTOP_RUST_PACKAGES.length).toBeGreaterThan(0);
  expect(desktopRustPackagesChanged({ base: "base", head: "HEAD", read })).toBe(
    false,
  );
});

test("documentation and landing detector failures widen their workflow scopes", () => {
  for (const failure of [
    () => {
      throw new Error("detector unavailable");
    },
    () => "invalid",
  ]) {
    const documentation = computeChangedFileScope(
      { ...detectorInput("pull_request"), changedFiles: ["docs/guide.md"] },
      detectors({ packageChecks: failure }),
    );
    expect(documentation.package_checks_required).toBe("true");

    const landing = computeChangedFileScope(
      { ...detectorInput("pull_request"), changedFiles: ["docs/guide.md"] },
      detectors({ landingBuild: failure }),
    );
    expect(landing.landing_build_required).toBe("true");

    const deploy = computeChangedFileScope(
      { ...detectorInput("pull_request"), changedFiles: ["docs/guide.md"] },
      detectors({ landingBuild: () => true, landingDeploy: failure }),
    );
    expect(deploy.e2e_landing_required).toBe("true");
    expect(deploy.landing_build_required).toBe("false");
  }
});

test("an armed pull request builds the landing at merge-group scope", () => {
  const scope = (armed: boolean) =>
    computeChangedFileScope(
      {
        ...detectorInput("pull_request"),
        // A landing input outside e2e-landing, which builds the landing itself.
        changedFiles: ["docs/changelog/v1.md"],
        armed,
      },
      detectors({ landingBuild: () => false, landingDeploy: () => false }),
    ).landing_build_required;
  expect(scope(false)).toBe("false");
  expect(scope(true)).toBe("true");
});

// The path list covers the landing's own tree; the deploy scope adds every
// workspace it depends on, transitively, and the packages they resolve to.
test("e2e-landing follows the landing's whole dependency graph", () => {
  const ranges: unknown[] = [];
  const scope = computeChangedFileScope(
    { ...detectorInput("pull_request"), changedFiles: ["docs/guide.md"] },
    detectors({
      landingBuild: () => true,
      landingDeploy: (range) => {
        ranges.push(range);
        return true;
      },
    }),
  );
  expect(ranges).toEqual([{ base: "base", head: "HEAD" }]);
  expect(scope.e2e_landing_required).toBe("true");
  expect(scope.landing_build_required).toBe("false");
});

test("graph detectors read the dependency-classified file list", () => {
  const changed: (readonly string[])[] = [];
  computeChangedFileScope(
    {
      ...detectorInput("pull_request"),
      changedFiles: ["bun.lock"],
      dependencyScope: {
        type: "runtime",
        files: ["apps/desktop/src/mainview/app.ts"],
      },
    },
    detectors({
      desktopBrowser: (options) => {
        changed.push(options.changed);
        return false;
      },
    }),
  );
  expect(changed).toEqual([["apps/desktop/src/mainview/app.ts"]]);
});

test("desktop browser detector failures and malformed results cannot skip the PR leg", () => {
  for (const failure of [
    () => {
      throw new Error("desktop browser detector unavailable");
    },
    () => "invalid",
  ]) {
    const scope = computeChangedFileScope(
      detectorInput("pull_request"),
      detectors({ desktopBrowser: failure }),
    );
    expect(scope.desktop_browser_required).toBe("true");
  }
});

const IMAGE_SMOKE_OUTPUTS = [
  "api_image_smoke_required",
  "web_image_smoke_required",
] as const;

const imageSmokePlan = (files: readonly string[]) =>
  runSelector(files, IMAGE_SMOKE_OUTPUTS);

const releaseExtraFiles = fc.array(fc.string(), { maxLength: 8 });

test("every release requires both final image smokes regardless of other changed paths", async () => {
  const cases = (
    await drawPropertySamples(releaseExtraFiles, { numRuns: 30 })
  ).flatMap(({ value: files, label }) => {
    const safeFiles = files.filter((file) => !file.includes("\0"));
    return [
      ["VERSION", ...safeFiles],
      [...safeFiles, "VERSION"],
    ].map((changed) => ({
      files: changed,
      outputs: IMAGE_SMOKE_OUTPUTS,
      label,
    }));
  });
  for (const { item, plan } of planSelector(cases)) {
    expect(plan, `${item.label} ${JSON.stringify(item.files)}`).toEqual([
      "true",
      "true",
    ]);
  }
}, 30_000);

test("API image construction and smoke orchestration changes require the final image", () => {
  const block = GENERATORS.find(
    ({ id }) => id === "api-image-install-tooling",
  )?.blocks?.at(0);
  if (block === undefined) {
    panic("Missing API install tooling generator");
  }
  const dockerfile = readFileSync(
    new URL(`../${block.path}`, import.meta.url),
    "utf-8",
  );
  const copies = dockerfile.slice(
    dockerfile.indexOf(block.begin),
    dockerfile.indexOf(block.end),
  );
  const toolingFiles = [...copies.matchAll(/^COPY (\S+) \S+$/gmu)].map(
    (match) => match.at(1) ?? panic("Missing generated COPY source"),
  );
  expect(toolingFiles.length).toBeGreaterThan(0);
  for (const file of [
    "apps/api/Dockerfile",
    "scripts/smoke-api-image.sh",
    ".dockerignore",
    ".github/workflows/ci.yml",
    ".github/workflows/release.yml",
    ...toolingFiles,
  ]) {
    expect(imageSmokePlan([file]).at(0), file).toBe("true");
  }
});

test("Docker context changes require both final image smokes", () => {
  expect(imageSmokePlan([".dockerignore"])).toEqual(["true", "true"]);
});

test("base image pull changes require every image build", () => {
  for (const file of ["scripts/pull-base-images.sh", "scripts/retry.sh"]) {
    expect(
      runSelector(
        [file],
        [
          "api_image_smoke_required",
          "web_image_smoke_required",
          "legal_atlas_image_required",
          "agent_sandbox_docker_required",
        ],
      ),
      file,
    ).toEqual(["true", "true", "true", "true"]);
  }
});

const unrelatedDocNames = fc.array(fc.uuid(), { maxLength: 8 });

test("unrelated paths do not schedule final image smokes", async () => {
  expect(imageSmokePlan([])).toEqual(["false", "false"]);
  const cases = (
    await drawPropertySamples(unrelatedDocNames, { numRuns: 30 })
  ).map(({ value: names, label }) => ({
    files: names.map((name) => `docs/${name}.md`),
    outputs: IMAGE_SMOKE_OUTPUTS,
    label,
  }));
  for (const { item, plan } of planSelector(cases)) {
    expect(plan, `${item.label} ${JSON.stringify(item.files)}`).toEqual([
      "false",
      "false",
    ]);
  }
});

test("everything the API image is built from requires the API image smoke", () => {
  for (const file of [
    "apps/api/src/server.ts",
    "apps/collab/src/index.ts",
    "apps/legal-atlas-runner/src/index.ts",
    "packages/template-packs/src/catalogue.ts",
    "patches/some-package@1.0.0.patch",
    "apps/web/package.json",
    "apps/landing/public/fonts/DMSans-Light.ttf",
    "docker/postgres/init.sql",
    "docker/postgres/prod-parity.conf",
    "docker/postgres/server.conf",
    "scripts/configure-test-postgres.sh",
    ".gitmodules",
    "bun.lock",
    "bunfig.toml",
    "package.json",
    ".npmrc",
    "turbo.json",
    "scripts/retry.sh",
  ]) {
    expect(imageSmokePlan([file]).at(0), file).toBe("true");
  }
});

test("path patterns match changed names containing newlines, tabs, quotes and backslashes", () => {
  // Bash case wildcards match every character, so a newline in a name cannot
  // move a file out of its scope.
  const unusual = 'quote"back\\slash\ttab\nnewline';
  for (const file of [
    `apps/api/src/${unusual}.ts`,
    `apps/api/src/new\nfile.ts`,
    `docker/postgres/${unusual}.sql`,
  ]) {
    expect(imageSmokePlan([file]).at(0), JSON.stringify(file)).toBe("true");
  }
});

test("paths outside the API image do not schedule its smoke", () => {
  for (const file of [
    "apps/web/src/routes/index.tsx",
    "apps/landing/src/pages/index.astro",
    "apps/landing/public/fonts/DMSans-Bold.ttf",
    "apps/desktop/src-tauri/src/main.rs",
    "docker/postgres/README.md",
    "scripts/ci-plan.test.ts",
    ".github/workflows/deploy-staging.yml",
  ]) {
    expect(imageSmokePlan([file]), file).toEqual(["false", "false"]);
  }
  // Ordinary API source is covered by the API image alone.
  expect(imageSmokePlan(["apps/api/src/server.ts"])).toEqual(["true", "false"]);
});

const generatedOutputGuardPlan = (
  files: readonly string[],
  suiteDepth = "fast",
) =>
  runSelector(
    files,
    ["web_api_types_required", "published_exports_required"],
    suiteDepth,
  );

test("the generated-output guards run when their inputs change", () => {
  for (const file of [
    "packages/sha256/src/index.ts",
    "packages/api-contract/src/index.ts",
    "patches/some-package@1.0.0.patch",
    "bun.lock",
    "bunfig.toml",
    "package.json",
    ".github/workflows/ci.yml",
    ".npmrc",
  ]) {
    expect(generatedOutputGuardPlan([file]), file).toEqual(["true", "true"]);
  }
  for (const file of [
    "apps/api/src/server.ts",
    "apps/api/tsconfig.json",
    "apps/web/package.json",
    "apps/web/src/generated/api-routes.gen.ts",
    "types/wasm.d.ts",
  ]) {
    expect(generatedOutputGuardPlan([file]), file).toEqual(["true", "false"]);
  }
  // Web and UI sources are outside the API type graph the generator reads, so
  // they no longer run the API types guard (the published-exports guard still
  // follows packages).
  expect(generatedOutputGuardPlan(["apps/web/src/routes/index.tsx"])).toEqual([
    "false",
    "false",
  ]);
  expect(generatedOutputGuardPlan(["packages/ui/src/button.tsx"])).toEqual([
    "false",
    "true",
  ]);
  for (const file of [
    "scripts/check-published-exports.ts",
    "scripts/prepare-publish.ts",
    "scripts/publish-declarations.ts",
    "scripts/pack-reproducibly.sh",
    "scripts/check-publish-reproducibility.sh",
    "scripts/publish-packages.ts",
    "scripts/generate-npm-release-jobs.ts",
    "scripts/stella-shared-ref.ts",
    "scripts/publish-manifest.ts",
    "scripts/published-export-guards.ts",
  ]) {
    expect(generatedOutputGuardPlan([file]), file).toEqual(["false", "true"]);
  }
});

test("the generated-output guards skip unrelated pull requests but never full depth", () => {
  for (const file of [
    "apps/landing/src/pages/index.astro",
    "scripts/typecheck-baseline.json",
    "docs/changelog/x.md",
  ]) {
    expect(generatedOutputGuardPlan([file]), file).toEqual(["false", "false"]);
    expect(generatedOutputGuardPlan([file], "full"), file).toEqual([
      "true",
      "true",
    ]);
  }
});

test("route tree freshness follows route inputs and full-depth runs", () => {
  for (const file of [
    "apps/web/src/routes/index.tsx",
    "apps/web/src/routes/law/route.tsx",
    "apps/web/vite.config.ts",
    "apps/web/route-tree.config.ts",
    "apps/web/scripts/generate-route-tree.ts",
    "apps/web/src/routeTree.gen.ts",
    "bun.lock",
  ]) {
    expect(runSelector([file], ["route_tree_required"]), file).toEqual([
      "true",
    ]);
  }
  expect(runSelector(["docs/changelog/x.md"], ["route_tree_required"])).toEqual(
    ["false"],
  );
  expect(
    runSelector(["docs/changelog/x.md"], ["route_tree_required"], "full"),
  ).toEqual(["true"]);
});

test("dependency jobs follow dependency inputs and skip unrelated changes", () => {
  const dependencyInputs = [
    "scripts/dependency-audit.ts",
    "scripts/dependency-audit-baseline.json",
    "scripts/dependency-audit-assessment.ts",
    "scripts/dependency-audit-acceptance.ts",
    "scripts/check-trusted-dependencies.ts",
    "scripts/retry.sh",
    "bun.lock",
    "package.json",
    "apps/web/package.json",
    "bunfig.toml",
    "patches/example.patch",
    "Cargo.lock",
    "apps/desktop/Cargo.toml",
    "pyproject.toml",
    "uv.lock",
    "requirements.txt",
    ".github/workflows/ci.yml",
    ".github/actions/example/action.yml",
    "action.yml",
    "action.yaml",
  ];
  const cases = [
    ...dependencyInputs.map((file) => ({ files: [file], expected: "true" })),
    { files: ["apps/web/src/example.ts"], expected: "false" },
  ];
  for (const { item, plan } of planSelector(
    cases.map(({ files }) => ({
      files,
      outputs: ["dependency_changes_required"] as const,
    })),
  )) {
    const expected = cases.find(({ files }) => files[0] === item.files[0]);
    if (!expected) {
      throw new TypeError(
        `Missing dependency selector case: ${String(item.files[0])}`,
      );
    }
    expect(plan, item.files[0]).toEqual([expected.expected]);
  }
});

test("wide scopes plan dependency checks only for events that run them", () => {
  const wide = (eventName: string) =>
    computeChangedFileScope({
      changedFiles: [],
      comparisonBase: "",
      scopeUnknown: true,
      eventName,
      suiteDepth: "fast",
      heavyOnly: false,
      prTitle: "",
    }).dependency_changes_required;
  expect(wide("workflow_dispatch")).toBe("false");
  for (const eventName of ["pull_request", "merge_group"]) {
    expect(wide(eventName), eventName).toBe("true");
  }
});

test("migration checks follow migration inputs and skip unrelated changes", () => {
  for (const file of [
    "apps/api/drizzle/0001_example.sql",
    "apps/api/src/db/schema.ts",
    "scripts/check-migrations.sh",
    "docker/postgres/init.sql",
    ".github/workflows/ci.yml",
  ]) {
    expect(runSelector([file], ["database_migrations_required"]), file).toEqual(
      ["true"],
    );
  }
  expect(
    runSelector(["apps/web/src/example.ts"], ["database_migrations_required"]),
  ).toEqual(["false"]);
});

test("migration detector skips only on a successful explicit false answer", () => {
  const root = mkdtempSync(nodePath.join(tmpdir(), "migration-detector-"));
  mkdirSync(nodePath.join(root, "scripts"));
  try {
    for (const { answer, exitCode, expected } of [
      { answer: "false", exitCode: 0, expected: "false" },
      { answer: "true", exitCode: 0, expected: "true" },
      { answer: "false", exitCode: 1, expected: "true" },
      { answer: "unknown", exitCode: 0, expected: "true" },
      { answer: "", exitCode: 0, expected: "true" },
    ]) {
      writeFileSync(
        nodePath.join(root, "scripts/detect-security-workflow-changes.sh"),
        `printf '%s\n' '${answer}'\nexit ${exitCode}\n`,
      );
      const scope = computeChangedFileScope({
        ...detectorInput("pull_request"),
        changedFiles: ["README.md"],
        root,
      });
      expect(scope.database_migrations_required, `${answer}/${exitCode}`).toBe(
        expected,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("migration detector crashes fall back and emit a typed infrastructure annotation", () => {
  const root = mkdtempSync(nodePath.join(tmpdir(), "migration-detector-"));
  mkdirSync(nodePath.join(root, "scripts"));
  writeFileSync(
    nodePath.join(root, "scripts/detect-security-workflow-changes.sh"),
    "printf '%s\\n' unknown\n",
  );
  const lines: string[] = [];
  const original = console.log;
  console.log = (...values) => {
    lines.push(values.join(" "));
  };
  try {
    const scope = computeChangedFileScope({
      ...detectorInput("pull_request"),
      changedFiles: ["README.md"],
      root,
    });
    expect(scope.database_migrations_required).toBe("true");
    expect(lines.join("\n")).toContain(
      'kind=infra class=scope-detector detector="migration change"',
    );
  } finally {
    console.log = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test("service suite scope without an API manifest uses checkout runner metadata", () => {
  const root = mkdtempSync(nodePath.join(tmpdir(), "service-suite-scope-"));
  const checkout = nodePath.resolve(import.meta.dirname, "..");
  mkdirSync(nodePath.join(root, "apps/api"), { recursive: true });
  mkdirSync(nodePath.join(root, "apps"), { recursive: true });
  for (const entry of ["src", "scripts"]) {
    symlinkSync(
      nodePath.join(checkout, "apps/api", entry),
      nodePath.join(root, "apps/api", entry),
    );
  }
  symlinkSync(
    nodePath.join(checkout, "apps/collab"),
    nodePath.join(root, "apps/collab"),
  );
  symlinkSync(
    nodePath.join(checkout, "packages"),
    nodePath.join(root, "packages"),
  );
  symlinkSync(
    nodePath.join(checkout, "package.json"),
    nodePath.join(root, "package.json"),
  );
  const lines: string[] = [];
  const original = console.log;
  console.log = (...values) => {
    lines.push(values.join(" "));
  };
  try {
    expect(failClosedServiceSuites(["README.md"], root)).toEqual({
      postgres: true,
      corpus: true,
      valkey: true,
      collab: false,
      devSeed: false,
    });
    expect(lines.join("\n")).not.toContain("kind=infra class=scope-detector");
  } finally {
    console.log = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test("service suite detector crashes fall back and emit a typed infrastructure annotation", () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...values) => {
    lines.push(values.join(" "));
  };
  try {
    const plan = failClosedServiceSuites([], undefined, () => {
      throw new Error("forced detector crash");
    });
    expect(Object.values(plan).every(Boolean)).toBe(true);
    expect(lines.join("\n")).toContain(
      'kind=infra class=scope-detector detector="service suite"',
    );
  } finally {
    console.log = original;
  }
});

test("the lockfile release-age guard follows every tracked lockfile", () => {
  for (const file of [
    "bun.lock",
    ".claude/mcp/bun.lock",
    "tools/nested/bun.lock",
    "apps/desktop/src-tauri/Cargo.lock",
    "packages/scan-engine/Cargo.lock",
    "packages/scan-engine/Cargo.toml",
    ".cargo/config.toml",
    "scripts/check-lockfile-release-ages.ts",
    "scripts/check-lockfile-release-ages.test.ts",
    "scripts/check-stll-quarantine-excludes.ts",
    "scripts/crates-io-release-age.ts",
  ]) {
    expect(runSelector([file], ["lockfile_ages_required"]), file).toEqual([
      "true",
    ]);
  }
  for (const file of [
    "package.json",
    "bunfig.toml",
    "apps/web/package.json",
    "docs/bun.lock.md",
    "packages/scan-engine/src/lib.rs",
  ]) {
    expect(runSelector([file], ["lockfile_ages_required"]), file).toEqual([
      "false",
    ]);
  }
});

test("Rust setup changes select desktop, Windows and WebAssembly jobs", () => {
  for (const file of [
    ".github/actions/setup-rust/action.yml",
    ".github/actions/setup-rust/setup.sh",
    "scripts/retry.sh",
  ]) {
    expect(
      runSelector(
        [file],
        [
          "desktop_rust_checks_required",
          "desktop_windows_dry_run_required",
          "scan_engine_wasm_required",
        ],
      ),
      file,
    ).toEqual(["true", "true", "true"]);
  }
});

test("desktop Windows dry run follows release inputs and skips unrelated changes", () => {
  const output = "desktop_windows_dry_run_required";
  for (const file of [
    "VERSION",
    ".github/workflows/release-desktop.yml",
    ".github/actions/desktop-windows-build/action.yml",
    "scripts/desktop-release-step.ts",
    "apps/desktop/src-tauri/tauri.conf.json",
  ]) {
    expect(runSelector([file], [output]), file).toEqual(["true"]);
  }
  for (const file of [
    "docs/guide.md",
    "scripts/check-marketing-content.ts",
    "scripts/ci-plan.ts",
    "apps/desktop/tests/shortcut-keys.test.ts",
    "apps/desktop/e2e/smoke.spec.ts",
    "apps/desktop/src/i18n/langs/cs.json",
    "apps/desktop/src/i18n/i18n-check-baseline.json",
    "apps/desktop/src/i18n/i18n-source-lock.json",
  ]) {
    expect(runSelector([file], [output]), file).toEqual(["false"]);
  }
  for (const file of [
    "scripts/ci-windows-dry-run-result.ts",
    "scripts/wasm-toolchain.sh",
  ]) {
    expect(runSelector([file], [output]), file).toEqual(["true"]);
  }
});

test("desktop Windows dry run scopes merge groups but stays fail closed elsewhere", () => {
  const output = ["desktop_windows_dry_run_required"] as const;
  expect(
    runSelector(
      ["apps/desktop/src/mainview/app.ts"],
      output,
      "full",
      "false",
      "merge_group",
    ),
  ).toEqual(["true"]);
  expect(
    runSelector(
      ["apps/api/src/server.ts"],
      output,
      "full",
      "false",
      "merge_group",
    ),
  ).toEqual(["false"]);

  const unknown = computeChangedFileScope(
    {
      ...detectorInput("merge_group"),
      changedFiles: [],
      scopeUnknown: true,
      suiteDepth: "full",
    },
    detectors(),
  );
  expect(unknown.desktop_windows_dry_run_required).toBe("true");

  for (const input of [
    { event: "push", heavyOnly: false },
    { event: "schedule", heavyOnly: true },
  ]) {
    const scope = computeChangedFileScope(
      {
        ...detectorInput(input.event),
        changedFiles: ["apps/api/src/server.ts"],
        suiteDepth: "full",
        heavyOnly: input.heavyOnly,
      },
      detectors(),
    );
    expect(scope.desktop_windows_dry_run_required, input.event).toBe("true");
  }
});

const MatrixEntry = v.object({ runner: v.string(), platform: v.string() });

const platformsOf = (plan: readonly string[]) =>
  v
    .parse(v.array(MatrixEntry), JSON.parse(plan.at(0) ?? ""))
    .map(({ platform }) => platform)
    .toSorted();

test("a fix pull request that changes an API test plans the fix-tests-on-base check", () => {
  const plan = (event: string, title: string, files: readonly string[]) =>
    runSelector(
      files,
      ["fix_tests_on_base_required"],
      "fast",
      "false",
      event,
      title,
    )[0];
  const apiTest = "apps/api/src/handlers/chat/stream-chat.test.ts";
  for (const title of [
    "fix: keep ids",
    "fix(chat): keep ids",
    "fix(api)!: keep ids",
  ]) {
    expect(plan("pull_request", title, ["README.md", apiTest]), title).toBe(
      "true",
    );
  }
  expect(plan("pull_request", "feat(chat): keep ids", [apiTest])).toBe("false");
  expect(plan("pull_request", "fixup: keep ids", [apiTest])).toBe("false");
  expect(plan("merge_group", "", [apiTest])).toBe("false");
  expect(
    plan("pull_request", "fix(chat): keep ids", [
      "apps/api/src/handlers/chat/stream-chat.ts",
      "packages/ai/src/stream.test.ts",
    ]),
  ).toBe("false");
});

const apiSourceSiblings = fc.array(fc.uuid(), { maxLength: 4 });

test("a pull request builds the API image for arm64 unless it releases or is armed", async () => {
  const outputs = ["api_image_platforms"] as const;
  const expectations = (
    await drawPropertySamples(apiSourceSiblings, {
      numRuns: 10,
    })
  ).flatMap(({ value: names, label }) => {
    const files = ["apps/api/src/server.ts", ...names.map((n) => `${n}.ts`)];
    return [
      { files, outputs, suiteDepth: "fast", platforms: ["linux/arm64"], label },
      {
        files: [...files, "VERSION"],
        outputs,
        suiteDepth: "fast",
        platforms: ["linux/amd64", "linux/arm64"],
        label,
      },
      {
        files,
        outputs,
        suiteDepth: "full",
        platforms: ["linux/amd64", "linux/arm64"],
        label,
      },
      // An armed pull request proves the image at merge-group scope.
      {
        files,
        outputs,
        suiteDepth: "fast",
        armed: true,
        platforms: ["linux/amd64", "linux/arm64"],
        label,
      },
    ];
  });
  for (const {
    item: { files, suiteDepth, platforms, label },
    plan,
  } of planSelector(expectations)) {
    expect(
      platformsOf(plan),
      `${label} ${suiteDepth} ${JSON.stringify(files)}`,
    ).toEqual(platforms);
  }
}, 30_000);

test("changed-file scope handles former shell edge cases in process", () => {
  for (const changedPath of [
    "bun.lock",
    "package.json",
    "apps/web/e2e/unusual.spec.ts",
  ]) {
    const scope = computeChangedFileScope({
      changedFiles: [changedPath],
      comparisonBase: "base",
      scopeUnknown: false,
      eventName: "pull_request",
      suiteDepth: "fast",
      heavyOnly: false,
      prTitle: "",
    });
    expect(
      scope[
        changedPath.includes("e2e")
          ? "e2e_core_required"
          : "dependency_malware_required"
      ],
    ).toBe("true");
  }
  const unknown = computeChangedFileScope({
    changedFiles: [],
    comparisonBase: "",
    scopeUnknown: true,
    eventName: "pull_request",
    suiteDepth: "fast",
    heavyOnly: false,
    prTitle: "",
  });
  expect(unknown.dependency_malware_required).toBe("true");
  expect(unknown.e2e_core_required).toBe("true");
  expect(unknown.service_suites_pr_required).toBe("true");
});

test("the real changed-file step preserves paths and fails closed on git failures", () => {
  const directory = mkdtempSync(nodePath.join(tmpdir(), "ci-plan-scope-"));
  const repository = nodePath.join(directory, "repository");
  const output = nodePath.join(directory, "output");
  mkdirSync(repository);
  symlinkSync(
    new URL("../scripts", import.meta.url),
    nodePath.join(repository, "scripts"),
  );
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-C", repository, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "CI test",
        GIT_AUTHOR_EMAIL: "ci@example.invalid",
        GIT_COMMITTER_NAME: "CI test",
        GIT_COMMITTER_EMAIL: "ci@example.invalid",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  try {
    expect(git("init", "--quiet", "--initial-branch=main").exitCode).toBe(0);
    writeFileSync(nodePath.join(repository, "README.md"), "base\n");
    git("add", "README.md");
    git("commit", "--quiet", "-m", "base");
    const base = git("rev-parse", "HEAD").stdout.toString().trim();
    git("update-ref", "refs/remotes/origin/main", base);
    git("switch", "--quiet", "-c", "feature");
    const runScope = (baseRef = "main", path = process.env["PATH"] ?? "") => {
      const run = Bun.spawnSync(["bun", "scripts/ci-plan-scope.ts"], {
        cwd: repository,
        env: {
          ...process.env,
          // The planner prefers BASE_SHA and skips the diff on heavy runs;
          // pin both so the job's own values cannot change what is exercised.
          BASE_SHA: "",
          HEAVY_ONLY: "false",
          BASE_REF: baseRef,
          EVENT_NAME: "pull_request",
          GITHUB_OUTPUT: output,
          RUNNER_TEMP: directory,
          SUITE_DEPTH: "fast",
          PR_TITLE: "",
          PATH: path,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      return readFileSync(output, "utf-8");
    };
    const expectScans = (lines: string, expected: boolean) => {
      for (const outputName of [
        "dependency_malware_required",
        "e2e_core_required",
        "service_suites_pr_required",
      ]) {
        expect(lines).toContain(`${outputName}=${String(expected)}`);
      }
    };

    expectScans(runScope(), false);
    writeFileSync(nodePath.join(repository, "documentation"), "fixture\n");
    git("add", "documentation");
    git("commit", "--quiet", "-m", "unrelated change");
    expectScans(runScope(), false);

    const unusual = 'quote"back\\slash\ttab\nnewline';
    const changedPaths = [
      nodePath.join("fixtures", unusual, "bun.lock"),
      nodePath.join("fixtures", unusual, "package.json"),
      nodePath.join("apps", "web", "e2e", `${unusual}.spec.ts`),
    ];
    for (const changedPath of changedPaths) {
      mkdirSync(nodePath.dirname(nodePath.join(repository, changedPath)), {
        recursive: true,
      });
      writeFileSync(nodePath.join(repository, changedPath), "fixture\n");
    }
    git("add", "--", ...changedPaths);
    git("commit", "--quiet", "-m", "unusual paths");
    const unusualOutput = runScope();
    expect(unusualOutput).toContain("dependency_malware_required=true");
    expect(unusualOutput).toContain("e2e_core_required=true");
    expect(
      readFileSync(nodePath.join(directory, "api-test-changed-paths"), "utf-8")
        .split("\0")
        .filter(Boolean)
        .toSorted(),
    ).toEqual(["documentation", ...changedPaths].toSorted());

    expectScans(runScope("missing-base"), true);
    const shimDirectory = nodePath.join(directory, "shim");
    mkdirSync(shimDirectory);
    const gitShim = nodePath.join(shimDirectory, "git");
    const systemGit = Bun.spawnSync(["which", "git"]).stdout.toString().trim();
    writeFileSync(
      gitShim,
      `#!/bin/bash\nif [[ "$1" == diff ]]; then exit 1; fi\nexec "${systemGit}" "$@"\n`,
    );
    chmodSync(gitShim, 0o755);
    expectScans(
      runScope("main", `${shimDirectory}:${process.env["PATH"] ?? ""}`),
      true,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  // Five planner processes; two build the repository's service graph cold (plus nightly strace overhead).
}, 90_000);

const queueRule = (strategy: unknown) => ({
  type: "merge_queue",
  parameters: { grouping_strategy: strategy },
});
const ALL_GREEN = JSON.stringify([{ type: "deletion" }, queueRule("ALLGREEN")]);

test("only rules that clearly require every entry green count as such", () => {
  expect(requiresEveryEntryGreen(ALL_GREEN)).toBe(true);
  for (const rules of [
    "",
    "not json",
    "null",
    "{}",
    "[]",
    JSON.stringify(queueRule("ALLGREEN")),
    JSON.stringify([{ type: "deletion" }]),
    JSON.stringify([{ type: "merge_queue" }]),
    JSON.stringify([queueRule("HEADGREEN")]),
    JSON.stringify([queueRule("allgreen")]),
    JSON.stringify([queueRule("SOMETHING_NEW")]),
    JSON.stringify([queueRule(null)]),
    // Two rulesets apply together: one that does not require it is enough.
    JSON.stringify([queueRule("ALLGREEN"), queueRule("HEADGREEN")]),
    // A full page may continue on one that was not read.
    JSON.stringify(Array.from({ length: 100 }, () => queueRule("ALLGREEN"))),
  ]) {
    expect(requiresEveryEntryGreen(rules), rules.slice(0, 80)).toBe(false);
  }
});

test("the queue rule is read only when the entry ahead can be the base", () => {
  const targetBase = "a".repeat(40);
  const entryBase = "b".repeat(40);
  let reads = 0;
  const resolve = (
    options: Partial<Parameters<typeof resolveEntryBase>[0]> = {},
  ) =>
    resolveEntryBase({
      eventName: "merge_group",
      entryBase,
      targetBase,
      isAncestor: () => true,
      readRules: () => {
        reads += 1;
        return ALL_GREEN;
      },
      ...options,
    }).type;
  expect(resolve()).toBe("entry");
  expect(reads).toBe(1);
  for (const options of [
    { eventName: "pull_request" },
    { eventName: "workflow_dispatch" },
    { entryBase: "" },
    { entryBase: "main" },
    { targetBase: "" },
    { entryBase: targetBase },
    { isAncestor: (ancestor: string) => ancestor !== entryBase },
    { isAncestor: (ancestor: string) => ancestor !== targetBase },
  ]) {
    expect(resolve(options), JSON.stringify(options)).toBe("target");
  }
  expect(reads).toBe(1);
  expect(resolve({ readRules: () => undefined })).toBe("target");
});

// timeout: runs seven real planner processes against real git history
test("a queued entry runs the desktop jobs only for its own changes", async () => {
  const directory = mkdtempSync(nodePath.join(tmpdir(), "ci-queue-entry-"));
  const repository = nodePath.join(directory, "repository");
  mkdirSync(repository);
  const git = (cwd: string, ...args: string[]) => {
    const run = Bun.spawnSync(
      ["git", "-C", cwd, "-c", "commit.gpgsign=false", ...args],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "CI test",
          GIT_AUTHOR_EMAIL: "ci@example.invalid",
          GIT_COMMITTER_NAME: "CI test",
          GIT_COMMITTER_EMAIL: "ci@example.invalid",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    return run.stdout.toString().trim();
  };
  const commit = (files: readonly string[], message: string) => {
    for (const file of files) {
      const target = nodePath.join(repository, file);
      mkdirSync(nodePath.dirname(target), { recursive: true });
      writeFileSync(target, `${message}\n`);
    }
    git(repository, "add", "--", ...files);
    git(repository, "commit", "--quiet", "-m", message);
    return git(repository, "rev-parse", "HEAD");
  };
  try {
    git(repository, "init", "--quiet", "--initial-branch=main");
    const main = commit(["README.md"], "main");
    const desktop = "apps/desktop/src-tauri/src/lib.rs";
    // The entry ahead changes the desktop crate and a browser suite.
    const ahead = commit(
      [desktop, "apps/web/e2e/specs/ahead.spec.ts"],
      "ahead",
    );
    const unrelated = commit(["docs/unrelated.md"], "unrelated");
    git(repository, "switch", "--quiet", "--detach", ahead);
    const dependencies = commit(["package.json", "bun.lock"], "dependencies");
    git(repository, "switch", "--quiet", "--detach", main);
    const elsewhere = commit(["docs/elsewhere.md"], "elsewhere");

    const plan = async (
      name: string,
      head: string,
      entryBase: string,
      answer: string,
    ) => {
      const cwd = nodePath.join(directory, name);
      git(repository, "worktree", "add", "--quiet", "--detach", cwd, head);
      symlinkSync(
        new URL("../scripts", import.meta.url),
        nodePath.join(cwd, "scripts"),
      );
      const temp = nodePath.join(directory, `${name}-temp`);
      mkdirSync(temp);
      const api = nodePath.join(temp, "gh-retry.sh");
      writeFileSync(api, `echo "$*" >>"${temp}/calls"\n${answer}\n`);
      const output = nodePath.join(temp, "output");
      const run = Bun.spawn(["bun", "scripts/ci-plan-scope.ts"], {
        cwd,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          BASE_SHA: main,
          ENTRY_BASE_SHA: entryBase,
          EVENT_NAME: "merge_group",
          GH_RETRY_SCRIPT: api,
          GH_TOKEN: "fixture",
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "owner/name",
          MERGE_GROUP_BASE_REF: "refs/heads/main",
          RUNNER_TEMP: temp,
          SUITE_DEPTH: "full",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const log = await new Response(run.stdout).text();
      expect(await run.exited, name).toBe(0);
      const lines = readFileSync(output, "utf-8").split("\n");
      const recorded = v.parse(
        v.record(v.string(), v.string()),
        JSON.parse(
          readFileSync(nodePath.join(temp, "changed-scope.json"), "utf-8"),
        ),
      );
      for (const required of ENTRY_SCOPED_OUTPUTS) {
        expect(lines, name).toContain(
          `${required}=${recorded[required] ?? ""}`,
        );
      }
      return {
        rust: recorded["desktop_rust_checks_required"],
        windows: recorded["desktop_windows_dry_run_required"],
        // Every other output keeps the target base.
        e2e: recorded["e2e_core_required"],
        base: recorded["comparison_base"],
        paths: readFileSync(
          nodePath.join(temp, "api-test-changed-paths"),
          "utf-8",
        )
          .split("\0")
          .includes(desktop),
        calls: existsSync(nodePath.join(temp, "calls"))
          ? readFileSync(nodePath.join(temp, "calls"), "utf-8").trim()
          : "",
        log,
      };
    };
    const allGreen = `printf '%s' '${ALL_GREEN}'`;
    const [own, moved, first, unreadable, headGreen, foreign, none] =
      await Promise.all([
        plan("own", unrelated, ahead, allGreen),
        plan("moved", dependencies, ahead, allGreen),
        plan("first", ahead, main, allGreen),
        plan("unreadable", unrelated, ahead, "exit 1"),
        plan(
          "head-green",
          unrelated,
          ahead,
          `printf '%s' '${JSON.stringify([queueRule("HEADGREEN")])}'`,
        ),
        plan("foreign", unrelated, elsewhere, allGreen),
        plan("none", elsewhere, main, allGreen),
      ]);
    const everywhere = { e2e: "true", base: main, paths: true };

    expect(own).toMatchObject({
      rust: "false",
      windows: "false",
      ...everywhere,
    });
    expect(own.log).toContain(`compare against the entry ahead ${ahead}`);
    expect(own.calls).toBe(
      "api repos/owner/name/rules/branches/main?per_page=100",
    );
    // The entry's own dependency change still selects the dry run.
    expect(moved).toMatchObject({ windows: "true", ...everywhere });
    expect(moved.log).toContain(`compare against the entry ahead ${ahead}`);

    for (const [result, reason] of [
      [first, "first in line"],
      [unreadable, "the merge queue rule is unreadable"],
      [headGreen, "does not clearly require ALLGREEN"],
      [foreign, "is not between the target base and this entry"],
    ] as const) {
      expect(result, reason).toMatchObject({
        rust: "true",
        windows: "true",
        ...everywhere,
      });
      expect(result.log).toContain(`compare against the target base ${main}`);
      expect(result.log).toContain(reason);
    }
    expect(none).toMatchObject({
      rust: "false",
      windows: "false",
      e2e: "false",
    });
    expect(none.log).toContain(`the entry ahead is ${main}`);
    expect([first.calls, foreign.calls, none.calls]).toEqual(["", "", ""]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);

// A desktop Rust job runs the crate source check by path, so a change to
// that script or anything it imports has to select the job.
test("a change to the crate source check or a module it imports runs the desktop Rust jobs", () => {
  const root = nodePath.resolve(import.meta.dir, "..");
  const runs = JSON.stringify(
    desktopRustJobs(
      readFileSync(nodePath.join(root, ".github/workflows/ci.yml"), "utf-8"),
    ),
  );
  const entries = [...runs.matchAll(/\bscripts\/[\w./-]+\.ts\b/gu)].map(
    ([entry]) => entry,
  );
  if (!entries.includes("scripts/env-dependency-readers.ts")) {
    panic("no desktop Rust job runs scripts/env-dependency-readers.ts");
  }
  const closure = [...sourceImportClosure(entries, root)].filter((file) =>
    existsSync(nodePath.join(root, file)),
  );
  expect(closure).toContain("scripts/rust-source-mask.ts");
  for (const file of closure) {
    expect({
      file,
      plan: runSelector([file], ["desktop_rust_checks_required"]),
    }).toEqual({ file, plan: ["true"] });
  }
});

// ci.yml runs the planner before the dependency install, and bunfig.toml
// disables auto-install, so a package import fails before any fail-closed path.
test("the planner and every module it imports load without installed packages", () => {
  const root = nodePath.resolve(import.meta.dir, "..");
  const packageImports = [
    ...sourceImportClosure(["scripts/ci-plan-scope.ts"], root),
  ]
    .filter(
      (file) =>
        /\.[cm]?[jt]sx?$/u.test(file) && existsSync(nodePath.join(root, file)),
    )
    .flatMap((file) =>
      new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" })
        .scanImports(
          readFileSync(nodePath.join(root, file), "utf-8").replace(
            /^#!.*/u,
            "",
          ),
        )
        .map(({ path: specifier }) => specifier)
        .filter(
          (specifier) =>
            !/^(?:\.{1,2}\/|\/|node:|bun:)/u.test(specifier) &&
            specifier !== "bun",
        )
        .map((specifier) => `${file} imports ${specifier}`),
    );
  expect(packageImports).toEqual([]);
});

// The planner selects every check, so a change to it or any module it imports
// runs at least what an unknown scope runs.
test("a change to the planner or a module it imports plans every wide check", () => {
  const root = nodePath.resolve(import.meta.dir, "..");
  const planner = [
    ...sourceImportClosure(["scripts/ci-plan-scope.ts"], root),
  ].filter((file) => existsSync(nodePath.join(root, file)));
  expect(planner).toContain("scripts/ci-package-scope.ts");
  const plan = (changedFiles: readonly string[], scopeUnknown: boolean) => {
    const {
      api_scope_unknown: _unknown,
      changed_files: _files,
      ...outputs
    } = computeChangedFileScope(
      {
        changedFiles,
        comparisonBase: "",
        scopeUnknown,
        eventName: "pull_request",
        suiteDepth: "fast",
        heavyOnly: false,
        prTitle: "",
      },
      // A standalone landing build is selected, so the widened plan must
      // still leave it to e2e-landing.
      {
        ...DEFAULT_DETECTORS,
        landingBuild: () => true,
        landingDeploy: () => false,
      },
    );
    return outputs;
  };
  const wide = plan([], true);
  expect(wide.route_tree_required).toBe("true");
  expect(wide.model_catalog_drift_required).toBe("true");
  expect(wide.web_api_types_required).toBe("true");
  expect(wide.e2e_landing_required).toBe("true");
  expect(wide.landing_build_required).toBe("false");
  const widePlanned = Object.entries(wide).filter(
    ([output, value]) =>
      value === "true" ||
      output === "api_image_platforms" ||
      output === "landing_build_required",
  );
  for (const file of planner) {
    expect(plan([file], false), file).toMatchObject(
      Object.fromEntries(widePlanned),
    );
  }
});

test("web_build_required skips non-runtime test, fixture, and doc edits while retaining runtime assets", () => {
  const planWebBuild = (file: string) =>
    computeChangedFileScope(
      {
        changedFiles: [file],
        comparisonBase: "base",
        scopeUnknown: false,
        eventName: "pull_request",
        suiteDepth: "fast",
        heavyOnly: false,
        prTitle: "",
      },
      {
        ...DEFAULT_DETECTORS,
        packageChecks: () => true,
        landingBuild: () => false,
        landingDeploy: () => false,
        desktopBrowser: () => false,
      },
    ).web_build_required;

  for (const file of [
    "apps/web/src/routes/index.test.tsx",
    "apps/web/src/components/button.stories.tsx",
    "apps/web/src/__fixtures__/route-shell/fixture.tsx",
    "apps/web/src/i18n/TERMINOLOGY.md",
    "packages/ui/src/button.test.tsx",
    "packages/ui/src/__tests__/button.spec.ts",
    "packages/ui/README.md",
    "packages/api-contract/src/__fixtures__/sample.json",
  ]) {
    expect(planWebBuild(file), file).toBe("false");
  }

  for (const file of [
    "apps/web/src/routes/index.tsx",
    "apps/web/vite.config.ts",
    "packages/ui/src/button.tsx",
    "packages/template-packs/src/content/packs/default/templates/advisor-agreement/README.md",
    "scripts/bundle-baseline.json",
    "scripts/ci/web-startup-bundle-gates.sh",
    ".github/actions/build-e2e-web/build.sh",
  ]) {
    expect(planWebBuild(file), file).toBe("true");
  }

  const fullMergeGroupApiE2e = computeChangedFileScope(
    {
      changedFiles: ["apps/api/e2e/decision-reader.spec.mts"],
      comparisonBase: "base",
      scopeUnknown: false,
      eventName: "merge_group",
      suiteDepth: "full",
      heavyOnly: false,
      prTitle: "",
    },
    {
      ...DEFAULT_DETECTORS,
      packageChecks: () => true,
      landingBuild: () => false,
      landingDeploy: () => false,
      desktopBrowser: () => false,
    },
  );
  expect(fullMergeGroupApiE2e.e2e_core_required).toBe("true");
  expect(fullMergeGroupApiE2e.e2e_production_required).toBe("true");
});

// timeout: each plan spawns the migration detector, six plans in all.
test("a fork pull request leaves the private-image jobs to the merge queue, and only a fork pull request does", () => {
  const plan = ({
    eventName,
    headRepoFork,
    scopeUnknown = false,
  }: {
    eventName: string;
    headRepoFork: boolean | undefined;
    scopeUnknown?: boolean;
  }) =>
    computeChangedFileScope(
      {
        changedFiles: ["apps/api/src/db/example.ts"],
        comparisonBase: "base",
        scopeUnknown,
        eventName,
        suiteDepth: "full",
        heavyOnly: false,
        prTitle: "",
        armed: true,
        ...(headRepoFork === undefined ? {} : { headRepoFork }),
      },
      detectors(),
    );
  const privateImages = (scope: ReturnType<typeof plan>) =>
    PRIVATE_IMAGE_OUTPUTS.map((output) => scope[output]);
  const planned = PRIVATE_IMAGE_OUTPUTS.map(() => "true");
  const left = PRIVATE_IMAGE_OUTPUTS.map(() => "false");

  expect(
    privateImages(plan({ eventName: "pull_request", headRepoFork: true })),
  ).toEqual(left);
  // Unknown scope plans every job; a fork still cannot pull the images.
  expect(
    privateImages(
      plan({
        eventName: "pull_request",
        headRepoFork: true,
        scopeUnknown: true,
      }),
    ),
  ).toEqual(left);
  for (const { eventName, headRepoFork } of [
    { eventName: "pull_request", headRepoFork: false },
    { eventName: "pull_request", headRepoFork: undefined },
    { eventName: "merge_group", headRepoFork: false },
    // A merge group's token reads the images whoever wrote the change.
    { eventName: "merge_group", headRepoFork: true },
  ]) {
    expect(
      privateImages(plan({ eventName, headRepoFork })),
      `${eventName} fork=${String(headRepoFork)}`,
    ).toEqual(planned);
  }
}, 30_000);

test("release notes select only their documentation and landing consumers", () => {
  const ui = "packages/ui/CHANGELOG.md";
  const site = "docs/changelog/vX.md";
  for (const changedFiles of [
    [ui],
    [site],
    [
      ui,
      "packages/conditions/CHANGELOG.md",
      "packages/calculations/CHANGELOG.md",
      site,
    ],
  ]) {
    const landing = changedFiles.includes(site);
    const scope = computeChangedFileScope(
      { ...detectorInput("pull_request"), changedFiles },
      { ...DEFAULT_DETECTORS, landingDeploy: () => landing },
    );
    const queue = computeChangedFileScope(
      { ...detectorInput("merge_group"), suiteDepth: "full", changedFiles },
      { ...DEFAULT_DETECTORS, landingDeploy: () => landing },
    );
    expect(queue.ci_browser_scope_required).toBe("false");
    expect(queue.desktop_browser_required).toBe("false");
    expect(queue.e2e_landing_required).toBe(String(landing));
    expect(scope.changed_files).toBe(JSON.stringify(changedFiles));
    expect(scope.docs_changed_files).toBe(
      JSON.stringify(landing ? [] : changedFiles),
    );
    expect(
      Object.entries(scope)
        .filter(([, value]) => value === "true")
        .map(([key]) => key),
      changedFiles.join(", "),
    ).toEqual(
      landing
        ? ["e2e_landing_required", "package_checks_required"]
        : ["docs_checks_required"],
    );
  }
});

test("package notes retain source selection when a reader cannot resolve", () => {
  const changedFiles = ["packages/ui/CHANGELOG.md"];
  const scope = computeChangedFileScope(
    { ...detectorInput("pull_request"), changedFiles },
    detectors({
      packageChecks: () => {
        throw new Error("unresolved reader");
      },
    }),
  );
  expect(scope.package_checks_required).toBe("true");
  expect(scope.ci_browser_scope_required).toBe("true");
  expect(scope.mobile_build_required).toBe("true");
});

test.each([
  ["apps/mobile/modules/document-files/android/build.gradle", "true"],
  ["apps/mobile/modules/keyboard-dictation/android/build.gradle", "true"],
  [
    "apps/mobile/modules/keyboard-dictation/android/src/main/java/app/stll/keyboarddictation/KeyboardCapture.kt",
    "true",
  ],
  [
    "apps/mobile/modules/keyboard-dictation/android/src/test/java/app/stll/keyboarddictation/KeyboardCaptureTest.kt",
    "true",
  ],
  ["apps/mobile/scripts/configure-android.sh", "true"],
  ["apps/mobile/scripts/test-android-keyboard.sh", "true"],
  ["apps/mobile/src/i18n/langs/en.json", "true"],
  ["apps/mobile/package.json", "true"],
  ["apps/mobile/src/architecture.test.ts", "false"],
  ["bun.lock", "false"],
  ["packages/ui/src/index.ts", "false"],
])("%s configures the Android project: %s", (changedFile, configured) => {
  const scope = computeChangedFileScope(
    { ...detectorInput("pull_request"), changedFiles: [changedFile] },
    detectors({}),
  );
  expect(scope.mobile_build_required).toBe("true");
  expect(scope.android_configure_required).toBe(configured);
});
