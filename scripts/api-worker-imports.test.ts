import { panic } from "better-result";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { valueImportClosure } from "../.oxlint-plugins/case-law-replay-imports.ts";
import apiManifest from "../apps/api/package.json" with { type: "json" };
import {
  HANDLERS_GLOB,
  inspectSafeHandlerCalls,
} from "../apps/api/scripts/lib/enumerate-safe-handlers";
import { LOCAL_SEED_SCRIPTS } from "../apps/api/scripts/seed-local-scripts";
import { API_TEST_PRELOADS } from "../apps/api/scripts/test-preloads";
import { CI_GENERATION_COMMANDS } from "../packages/scripts/src/generated-files";
import {
  isFunctionLike,
  type Node,
  parseSource,
  templateElementText,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import {
  apiBatchPreloads,
  type Configuration,
  discover,
  discoverEach,
  mayLaunchWorker,
} from "./api-worker-discovery.ts";

const root = path.resolve(import.meta.dir, "..");
const validators = [
  "createServerEnv",
  "createClientEnv",
  "secretExampleInvariantViolation",
];

/** Whether a validator runs at module load: called outside every function. */
const validatesOnLoad = (file: string, source: string): boolean => {
  let found = false;
  walk(parseSource(file, source).program, (node) => {
    if (found || isFunctionLike(node)) {
      return "skip-children";
    }
    if (node.type === "CallExpression") {
      const { callee } = node;
      const name: Node =
        callee.type === "MemberExpression" && !callee.computed
          ? callee.property
          : callee;
      found = name.type === "Identifier" && validators.includes(name.name);
    }
    return undefined;
  });
  return found;
};

const apiModules = new Bun.Glob(
  "apps/api/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
);
const runtimeEnv = new Set<string>();
for (const file of apiModules.scanSync({ cwd: root })) {
  const source = readFileSync(path.join(root, file), "utf-8");
  if (
    validators.some((name) => source.includes(name)) &&
    validatesOnLoad(file, source)
  ) {
    runtimeEnv.add(file);
  }
}

test.each(validators)("%s counts only in module scope", (name) => {
  const detects = (source: string) => validatesOnLoad("worker.ts", source);
  expect(detects(`export const settings = ${name} ({});`)).toBe(true);
  expect(detects(`export const load = () => ${name}({});`)).toBe(false);
  expect(detects(`const text = "${name}(";`)).toBe(false);
});

test("runtime validation discovery includes the API, base and telemetry modules", () => {
  expect(runtimeEnv.size).toBeGreaterThan(0);
  for (const file of ["env.ts", "env-base.ts", "env-telemetry.ts"]) {
    expect(runtimeEnv).toContain(`apps/api/src/${file}`);
  }
});

const api = "apps/api/src/";
const docker = readFileSync(path.join(root, "apps/api/Dockerfile"), "utf-8");
const splitBuild = docker
  .replaceAll("\\\n", " ")
  .split("\n")
  .find(
    (line) => line.startsWith("RUN bun build") && line.includes("--splitting"),
  );
const scripts =
  splitBuild
    ?.split(/\s+/u)
    .filter((word) => word.endsWith(".ts") && !word.includes("image-smoke")) ??
  [];
const dynamic = new Map<string, { reason: string; modules: string[] }>();
const launch = (site: string, reason: string, ...modules: string[]) => {
  dynamic.set(api + site, {
    reason,
    modules: modules.map((file) =>
      file.startsWith("/") ? file.slice(1) : api + file,
    ),
  });
};
launch(
  "db/migrate-environment.test.ts:113",
  "Staged copy of the migration entrypoint",
  "db/migrate.ts",
);
for (const line of [57, 270, 544]) {
  launch(
    `db/online-migration-registry.test.ts:${line}`,
    "Temporary checkout runs the registry generator and Git",
    "/scripts/generate-online-migration-entries.ts",
  );
}
launch(
  "db/online-migration-registry.test.ts:426",
  "Temporary checkout runs the legacy revision gate",
  "/scripts/check-online-migration-legacy-revisions.ts",
);
launch(
  "dev/register-local-microsoft.test.ts:224",
  "Inline probes run after the local test stack's preloads",
  "dev/register-local-microsoft.ts",
  "tests/local-stack-fetch.ts",
);
for (const line of [47, 81]) {
  launch(
    `handlers/case-law/ingestion/adapters/publisher-request-gate.artifact.test.ts:${line}`,
    "Generated reservation probe imports the publisher gate",
    "handlers/case-law/ingestion/adapters/publisher-request-gate.ts",
  );
}
launch(
  "handlers/chat/tools/execute/sandbox/script-worker.ts:333",
  "Bun.main restarts the script worker as its own watchdog: only the main thread starts it, once, and the watchdog thread starts nothing",
  "handlers/chat/tools/execute/sandbox/script-worker.ts",
);
launch(
  "lib/auth/cimd-node-transport.test.ts:140",
  "Generated transport probe imports only external packages",
  "lib/auth/cimd-node-transport.test.ts",
);
launch(
  "lib/billing/invoice-pdf/typst/renderer-host.ts:30",
  "Renderer resolves a source path or its image bundle",
  "lib/billing/invoice-pdf/typst/worker.ts",
);
launch(
  "lib/billing/invoice-pdf/typst/worker.ts:20",
  "Bun.main restarts the renderer as its own watchdog",
  "lib/billing/invoice-pdf/typst/worker.ts",
);
launch(
  "lib/file-scan/signatures.artifact.test.ts:40",
  "AOT fixture imports the embedded signature scanner",
  "lib/file-scan/signatures.ts",
);
launch(
  "lib/files/pdf-utils.artifact.test.ts:95",
  "Temporary bundled PDF caller",
  "lib/files/pdf-utils.ts",
  "lib/files/pdf-text-lines.ts",
  "lib/files/pdf-worker-protocol.ts",
  "lib/subprocess.ts",
  "lib/files/pdf-render-budget.ts",
);
launch(
  "lib/ocr-local/ocr-local-worker.image-layout.test.ts:83",
  "Temporary build of the OCR worker",
  "lib/ocr-local/ocr-local-worker.ts",
);
launch(
  "scripts/image-smoke-workers.ts:75",
  "Image extraction probe resolves the bundled worker",
  "lib/search/extraction-worker.ts",
);
launch(
  "scripts/decision-body-restoration.artifact.test.ts:100",
  "Temporary split bundle of the restoration planner",
  "scripts/plan-decision-body-restoration.ts",
);
launch(
  "lib/files/darkline.ts:60",
  "The PDF bridge invokes the pinned native Darkline executable, which loads no Bun modules",
  "lib/files/darkline.ts",
);
launch(
  "scripts/image-smoke.ts:95",
  "Image model ingress bundle",
  "scripts/image-smoke-model-ingress.ts",
);
launch(
  "scripts/image-smoke.ts:140",
  "Long-running image entrypoints",
  "server.ts",
  "scripts/document-processing-worker.ts",
  "/apps/legal-atlas-runner/src/index.ts",
);
launch(
  "scripts/image-smoke.ts:207",
  "Operator scripts emitted by the Docker split build",
  ...scripts.map((file) => `/${file}`),
);
launch(
  "tests/helpers/body-resolution-oracle-run.ts:42",
  "Generated test wrapper imports the oracle",
  "tests/helpers/body-resolution-oracle-worker.ts",
);
launch(
  "tests/helpers/chat-thread-invariants.test.ts:163",
  "Generated mutation runner loads the assertion helper",
  "tests/helpers/chat-thread-invariants.ts",
);
launch(
  "tests/helpers/test-fetch.test.ts:81",
  "Temporary fetch fixture imports the test fetch helper",
  "tests/helpers/test-fetch.ts",
);
launch(
  "tests/publisher-gate-preload.test.ts:64",
  "Temporary test files run after the publisher gate preload",
  "tests/publisher-gate-preload.ts",
);

// These package launchers run platform tools, compiler and fixture commands,
// or forward argv. Pin how many unresolved sites each file has, including those
// outside the API: a site's line moves with every edit above it.
const packageLaunches = {
  "packages/agent-engine/scripts/build-sidecar.test.ts": 1,
  "packages/agent-engine/scripts/fake-browser.ts": 1,
  "packages/agent-engine/scripts/fake-codex-app-server.ts": 1,
  "packages/agent-engine/scripts/real-claude-code.ts": 1,
  "packages/agent-engine/scripts/real-codex.ts": 1,
  "packages/agent-engine/src/harness/acp/antigravity.ts": 1,
  "packages/agent-engine/src/harness/codex/adapter.test.ts": 2,
  "packages/agent-engine/src/harness/codex/git-identity.ts": 1,
  "packages/agent-engine/src/harness/process-tree.test.ts": 1,
  "packages/agent-engine/src/harness/process-tree.ts": 1,
  "packages/agent-engine/src/sidecar/browser/stella-browser/launch.ts": 1,
  "packages/api-client/src/replay-contract.test.ts": 1,
  "packages/api-contract/src/operations.artifact.test.ts": 1,
  "packages/business-registries/src/browser.test.ts": 1,
  "packages/cli/src/auth/browser-open.ts": 1,
  "packages/cli/src/commands/update.test.ts": 1,
  "packages/cli/src/missing-dependency.test.ts": 1,
  "packages/cli/src/runtime-asset-url.test.ts": 1,
  "packages/decision-reader/src/reader-outline.test.ts": 3,
  "packages/errors/src/script-error.test.ts": 1,
  "packages/invoicing/src/ksef/client.test.ts": 1,
  "packages/render-probe/src/probe.ts": 4,
  "packages/runtime-mode/src/index.artifact.test.ts": 1,
  "packages/sanctions/src/matcher-memory.test.ts": 1,
  "packages/sanctions/src/process-peak-memory.test.ts": 1,
  "packages/scripts/src/agent-local-runner.ts": 1,
  "packages/scripts/src/agent-session.ts": 5,
  "packages/scripts/src/api-typecheck-cache.test.ts": 3,
  "packages/scripts/src/api-typecheck-config.test.ts": 2,
  "packages/scripts/src/api-typecheck-declarations.test.ts": 3,
  "packages/scripts/src/api-typecheck-inputs.ts": 1,
  "packages/scripts/src/api-typecheck-projects.test.ts": 2,
  "packages/scripts/src/api-typecheck-regenerate.ts": 1,
  "packages/scripts/src/api-typecheck.ts": 1,
  "packages/scripts/src/chat-matrix-scenarios.test.ts": 1,
  "packages/scripts/src/dev-docker.test.ts": 1,
  "packages/scripts/src/dev-docker.ts": 1,
  "packages/scripts/src/dev-host-admission.ts": 1,
  "packages/scripts/src/dev-process-groups.ts": 1,
  "packages/scripts/src/dev-runner.ts": 4,
  "packages/scripts/src/fixtures/dev-process-tree.ts": 1,
  "packages/scripts/src/generated-artifact-format.ts": 2,
  "packages/scripts/src/generated-output-cache.test.ts": 1,
  "packages/scripts/src/generation-lock.test.ts": 1,
  "packages/scripts/src/junit-test-cases.test.ts": 1,
  "packages/scripts/src/model-catalog-benchmarks-gen.test.ts": 1,
  "packages/scripts/src/model-catalog-capabilities-gen.test.ts": 1,
  "packages/scripts/src/model-catalog-snapshot.test.ts": 1,
  "packages/scripts/src/mutation/run.ts": 1,
  "packages/scripts/src/prepared-generated-sources.test.ts": 3,
  "packages/scripts/src/process-spawn.ts": 2,
  "packages/scripts/src/require-billing-cap-crossings.test.ts": 1,
  "packages/scripts/src/require-running-entry-guard.test.ts": 1,
  "packages/scripts/src/shared-test-postgres.test.ts": 1,
  "packages/scripts/src/test-event-loop-watchdog.test.ts": 1,
  "packages/scripts/src/test-fixtures/job-launcher-leader.ts": 2,
  "packages/scripts/src/test-fixtures/signal-cleanup-child.ts": 1,
  "packages/scripts/src/test-source-write-census.ts": 1,
  "packages/scripts/src/tsc-native.ts": 1,
  "packages/scripts/src/web-generation-cache.test.ts": 3,
  "packages/scripts/src/workspace-hygiene.ts": 1,
  "packages/test-state/src/test-state.test.ts": 1,
  "packages/typescript-config/bun-test-each.test.ts": 1,
};
// Development commands are assembled as steps before reaching the
// generic process launcher. Read direct operands and expand API script names.
const packageTargets = new Set<string>();
/** The value of a string literal or a template without substitutions. */
const stringLike = (node: Node | null): string | undefined => {
  if (node?.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }
  return node?.type === "TemplateLiteral" && node.expressions.length === 0
    ? node.quasis.map(templateElementText).join("")
    : undefined;
};

const addTarget = (word: string) => {
  if (/^(?:\.\/)?(?:src|scripts)\/.*\.ts$/u.test(word)) {
    packageTargets.add(path.normalize(word));
  }
};
for (const runner of ["dev-runner", "agent-session"]) {
  const file = `packages/scripts/src/${runner}.ts`;
  const { program } = parseSource(
    file,
    readFileSync(path.join(root, file), "utf-8"),
  );
  const scriptsByName = new Map(Object.entries(apiManifest.scripts));
  walk(program, (node) => {
    const text = stringLike(node);
    if (text !== undefined) {
      addTarget(text);
    }
    if (node.type === "ArrayExpression") {
      const args = node.elements.map(stringLike);
      const index = args.indexOf("run");
      const script = index !== -1 && args.at(index + 1);
      if (script) {
        const command = scriptsByName.get(script);
        if (command) {
          for (const word of command.split(/\s+/u)) {
            addTarget(word);
          }
        }
      }
    }
  });
}
if (packageTargets.has("scripts/seed-local.ts")) {
  for (const file of LOCAL_SEED_SCRIPTS) {
    packageTargets.add(`scripts/${file}`);
  }
}
const packageUnresolved: string[] = [];
const launches: Awaited<ReturnType<typeof discover>>["launches"] = [];
const workers = new Set<string>();
const forwarded = new Set<string>();
const unresolved: string[] = [];
const packageModules = new Bun.Glob(
  "packages/*/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
);
const launchSources = [
  ...apiModules.scanSync({ cwd: root }),
  ...packageModules.scanSync({ cwd: root }),
].flatMap((file) => {
  if (/\/(?:node_modules|dist|build)\//u.test(file)) {
    return [];
  }
  const source = readFileSync(path.join(root, file), "utf-8");
  return mayLaunchWorker(source) ? [[file, source] as const] : [];
});
const discovered = await discoverEach(launchSources);
for (const [index, [file]] of launchSources.entries()) {
  const result = discovered[index] ?? panic(`No discovery for ${file}`);
  for (const worker of result.workers) {
    if (!file.startsWith("packages/") || worker.startsWith("apps/api/")) {
      workers.add(worker);
    }
  }
  for (const module of result.forwarded) {
    forwarded.add(module);
  }
  launches.push(...result.launches);
  if (file.startsWith("packages/")) {
    packageUnresolved.push(...result.unresolved);
  } else {
    unresolved.push(...result.unresolved);
  }
}
launch(
  "lib/subprocess.ts:500",
  "Text and binary subprocess helper forwards workerPath from its callers",
  ...[...forwarded].map((file) => `/${file}`),
);
for (const { modules } of dynamic.values()) {
  for (const file of modules) {
    workers.add(file);
  }
}
test("every dynamic package launcher is reviewed", () => {
  const sites = Object.groupBy(packageUnresolved, (site) =>
    site.slice(0, site.lastIndexOf(":")),
  );
  expect(
    Object.fromEntries(
      Object.entries(sites).map(([file, found]) => [file, found?.length]),
    ),
  ).toEqual(packageLaunches);
});
for (const command of CI_GENERATION_COMMANDS) {
  for (const arg of command) {
    if (arg.startsWith("apps/api/") && arg.endsWith(".ts")) {
      workers.add(arg);
    }
  }
}
for (const target of packageTargets) {
  workers.add(`apps/api/${target}`);
}
const missing = `${api}lib/lists/sanctions/UNAVAILABLE-MODULE-SENTINEL.ts`;
const foundMissing = workers.delete(missing);
test("the startup failure probe targets an absent module", () => {
  expect(foundMissing).toBe(true);
  expect(existsSync(path.join(root, missing))).toBe(false);
});
test("every launch resolves", () => {
  // By file: the launch's line moves with every edit above it.
  const ocrLaunches = launches
    .filter(({ site }) =>
      site.startsWith(`${api}lib/ocr-local/local-pages.ts:`),
    )
    .map(({ configuration, worker }) => ({ configuration, worker }));
  expect(ocrLaunches).toEqual([
    {
      worker: `${api}lib/ocr-local/ocr-local-worker.ts`,
      configuration: "unverified",
    },
  ]);
  expect(forwarded).toContain(`${api}lib/files/pdf-worker.ts`);
  expect(forwarded).toContain(`${api}lib/__fixtures__/echo-worker.ts`);
  for (const [site, { reason, modules }] of dynamic) {
    expect(reason.length, site).toBeGreaterThan(0);
    expect(modules.length, site).toBeGreaterThan(0);
  }
  expect(scripts.length).toBeGreaterThan(0);
  expect(unresolved.toSorted()).toEqual([...dynamic.keys()].toSorted());
});
test("each ingest child launch must forward its preloaded test environment", async () => {
  const parent = `${api}handlers/case-law/ingestion/batch-concurrency.postgres.test.ts`;
  const child = `${api}tests/helpers/case-law-ingest-crash-child.ts`;
  const spawn = `Bun.spawn({
    cmd: [process.execPath, fileURLToPath(new URL(
      "../../../tests/helpers/case-law-ingest-crash-child.ts", import.meta.url
    ))],
    env: process.env,
  });`;
  const withoutEnv = spawn.replace("env: process.env,", "");
  expect(withoutEnv).not.toBe(spawn);
  const source = `import { test } from "bun:test";
${spawn}
${withoutEnv}`;
  const result = await discover(parent, source);
  expect(result.workers).toEqual([child]);
  expect(result.launches.map(({ configuration }) => configuration)).toEqual([
    "inherited",
    "unverified",
  ]);
});

test("the setup preload must precede the test entrypoint", async () => {
  const parent = `${api}scripts/review-account.db.test.ts`;
  const child = "../tests/fixtures/review-account.db.fixture.ts";
  const setup = ["--preload", "./src/tests/setup-env.ts"]
    .map((part) => JSON.stringify(part))
    .join(", ");
  const result = await discover(
    parent,
    `
    Bun.spawn({ cmd: [process.execPath, "test", ${setup}, "${child}"] });
    Bun.spawn({ cmd: [process.execPath, "test", "${child}", ${setup}] });
    Bun.spawn({ cmd: [process.execPath, "test", ${setup}, "${child}"], env: { STELLA_LOCAL_DEV: "0" } });
  `,
  );
  expect(result.workers).toEqual([
    `${api}tests/fixtures/review-account.db.fixture.ts`,
  ]);
  expect(result.launches.map(({ configuration }) => configuration)).toEqual([
    "preload",
    "unverified",
    "unverified",
  ]);
});

const fixture = "__fixtures__/sk-us-raw-resume-worker.ts";
const caller = "apps/api/src/scripts/example.test.ts";
test("Tear needs a literal Bun host command", async () => {
  const source = (host: string) =>
    `Bun.spawn([process.execPath, "--bun", "tear", "test", "--host", ${host}])`;
  expect((await discover(caller, source('"bun ./model.ts"'))).workers).toEqual([
    `${api}scripts/model.ts`,
  ]);
  for (const host of ["getHost()", '"bun ./model.ts && other"']) {
    expect((await discover(caller, source(host))).unresolved).toHaveLength(1);
  }
});
test.each([
  [
    "execFile",
    `import {execFile} from "node:child_process"; execFile("bun", ["./${fixture}"])`,
    fixture,
  ],
  [
    "variable path",
    `const name = "sk-us-raw-resume"; Bun.spawn(["bun", \`./__fixtures__/\${name}-worker.ts\`])`,
    fixture,
  ],
  [
    "production worker",
    'new Worker(new URL("../lib/ocr-local/ocr-local-worker.ts", import.meta.url))',
    "../lib/ocr-local/ocr-local-worker.ts",
  ],
])("discovers %s", async (_, source, file) => {
  expect((await discover(caller, source)).workers).toEqual([
    path.join(path.dirname(caller), file),
  ]);
});

test.each(["spawn", "spawnSync", "execFile", "execFileSync", "fork", "exec"])(
  "follows node %s through aliases in helpers",
  async (method) => {
    let args = 'process.execPath, [path.join(__dirname, "child.ts")]';
    if (method === "exec") {
      args = '"bun run ./child.ts"';
    }
    if (method === "fork") {
      args = '"./child.ts"';
    }
    const file = `${api}tests/helpers/runner.ts`;
    for (const source of [
      `import { ${method} as launch } from "node:child_process"; launch(${args});`,
      `import * as cp from "child_process"; cp.${method}(${args});`,
      `const { ${method}: launch } = require("node:child_process"); launch(${args});`,
    ]) {
      expect((await discover(file, source)).workers).toEqual([
        `${api}tests/helpers/child.ts`,
      ]);
    }
  },
);
test("distinguishes commands, constants and unresolved paths in nested scopes", async () => {
  const result = await discover(
    caller,
    [
      'const name="child";',
      `Bun.spawnSync({cmd:["bun",path.resolve(import.meta.dir,\`\${name}.js\`)]});`,
      `function run(name){Bun.spawn(["bun",\`\${name}.ts\`]);}`,
      'Bun.spawn(["git","show","worker.ts"]);',
      'Bun.spawn(["bun","--eval","worker.ts"]);',
      "new Worker(new URL(moduleName, import.meta.url));",
    ].join("\n"),
  );
  expect(result.workers).toEqual([`${api}scripts/child.js`]);
  expect(result.unresolved).toEqual([`${caller}:3`, `${caller}:6`]);
});

test("a path with a NUL byte launches nothing", async () => {
  const source = [
    `const worker = "./child.ts";`,
    `Bun.spawn(["bun", \`\${worker}\\0\`]);`,
    `import {spawnWorker} from "../lib/subprocess"; spawnWorker({workerPath: \`\${worker}\\0\`});`,
  ].join("\n");
  const result = await discover(caller, source);
  expect(result.workers).toEqual([]);
  expect(result.unresolved).toEqual([]);
  // A Worker URL still runs with a NUL in its query or fragment.
  expect(
    (
      await discover(
        caller,
        'new Worker(new URL("./child.ts?\\0", import.meta.url));',
      )
    ).workers,
  ).toHaveLength(1);
});

test("reports unresolved module arguments", async () => {
  expect(
    (await discover(caller, 'Bun.spawn(["bun", getModule()])')).unresolved,
  ).toEqual([`${caller}:1`]);
});

test("a declaration file in the batch binds no name in another file", async () => {
  const results = await discoverEach([
    [
      "apps/api/src/ambient.d.ts",
      "declare const Bun: { spawn: (...a: any[]) => void };",
    ],
    ["apps/api/src/caller.ts", 'Bun.spawn(["bun", "./child.ts"]);'],
  ]);
  expect(results.map((result) => result.workers)).toEqual([
    [],
    ["apps/api/src/child.ts"],
  ]);
});

test("a batch refuses two different sources for one file", async () => {
  const file = "apps/api/src/caller.ts";
  const rejection = await rejectionOf(
    discoverEach([
      [file, 'Bun.spawn(["bun", "./child.ts"]);'],
      [file, 'Bun.spawn(["bun", "./other.ts"]);'],
    ]),
  );
  expect(rejection).toBeInstanceOf(Error);
  expect(String(rejection)).toContain(`Two different sources for ${file}`);
});

test("worker discovery includes the raw resume subprocess", () => {
  expect(
    workers.has("apps/api/src/scripts/__fixtures__/sk-us-raw-resume-worker.ts"),
  ).toBe(true);
});

const entrypoints = [
  "apps/api/src/scripts/complete-sk-us-raw-plan.ts",
  ...workers,
];

const reviewed = new Map<string, { reason: string; env: string[] }>();
const review = (reason: string, env: string[], ...files: string[]) => {
  for (const file of files) {
    reviewed.set(file, {
      reason,
      env: env.map((name) => `${api}${name}.ts`).toSorted(),
    });
  }
};
const database = ["env-base", "env-db-timeouts", "env-telemetry"];
const gated = [...database, "env-db-load-gate"];
const account = [...database, "env", "env-converter"];
const processing = [...account, "env-document-processing-worker"];
const configuredTests = [
  {
    module: "tests/sharepoint/push-settlement-model.ts",
    env: [...database, "env"],
    site: "tests/sharepoint/push-settlement.postgres.test.ts",
    configuration: "inherited",
  },
  {
    module: "tests/helpers/case-law-ingest-crash-child.ts",
    env: database,
    site: "handlers/case-law/ingestion/batch-concurrency.postgres.test.ts",
    configuration: "inherited",
  },
  {
    module: "tests/fixtures/case-law-reread-interrupt.db.fixture.ts",
    env: database,
    site: "handlers/case-law/ingestion/pipeline/decision-reread-seam.postgres.test.ts",
    configuration: "preload",
  },
  {
    module: "tests/case-law/update-adapter-fixtures.ts",
    env: database,
    site: "scripts/case-law-fleet-activation.test.ts",
    configuration: "inherited",
  },
  {
    module: "tests/fixtures/review-account.db.fixture.ts",
    env: account,
    site: "scripts/review-account.db.test.ts",
    configuration: "preload",
  },
  {
    module: "tests/helpers/body-resolution-oracle-worker.ts",
    env: [...processing, "env-public-corpus"],
    site: "tests/helpers/body-resolution-oracle-run.ts",
    configuration: "preload",
  },
] as const;

for (const { module, site, configuration, env } of configuredTests) {
  const child = api + module;
  review(site, [...env], child);
  test(`${module} receives its test environment at every launch`, () => {
    const sites = launches.flatMap((entry) => {
      const targets =
        entry.worker === undefined
          ? dynamic.get(entry.site)?.modules
          : [entry.worker];
      return targets?.includes(child)
        ? [
            {
              site: entry.site.replace(/:\d+$/u, ""),
              configuration: entry.configuration,
            },
          ]
        : [];
    });
    expect(sites).toEqual([{ site: api + site, configuration }]);
  });
}

test("API test batches preload the local development environment", async () => {
  const read = (file: string) =>
    readFileSync(path.resolve(root, "apps/api", file), "utf-8");
  const setup = parseSource(
    API_TEST_PRELOADS.environment,
    read(API_TEST_PRELOADS.environment),
  );
  const textOf = (node: Node) => setup.sourceText.slice(node.start, node.end);

  expect(
    setup.program.body.some(
      (stmt) =>
        stmt.type === "ExpressionStatement" &&
        stmt.expression.type === "AssignmentExpression" &&
        stmt.expression.operator === "??=" &&
        textOf(stmt.expression.left) === 'process.env["STELLA_LOCAL_DEV"]' &&
        textOf(stmt.expression.right) === '"1"',
    ),
  ).toBe(true);
  // The runner builds a memory baseline command and a file batch command.
  expect(await apiBatchPreloads(read("scripts/run-tests.ts"))).toEqual([
    true,
    true,
  ]);
});

review(
  "Capability generation enumerates handlers with the API test setup",
  [...processing, "env-public-corpus", "env-db-load-gate"],
  "apps/api/scripts/generate-capability-runtime.ts",
);
review(
  "The tool registry export enumerates tools with the API test setup",
  [...processing, "env-public-corpus"],
  "apps/api/scripts/export-mcp-tool-registry.ts",
);
review(
  "Shared Postgres template runner supplies the migration environment",
  gated,
  "apps/api/scripts/migrate-shared-test-template.ts",
);
review(
  "Role census generator sets the migration environment of its own cluster",
  gated,
  "apps/api/scripts/update-role-privilege-census.ts",
);
review(
  "Development stack checks the seeded database",
  database,
  "apps/api/scripts/seed-seal.ts",
  "apps/api/scripts/seed-legal-lists.ts",
  "apps/api/scripts/seed-legislation.ts",
);
review(
  "Development stack provisions the seed account",
  [...database, "env"],
  "apps/api/scripts/seed-test-user.ts",
);
review(
  "Development stack seeds fixture data",
  [...account, "env-db-load-gate"],
  "apps/api/scripts/seed-dev.ts",
);
review(
  "Development stack preloads organization grants",
  ["env-base", "env-telemetry"],
  "apps/api/scripts/grant-seeded-organization-features.ts",
);
review(
  "Development stack preloads mock AI with the API environment",
  account,
  `${api}dev/register-mock-ai.ts`,
);
review(
  "Development stack starts the file derivative service",
  [...database, "env-converter", "env-file-derivative-worker"],
  `${api}scripts/file-derivative-worker.ts`,
);
const smoke =
  "Image smoke passes PATH and HOME only to exercise operator startup without deployment credentials";
review(
  smoke,
  database,
  ...[
    "decision-analysis-candidates",
    "decision-analysis-input",
    "decision-analysis-save",
  ].map((name) => `${api}scripts/${name}.ts`),
);
review(
  smoke,
  gated,
  "apps/api/scripts/backfill-document-citations.ts",
  "apps/api/scripts/reread.ts",
  ...[
    "backfill-case-law-slugs",
    "replay-case-law-source",
    "redact-case-law-decision",
    "case-law-raw-layout",
    "complete-sk-us-raw",
    "sk-court-index-load",
    "link-superseded-index-decisions",
    "repair-publisher-absent-text",
    "repair-cz-ns-court",
    "repair-court-identity",
    "apply-reviewed-citation-labels",
    "advance-provision-extraction-revision",
    "import-cz-us-roster",
    "eu-completion-control",
    "link-source-twins",
    "load-bulk-case-law-part",
    "corpus-generation",
  ].map((name) => `${api}scripts/${name}.ts`),
);
review(
  smoke,
  [...database, "env"],
  "apps/api/scripts/seed-usage-policies.ts",
  "apps/api/scripts/replay-provider-events.ts",
  `${api}scripts/partner-oauth-client.ts`,
);
review(
  smoke,
  [...account, "env-db-load-gate"],
  "apps/api/scripts/classify-citations.ts",
);
review(
  smoke,
  [...gated, "env-public-corpus"],
  `${api}scripts/corpus-snippet-compare.ts`,
);
review(
  "Image smoke supplies a minimal environment to trigger startup validation before serving requests",
  [...processing, "env-public-corpus", "env-db-load-gate"],
  `${api}server.ts`,
);
review(
  "Image smoke supplies PATH and HOME to exercise processing task validation",
  [...database, "env-document-processing-worker"],
  `${api}scripts/document-processing-worker.ts`,
);
review(
  "Image smoke supplies PATH and HOME to exercise runner validation",
  gated,
  "apps/legal-atlas-runner/src/index.ts",
);
review(
  "Migration registry harness forwards process.env to the generator that loads migration entries",
  gated,
  "scripts/generate-online-migration-entries.ts",
);
review(
  "Migration harness supplies its database settings explicitly",
  gated,
  `${api}db/migrate.ts`,
);
review(
  "Activation harness forwards process.env with adapter overrides",
  gated,
  `${api}scripts/case-law-source-total.ts`,
);
review(
  "Tick harness supplies PATH and NODE_ENV for the fixture runner",
  gated,
  `${api}scripts/eu-completion-tick.ts`,
  `${api}scripts/replay-tick.ts`,
);
review(
  "Maintenance harness controls database settings and tests refusal with an empty environment",
  gated,
  `${api}scripts/drain-pending-online-units.ts`,
);
review(
  "Account fixture preloads the API test environment and forwards process.env",
  account,
  `${api}scripts/review-account.ts`,
);
review(
  "Reservation probe passes PATH and the selected NODE_ENV explicitly",
  ["env-base", "env-telemetry"],
  `${api}handlers/case-law/ingestion/adapters/publisher-request-gate.ts`,
);
review(
  "Extraction parent supplies a restricted worker environment with optional ZIP encoding and default telemetry",
  ["env-telemetry"],
  `${api}lib/search/extraction-worker.ts`,
);
review(
  "Image smoke forwards process.env to the model guard",
  ["env-telemetry"],
  `${api}scripts/image-smoke-model-ingress.ts`,
);
review(
  "Index report harness supplies its settings and a preload that sends no request",
  gated,
  `${api}scripts/sk-court-index-report.ts`,
);
review(
  "Restoration harness passes a scrubbed environment and an I/O guard preload",
  gated,
  `${api}scripts/plan-decision-body-restoration.ts`,
);
review(
  "Dictionary option harness forwards process.env and expects a refusal before any read",
  gated,
  `${api}scripts/build-expansion-dictionary.ts`,
);

test("reviewed processes are still launched", () => {
  for (const [file, { reason, env }] of reviewed) {
    expect(workers.has(file), file).toBe(true);
    expect(reason.length).toBeGreaterThan(0);
    expect(env.length).toBeGreaterThan(0);
  }
});
const edges = new Map<string, string[]>();
// Propagate each leaf backwards once per importer. This computes the
// fixed point even when entrypoints share cycles.
const reachable = new Map<string, Set<string>>();
const importers = new Map<string, string[]>();
const graph = valueImportClosure({
  root,
  entrypoints,
  label: "Worker",
  dynamicTargets: (file, expression) => {
    if (
      file === "packages/start-runtime/src/local-module-loader.ts" &&
      expression === "import(pathToFileURL(targetPath).href)"
    ) {
      return [...new Bun.Glob(HANDLERS_GLOB).scanSync({ cwd: root })].filter(
        (handler) =>
          !handler.endsWith(".test.ts") &&
          inspectSafeHandlerCalls(
            readFileSync(path.join(root, handler), "utf-8"),
          ).callCount > 0,
      );
    }
    if (
      file === "scripts/generate-online-migration-entries.ts" &&
      expression.replaceAll(/\s/gu, "") ===
        `import(pathToFileURL(\`\${directory}\${stem}.ts\`).href)`
    ) {
      return [
        ...new Bun.Glob(
          "apps/api/src/db/online-migration-entries/*.ts",
        ).scanSync({ cwd: root }),
      ];
    }
    return undefined;
  },
  leaves: runtimeEnv,
  edges,
  roots: ["apps/", "packages/", "scripts/"],
});

for (const file of graph) {
  reachable.set(file, new Set());
  for (const target of edges.get(file) ?? []) {
    const parents = importers.get(target) ?? [];
    parents.push(file);
    importers.set(target, parents);
  }
}
for (const leaf of runtimeEnv) {
  const pending = [leaf];
  for (const file of pending) {
    const imports = reachable.get(file);
    if (!imports || imports.has(leaf)) {
      continue;
    }
    imports.add(leaf);
    pending.push(...(importers.get(file) ?? []));
  }
}

test.each(entrypoints)(
  "%s reaches only reviewed runtime configuration",
  (entrypoint) => {
    const imports = reachable.get(entrypoint);
    if (!imports) {
      panic(entrypoint);
    }
    const allowed = reviewed.get(entrypoint);
    if (allowed) {
      expect(
        [...runtimeEnv].filter((file) => imports.has(file)).toSorted(),
        allowed.reason,
      ).toEqual(allowed.env);
      return;
    }
    expect([...runtimeEnv].filter((file) => imports.has(file))).toEqual([]);
  },
);

test("AWS request signing reaches no runtime configuration", () => {
  const imports = reachable.get(`${api}lib/aws/sigv4.ts`);
  if (!imports) {
    panic("No entrypoint reaches AWS request signing");
  }
  expect([...runtimeEnv].filter((file) => imports.has(file))).toEqual([]);
});

const LOCAL_MICROSOFT = "register-local-microsoft";
const LOCAL_MICROSOFT_REFERENCES = new Set([
  ".github/actions/setup-e2e-stack/action.yml",
  ".oxlint-plugins/README.md",
  ".oxlint-plugins/__tests__/public-read-transport-ownership.test.ts",
  ".oxlint-plugins/public-law-read-boundary.ts",
  // Lists every API test file by path.
  "apps/api/scripts/test-peak-rss.json",
  `${api}dev/${LOCAL_MICROSOFT}.test.ts`,
  "knip.json",
  "scripts/api-worker-imports.test.ts",
]);

const LOCAL_STACK_FETCH = "local-stack-fetch";
const LOCAL_STACK_FETCH_REFERENCES = new Set([
  ".github/actions/setup-e2e-stack/action.yml",
  "apps/api/scripts/test-preloads.ts",
  `${api}dev/local-stack-refusals.ts`,
  `${api}dev/${LOCAL_MICROSOFT}.test.ts`,
  `${api}dev/${LOCAL_MICROSOFT}.ts`,
  "knip.json",
  "scripts/api-worker-imports.test.ts",
]);

test.each([
  `${api}dev/${LOCAL_MICROSOFT}.ts`,
  `${api}tests/${LOCAL_STACK_FETCH}.ts`,
])("no entrypoint reaches the test stack preload %s", (preload) => {
  expect(existsSync(path.join(root, preload))).toBe(true);
  expect(graph.has(`${api}server.ts`)).toBe(true);
  expect(importers.get(preload)).toBeUndefined();
});

test.each([
  [LOCAL_MICROSOFT, LOCAL_MICROSOFT_REFERENCES],
  [LOCAL_STACK_FETCH, LOCAL_STACK_FETCH_REFERENCES],
])("only the test stack names %s", (name, references) => {
  // Every tracked text file, so image builds, workflows, package scripts and
  // source outside the API count as well. The generated inventory lists each
  // file that uses a package; nothing loads a module from it.
  const search = Bun.spawnSync({
    cmd: [
      "git",
      "grep",
      "-l",
      "--fixed-strings",
      name,
      "--",
      ".",
      ":(exclude)provenance/projects/root/sbom.cdx.json",
    ],
    cwd: root,
  });
  expect(search.exitCode).toBe(0);
  const named = search.stdout.toString().trim().split("\n").toSorted();
  expect(named.filter((file) => !references.has(file))).toEqual([]);
});

test.each([
  [
    "default",
    'import {spawnWorker} from "@/api/lib/subprocess"; function run({launch=spawnWorker}){launch({workerPath:"child.ts"})}',
  ],
  [
    "relative",
    'import {spawnBinaryWorker as launch} from "../lib/subprocess"; launch({workerPath:"child.ts"})',
  ],
  [
    "sibling",
    'import {spawnWorker} from "./subprocess"; spawnWorker({workerPath:"child.ts"})',
  ],
])("tracks helper %s", async (form, source) => {
  const result = await discover(`${api}scripts/${form}.ts`, source);
  expect([...result.forwarded]).toEqual([`${api}scripts/child.ts`]);
  expect(result.unresolved).toEqual([]);
});

test.each([
  ["computed", 'const key="spawn"; Bun[key](["bun","child.ts"])'],
  ["global", 'globalThis.Bun.spawn(["bun","child.ts"])'],
  ["global-alias", 'const g=globalThis; g.Bun.spawn(["bun","child.ts"])'],
  ["node-global", 'global.Bun.spawn(["bun","child.ts"])'],
  ["self", 'self.Bun.spawn(["bun","child.ts"])'],
  ["nested-global", 'globalThis.globalThis.Bun.spawn(["bun","child.ts"])'],
  ["destructure", 'const {["spawn"]: s}=Bun; s(["bun","child.ts"])'],
  ["mutable", 'let s=Bun.spawn; s(["bun","child.ts"])'],
  [
    "async",
    'const cp=await import("node:child_process"); cp.spawn("bun",["child.ts"])',
  ],
  [
    "node-key",
    'import * as cp from "child_process"; const key="fork"; cp[key]("child.ts")',
  ],
  [
    "execSync",
    'import {execSync} from "child_process"; execSync("bun child.ts")',
  ],
  [
    "thread",
    'import {Worker as Thread} from "node:worker_threads"; new Thread("child.ts")',
  ],
])("tracks launch %s", async (form, source) => {
  const result = await discover(`${api}scripts/${form}.ts`, source);
  expect(result.workers).toEqual([`${api}scripts/child.ts`]);
  expect(result.unresolved).toEqual([]);
});

test.each([
  ["unknown-bun", "Bun[key](args)"],
  ["unknown-node", 'import * as cp from "child_process"; cp[key](args)'],
  ["re-export", 'export {spawn as launch} from "node:child_process"'],
  ["forward", 'export const start=Bun.spawn; start(["git"])'],
  ["nested", "const {Bun:{spawn:f}}=globalThis; pass(f)"],
  ["escape", "pass(Bun.spawn)"],
  ["escaped-alias", "const f=Bun.spawn; pass(f)"],
  ["escaped-worker", "const W=Worker; pass(W)"],
  ["extensionless", 'Bun.spawn(["bun","./worker"])'],
  ["opaque-cwd", 'Bun.spawn(["bun","child.ts"],{cwd:workDir()})'],
  ["flag", 'Bun.spawn(["bun","--cwd","dir","worker.ts"])'],
  [
    "position",
    'const run=(a,b)=>Bun.spawn(b); run(["git"],["bun","child.ts"])',
  ],
])("requires review for %s", async (form, source) => {
  const file = `${api}scripts/${form}.ts`;
  expect((await discover(file, source)).unresolved).toEqual([`${file}:1`]);
});

test.each([
  ["alias", 'const custom={STELLA_LOCAL_DEV:"0"};', "custom"],
  ["computed", "", '{["STELLA_LOCAL_DEV"]:"0"}'],
  ["spread", "", "{...custom}"],
  ["opaque", "", "getEnv()"],
])(
  "rejects conflicting or unknown preload environment %s",
  async (form, setup, env) => {
    const result = await discover(
      `${api}scripts/${form}.ts`,
      `${setup}
    Bun.spawn({cmd:["bun","test","--preload","./src/tests/setup-env.ts","child.ts"],env:${env}})`,
    );
    expect(result.launches.map(({ configuration }) => configuration)).toEqual([
      "unverified",
    ]);
  },
);

test.each([
  "env: {STELLA_LOCAL_DEV:'1'},env:{STELLA_LOCAL_DEV:'0'}",
  "...options",
  "env",
])("rejects ambiguous launch options %s", async (options) => {
  const result = await discover(
    caller,
    `Bun.spawn({cmd:["bun","test","--preload",path.join(import.meta.dir,"../tests/setup-env.ts"),"child.ts"],${options}})`,
  );
  expect(result.launches.map(({ configuration }) => configuration)).toEqual([
    "unverified",
  ]);
});
test.each<[form: string, setup: string, expected: Configuration]>([
  [
    "reassigned",
    'let env={STELLA_LOCAL_DEV:"1"}; env={STELLA_LOCAL_DEV:"0"};',
    "unverified",
  ],
  ["constant", 'const env={STELLA_LOCAL_DEV:"1"};', "preload"],
])(
  "classifies shorthand environment bound by %s",
  async (_form, setup, expected) => {
    const result = await discover(
      caller,
      `${setup}
    Bun.spawn({cmd:["bun","test","--preload",path.join(import.meta.dir,"../tests/setup-env.ts"),"child.ts"],env})`,
    );
    expect(result.launches.map(({ configuration }) => configuration)).toEqual([
      expected,
    ]);
  },
);
test.each([
  "const g=globalThis; const {[k]:b}=g; b[m](args)",
  "const g=global; g[k][m](args)",
  "const g=self; g[k][m](args)",
])("selects sources that reach a global object: %s", (source) => {
  expect(mayLaunchWorker(source)).toBe(true);
});
test.each([
  'Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)',
  'Reflect.deleteProperty(self, "fetch")',
  'const KEY=Symbol.for("pool"); Reflect.get(global, KEY)',
  'import {spyOn} from "bun:test"; spyOn(globalThis, "fetch")',
  'Reflect.has(self, "document")',
])(
  "global property operations on other keys are not launches: %s",
  async (source) => {
    expect((await discover(caller, source)).unresolved).toEqual([]);
  },
);
test.each([
  'Reflect.get(globalThis, "Bun").spawn(["bun","child.ts"])',
  "Reflect.get(globalThis, key)",
  'Reflect.get(globalThis, "globalThis").Bun.spawn(args)',
  'Object.getOwnPropertyDescriptor(self, "self").value.Bun.spawn(args)',
  'const Symbol=()=>"Bun"; Reflect.get(globalThis, Symbol()).spawn(args)',
  "const Reflect={has:(o)=>o}; Reflect.has(globalThis).Bun.spawn(args)",
  'const spyOn=(o)=>o; spyOn(globalThis, "fetch").Bun.spawn(args)',
])(
  "global property operations that may reach a launch API require review: %s",
  async (source) => {
    expect((await discover(caller, source)).unresolved).toEqual([
      `${caller}:1`,
    ]);
  },
);
test("skips sources without launch or global references", () => {
  expect(mayLaunchWorker("export const total = (a: number) => a + 1;")).toBe(
    false,
  );
});
test.each(["run-postgres-tests", "run-gated-tests"])(
  "%s preloads the test environment",
  async (runner) => {
    const source = readFileSync(
      path.join(root, "apps/api/scripts", `${runner}.ts`),
      "utf-8",
    );
    expect(await apiBatchPreloads(source)).toEqual([true]);
    expect(
      await apiBatchPreloads(
        source.replaceAll(
          "API_TEST_PRELOADS.environment",
          "API_TEST_PRELOADS.postgres",
        ),
      ),
    ).toEqual([false]);
  },
);

test.each([
  "scripts/generate-capability-runtime.ts",
  "scripts/migrate-shared-test-template.ts",
  "src/db/migrate.ts",
])("package tooling launches apps/api/%s", (file) => {
  expect(
    launches.some(
      (entry) =>
        entry.site.startsWith("packages/") &&
        entry.worker === `apps/api/${file}`,
    ),
  ).toBe(true);
});

test("resolves package commands with a literal API cwd", async () => {
  const result = await discover(
    "packages/scripts/src/launch.ts",
    'Bun.spawn(["bun","src/db/migrate.ts"],{cwd:"apps/api"})',
  );
  expect(result.workers).toEqual(["apps/api/src/db/migrate.ts"]);
});
test("local exports require review even when the binding has a classified call", async () => {
  const result = await discover(
    caller,
    'const run=Bun.spawn; run(["git"]);\nexport {run as start}',
  );
  expect(result.unresolved).toEqual([`${caller}:2`]);
});
