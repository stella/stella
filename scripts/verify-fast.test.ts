import { panic } from "better-result";
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import { CI_GENERATED_OUTPUTS } from "../packages/scripts/src/generated-files";
import designLintBacklog from "./design-lint-baseline.json" with { type: "json" };
import { GENERATORS, globWitness } from "./generated-files";
import {
  collectFastPreflightDiff,
  type FastPreflightRunner,
  formatFastPreflightPlan,
  parseNameStatusZ,
  planFastPreflightSteps,
  planShellFormat,
  readCiShfmtVersion,
  repositoryCheckGap,
  runFastPreflightSteps,
  uncheckedFamilies,
} from "./verify-fast";

const ids = (steps: ReturnType<typeof planFastPreflightSteps>): string[] =>
  steps.map((step) => step.id);

test("only UI production sources select the read-only UI report check", () => {
  const ui = (file: string) =>
    planFastPreflightSteps([file], "origin/main").find(
      (step) => step.id === "ui-api-report",
    );
  expect(ui("packages/ui/src/components/dialog.tsx")?.command).toEqual([
    "bun",
    "--preload",
    "./scripts/offline-network-preload.ts",
    "scripts/package-api-report.ts",
    "--check",
    "--ui",
  ]);
  expect(ui("packages/ui/src/index.ts")).toBeDefined();
  expect(ui("packages/ui/src/components/dialog.dom.test.tsx")).toBeUndefined();
  expect(ui("packages/ui/src/tests/model.ts")).toBeUndefined();
  expect(ui("packages/ui/src/calendar/day.playwright.spec.ts")).toBeUndefined();
  expect(
    ui("packages/ui/src/calendar/fixtures/day.fixture.tsx"),
  ).toBeUndefined();
  expect(ui("packages/ui/api-report.json")).toBeUndefined();
  expect(ui("packages/workspace-ui/src/index.ts")).toBeUndefined();
});

test("the web source lists run for each web module and for their own files", () => {
  const lists = (file: string) =>
    planFastPreflightSteps([file], "origin/main").filter(
      ({ id }) => id === "web-source-lists",
    );
  for (const file of [
    "apps/web/src/lib/loader.ts",
    "apps/web/src/components/viewer/viewer.tsx",
    "apps/web/src/components/viewer/viewer-coverage.test.ts",
    "apps/web/src/components/inspector/new-chat-scope.test.ts",
    "apps/web/src/dialog-form-inventory.test.ts",
    "apps/web/src/features/knowledge/views/knowledge-views-boundary.test.ts",
    "apps/web/src/toolbar-icon-rows.test.ts",
  ]) {
    expect(lists(file), file).toHaveLength(1);
  }
  for (const file of [
    "apps/web/src/lib/loader.test.ts",
    "apps/web/src/components/viewer/viewer.dom.test.tsx",
    "apps/web/src/styles.css",
    "apps/web/e2e/core/chat.spec.ts",
    "apps/api/src/lib/loader.ts",
  ]) {
    expect(lists(file), file).toEqual([]);
  }
  const root = path.resolve(import.meta.dir, "../apps/web");
  const tests = lists("apps/web/src/lib/loader.ts")
    .flatMap(({ command }) => command)
    .filter((argument) => argument.endsWith(".test.ts"));
  expect(tests).toHaveLength(5);
  for (const file of tests) {
    expect(existsSync(path.join(root, file)), file).toBe(true);
  }
});

test("planFastPreflightSteps returns empty plan for empty diff", () => {
  expect(planFastPreflightSteps([], "origin/main")).toEqual([]);
  expect(formatFastPreflightPlan([], [])).toEqual([
    "verify --fast: no checks needed for current diff",
  ]);
});

test("planFastPreflightSteps runs type-aware oxlint only on changed .ts/.tsx files present on disk outside rule fixtures", () => {
  const steps = planFastPreflightSteps(
    [
      "README.md",
      "scripts/foo.ts",
      "apps/web/src/App.tsx",
      "scripts/gone.ts",
      ".oxlint-plugins/__fixtures__/some-rule.fixture.ts",
    ],
    "origin/main",
    { missingFiles: new Set(["scripts/gone.ts"]) },
  );
  expect(ids(steps)).toEqual([
    "bun-lint-type-aware",
    "result-consumption-rest",
    "transfer-read-guard",
    "ui-usage-ledger",
    "env-usages",
    "child-output-buffer",
    "root-check-closure",
    "install-free-ci",
    "web-source-lists",
    "result-boundary",
    "ratchet-changed-files",
  ]);
  expect(steps[0]?.command).toEqual([
    "bun",
    "scripts/lint.ts",
    "--files",
    "--no-error-on-unmatched-pattern",
    "apps/web/src/App.tsx",
    "scripts/foo.ts",
  ]);
});

test("planFastPreflightSteps plans dedupe + lint:ws for bun.lock or any package.json", () => {
  expect(ids(planFastPreflightSteps(["bun.lock"], "origin/main"))).toEqual([
    "dedupe-check",
    "lint-ws",
    "tailwind-sources",
    "patched-dependencies",
    "resolution-ranges",
    "mailauth-nodemailer",
  ]);
  expect(ids(planFastPreflightSteps(["package.json"], "origin/main"))).toEqual([
    "dedupe-check",
    "lint-ws",
    "tailwind-sources",
    "install-free-ci",
    "patched-dependencies",
    "resolution-ranges",
  ]);
  expect(
    ids(planFastPreflightSteps(["apps/web/package.json"], "origin/main")),
  ).toEqual([
    "dedupe-check",
    "lint-ws",
    "tailwind-sources",
    "ci-gate-coverage",
    "patched-dependencies",
    "resolution-ranges",
  ]);
});

test("planFastPreflightSteps plans api memory batches for api test topology or test-peak-rss.json", () => {
  expect(
    ids(planFastPreflightSteps(["apps/api/test-peak-rss.json"], "origin/main")),
  ).toEqual(["api-memory-batches"]);
  expect(
    ids(planFastPreflightSteps(["apps/api/src/foo.test.ts"], "origin/main")),
  ).toEqual([
    "bun-lint-type-aware",
    "property-ids",
    "api-memory-batches",
    "projection-totality",
    "env-usages",
    "failure-tags",
    "child-output-buffer",
    "connection-budget",
    "api-test-timeouts",
    "ci-gate-coverage",
    "result-boundary",
    "ratchet-changed-files",
  ]);
  // Plain modification (not add/delete/rename) skips memory batches when context is provided.
  expect(
    ids(
      planFastPreflightSteps(["apps/api/src/foo.test.ts"], "origin/main", {
        apiTestTopologyChanged: false,
      }),
    ),
  ).toEqual([
    "bun-lint-type-aware",
    "property-ids",
    "projection-totality",
    "env-usages",
    "failure-tags",
    "child-output-buffer",
    "connection-budget",
    "api-test-timeouts",
    "ci-gate-coverage",
    "result-boundary",
    "ratchet-changed-files",
  ]);
  expect(
    ids(
      planFastPreflightSteps(["apps/api/src/foo.test.ts"], "origin/main", {
        apiTestTopologyChanged: true,
      }),
    ),
  ).toEqual([
    "bun-lint-type-aware",
    "property-ids",
    "api-memory-batches",
    "projection-totality",
    "env-usages",
    "failure-tags",
    "child-output-buffer",
    "connection-budget",
    "api-test-timeouts",
    "ci-gate-coverage",
    "result-boundary",
    "ratchet-changed-files",
  ]);
});

test("planFastPreflightSteps passes every changed, existing test file to the property id check", () => {
  const steps = planFastPreflightSteps(
    [
      "apps/web/src/a.test.tsx",
      "packages/folio/src/b.test.ts",
      "packages/folio/src/gone.test.ts",
      "packages/folio/src/c.ts",
      "packages/property-testing/src/d.test.ts",
      "scripts/e.test.ts",
    ],
    "origin/main",
    { missingFiles: new Set(["packages/folio/src/gone.test.ts"]) },
  );
  expect(steps.find((step) => step.id === "property-ids")?.command).toEqual([
    "bun",
    "scripts/check-property-ids.ts",
    "apps/web/src/a.test.tsx",
    "packages/folio/src/b.test.ts",
    "packages/property-testing/src/d.test.ts",
    "scripts/e.test.ts",
  ]);
  expect(
    ids(planFastPreflightSteps(["packages/folio/src/c.ts"], "origin/main")),
  ).not.toContain("property-ids");
});

test("planFastPreflightSteps plans parser version check for case-law paths with base env", () => {
  for (const file of [
    "apps/api/src/handlers/case-law/search.ts",
    "apps/api/src/lib/case-law/parser.ts",
    "packages/case-law-core/src/index.ts",
  ]) {
    const steps = planFastPreflightSteps([file], "abc1234");
    const parserStep = steps.find((step) => step.id === "parser-versions");
    expect(parserStep).toEqual({
      id: "parser-versions",
      name: "check parser versions",
      command: ["bun", "scripts/check-parser-versions.ts"],
      env: { BASE_SHA: "abc1234", HEAD_SHA: "HEAD" },
    });
  }
});

test("planFastPreflightSteps plans generated-files-guard for generated-files.ts, apps/api/src/lib/**, and packages/**", () => {
  for (const file of [
    "scripts/generated-files.ts",
    "apps/api/src/lib/nested/helper.ts",
    "packages/errors/src/index.ts",
  ]) {
    const steps = planFastPreflightSteps([file], "origin/main");
    expect(ids(steps)).toContain("generated-files-guard");
  }
});

test("planFastPreflightSteps plans ci-checks guards for .github/ci-checks/** and global-rule-inputs.json", () => {
  const planned = (file: string) =>
    ids(planFastPreflightSteps([file], "origin/main"));
  expect(planned(".github/ci-checks/ci-checks-rest.yml")).toEqual([
    "ci-checks-guards",
    "env-usages",
    "root-check-closure",
    "install-free-ci",
    "ci-gate-coverage",
    "workflow-cache-policy",
    "flaky-test-quarantine",
  ]);
  expect(planned(".github/global-rule-inputs.json")).toEqual([
    "ci-checks-guards",
    "root-check-closure",
  ]);
});

test("planFastPreflightSteps plans the check of each catalog a change can break", () => {
  const planned = (file: string) =>
    ids(planFastPreflightSteps([file], "origin/main")).filter((id) =>
      id.startsWith("i18n-"),
    );
  expect(planned("apps/web/src/i18n/langs/es.json")).toEqual(["i18n-web"]);
  expect(planned("apps/mobile/src/i18n/langs/en.json")).toEqual([
    "i18n-mobile",
  ]);
  expect(planned("apps/web/src/i18n/glossary.json")).toEqual([
    "i18n-web",
    "i18n-landing",
    "i18n-desktop",
    "i18n-mobile",
    "i18n-outlook",
    "i18n-transactional",
  ]);
  // A use removed in a source can only leave a key unused: CI looks for that.
  expect(planned("apps/web/src/app.tsx")).toEqual([]);
  expect(planned("apps/api/src/server.ts")).toEqual([]);
});

test("planFastPreflightSteps holds a file of the lint backlog at its count", () => {
  const listed = Object.keys(
    designLintBacklog["eslint/max-lines-per-function"],
  ).at(0);
  expect(listed).toBeDefined();
  for (const file of [listed ?? "", "lint/design/oxlint.config.ts"]) {
    expect(ids(planFastPreflightSteps([file], "origin/main"))).toContain(
      "design-lint-baseline",
    );
  }
  expect(
    ids(planFastPreflightSteps(["apps/api/src/not-listed.ts"], "origin/main")),
  ).not.toContain("design-lint-baseline");
});

test("planFastPreflightSteps runs the source ledgers for the files they count", () => {
  const plan = (file: string) => planFastPreflightSteps([file], "abc1234");
  expect(ids(plan("apps/web/src/view.tsx"))).toEqual([
    "bun-lint-type-aware",
    "transfer-read-guard",
    "ui-usage-ledger",
    "env-usages",
    "child-output-buffer",
    "web-source-lists",
    "result-boundary",
    "ratchet-changed-files",
  ]);
  const transfer = (files: string[]) =>
    planFastPreflightSteps(files, "abc1234").find(
      ({ id }) => id === "transfer-read-guard",
    )?.command;
  expect(transfer(["apps/web/src/view.tsx", "apps/api/src/server.ts"])).toEqual(
    [
      "bun",
      "scripts/transfer-read-guard.ts",
      "--files",
      "apps/api/src/server.ts",
      "apps/web/src/view.tsx",
    ],
  );
  // A changed rule or budget reaches every file.
  expect(
    transfer([
      "apps/web/src/view.tsx",
      "scripts/transfer-read-guard-baseline.json",
    ]),
  ).toEqual(["bun", "scripts/transfer-read-guard.ts"]);
  // The ledger counts every workspace that uses the design system, the API too.
  expect(ids(plan("apps/api/src/server.ts"))).toEqual([
    "bun-lint-type-aware",
    "result-consumption-api",
    "transfer-read-guard",
    "ui-usage-ledger",
    "projection-totality",
    "env-usages",
    "failure-tags",
    "child-output-buffer",
    "connection-budget",
    "result-boundary",
    "ratchet-changed-files",
  ]);
  expect(ids(plan("packages/errors/src/index.ts"))).not.toContain(
    "ui-usage-ledger",
  );
  expect(
    plan("apps/web/src/view.tsx").find(({ id }) => id === "ui-usage-ledger")
      ?.command,
  ).toEqual([
    "bun",
    "scripts/run-custom-lint-tests.ts",
    "./.oxlint-plugins/__tests__/ui-usage-ledger.test.ts",
  ]);
  expect(plan("apps/api/src/server.ts").at(-1)).toEqual({
    id: "ratchet-changed-files",
    name: "ratchet check (changed files)",
    command: ["bun", "scripts/ratchet.ts", "--check", "--changed"],
    env: { RATCHET_BASE_REF: "abc1234" },
    unseen: "metrics that read the whole tree",
  });
  expect(ids(plan("apps/api/src/server.test.ts"))).not.toContain(
    "transfer-read-guard",
  );
  expect(ids(plan("docs/guide.md"))).toEqual([]);
  // The full ratchet covers the changed files too.
  expect(ids(plan("packages/errors/package.json"))).not.toContain(
    "ratchet-changed-files",
  );
});

test("planFastPreflightSteps scans result consumption in the legs that own a changed source file", () => {
  const plan = (files: string[], missingFiles = new Set<string>()) =>
    planFastPreflightSteps(files, "abc1234", { missingFiles }).filter(
      ({ id }) => id.startsWith("result-consumption"),
    );
  expect(plan(["apps/api/src/server.ts"])).toEqual([
    {
      id: "result-consumption-api",
      name: "Result consumption (api, changed files)",
      command: [
        "bun",
        "packages/scripts/src/result-consumption.ts",
        "--without-importers",
        "--base",
        "abc1234",
        "--leg",
        "api",
      ],
      unseen: "unchanged callers of a function that now returns a Result",
    },
  ]);
  expect(
    ids(
      plan([
        "packages/errors/src/index.ts",
        "apps/web/src/App.tsx",
        "apps/api/src/server.ts",
      ]),
    ),
  ).toEqual(["result-consumption-api", "result-consumption-rest"]);
  expect(plan(["docs/guide.md", "apps/api/package.json"])).toEqual([]);
  expect(plan(["apps/api/src/server.test.ts"])).toEqual([]);
  expect(
    plan(["apps/api/src/gone.ts"], new Set(["apps/api/src/gone.ts"])),
  ).toEqual([]);
});

test("a changed web source file names the scan that only CI runs", () => {
  const unseen = (file: string) =>
    planFastPreflightSteps([file], "abc1234").find(
      ({ id }) => id === "bun-lint-type-aware",
    )?.unseen;
  expect(unseen("apps/web/src/App.tsx")).toBe(
    "Result consumption in the web leg",
  );
  expect(unseen("apps/web/src/App.test.tsx")).toBeUndefined();
  expect(unseen("apps/api/src/server.ts")).toBeUndefined();
  expect(
    planFastPreflightSteps(["apps/web/src/App.tsx"], "abc1234").filter(
      ({ id }) => id.startsWith("result-consumption"),
    ),
  ).toEqual([]);
});

test("a run names each gap of its short checks once, pass or fail", async () => {
  const step = (id: string, unseen?: string) => ({
    id,
    name: id,
    command: ["true"],
    ...(unseen === undefined ? {} : { unseen }),
  });
  const steps = [step("a", "callers"), step("b", "callers"), step("c")];
  const gap = "verify --fast: not seen here, only in CI: callers";
  expect(
    formatFastPreflightPlan(steps, []).filter((line) => line === gap),
  ).toHaveLength(1);
  for (const exitCode of [0, 1]) {
    const lines: string[] = [];
    await runFastPreflightSteps({
      steps,
      unchecked: [],
      concurrency: 2,
      run: async (planned) =>
        await Promise.resolve({
          step: planned,
          exitCode,
          elapsedMs: 1,
          stdout: "",
          stderr: "",
        }),
      io: {
        log: (line) => {
          lines.push(line);
        },
        error: () => undefined,
        writeStdout: () => undefined,
        writeStderr: () => undefined,
      },
    });
    expect(lines.filter((line) => line === gap)).toHaveLength(1);
  }
});

const REPO_ROOT = path.join(import.meta.dir, "..");

const shellFormat = (changedFiles: string[], local: string | null) =>
  planShellFormat({
    changedFiles,
    missingFiles: new Set(["scripts/gone.sh"]),
    readCiVersion: () => "3.15.0",
    readLocalVersion: () => local,
  });

test("changed shell files are formatted as in CI, with the release CI installs", () => {
  const { steps, gaps } = shellFormat(
    [
      "scripts/a.sh",
      "scripts/gone.sh",
      "apps/api/docker/collab",
      "scripts/a.ts",
      "docs/shell.md",
    ],
    "3.15.0",
  );
  expect(steps.map(({ command }) => command)).toEqual([
    [
      "shfmt",
      "-i",
      "2",
      "-ci",
      "-d",
      "./scripts/a.sh",
      "./apps/api/docker/collab",
    ],
  ]);
  expect(gaps).toEqual([]);
  expect(formatFastPreflightPlan(steps, []).at(-1)).toBe(
    "verify --fast: not seen here, only in CI: ShellCheck of the shell files",
  );
});

test("a run without CI's shfmt release names the gap and gives no verdict", async () => {
  for (const [local, found] of [
    [null, "none is installed"],
    ["3.14.1", "found 3.14.1"],
  ] as const) {
    const { steps, gaps } = shellFormat(["scripts/a.sh"], local);
    const line = `verify --fast: not seen here, only in CI: lint and format of 1 shell file(s): this needs shfmt 3.15.0, ${found}`;
    expect(steps).toEqual([]);
    expect(formatFastPreflightPlan(steps, [], gaps)).toEqual([line]);
    const lines: string[] = [];
    const collect = (text: string) => {
      lines.push(text);
    };
    expect(
      await runFastPreflightSteps({
        steps,
        unchecked: [],
        gaps,
        run: async () => await Promise.reject(new Error("nothing to run")),
        concurrency: 1,
        io: {
          log: collect,
          error: collect,
          writeStdout: collect,
          writeStderr: collect,
        },
      }),
    ).toBe(0);
    expect(lines).toEqual([line]);
  }
});

test("without a changed shell file nobody asks for shfmt", () => {
  const unexpected = () => {
    throw new Error("asked");
  };
  expect(
    planShellFormat({
      changedFiles: ["scripts/a.ts", "scripts/gone.sh"],
      missingFiles: new Set(["scripts/gone.sh"]),
      readCiVersion: unexpected,
      readLocalVersion: unexpected,
    }),
  ).toEqual({ steps: [], gaps: [] });
});

test("the shell format step runs what CI runs", () => {
  const script = readFileSync(
    path.join(REPO_ROOT, "scripts/ci/check-sources.sh"),
    "utf-8",
  );
  const [step] = shellFormat(["scripts/a.sh"], "3.15.0").steps;
  if (step === undefined) {
    panic("a changed shell file plans no format step");
  }
  expect(script).toContain(
    `${step.command.slice(0, -1).join(" ")} "\${shell_files[@]}"`,
  );
  expect(script).toContain("*.sh | apps/api/docker/collab) shell_files+=");
  expect(readCiShfmtVersion(REPO_ROOT)).toMatch(/^\d+\.\d+\.\d+$/u);
});

test("planFastPreflightSteps plans design-lint-baseline check", () => {
  expect(
    ids(
      planFastPreflightSteps(
        ["scripts/design-lint-baseline.json"],
        "origin/main",
      ),
    ),
  ).toEqual(["design-lint-baseline", "root-check-closure"]);
});

test("planFastPreflightSteps plans instruction-references for agent docs or moved/deleted src files", () => {
  for (const file of [
    ".agents/rules.md",
    ".ai/context.md",
    ".claude/CLAUDE.md",
  ]) {
    expect(ids(planFastPreflightSteps([file], "origin/main"))).toEqual([
      "instruction-references",
      "instruction-enforcement",
    ]);
  }
  expect(
    ids(
      planFastPreflightSteps(["apps/web/src/old.ts"], "origin/main", {
        missingFiles: new Set(["apps/web/src/old.ts"]),
        deletedOrRenamedFiles: new Set(["apps/web/src/old.ts"]),
      }),
    ),
  ).toEqual([
    "transfer-read-guard",
    "ui-usage-ledger",
    "instruction-references",
    "env-usages",
    "child-output-buffer",
    "web-source-lists",
    "result-boundary",
    "ratchet-changed-files",
  ]);
  // Plain modified src file does not trigger instruction-references.
  expect(
    ids(
      planFastPreflightSteps(["apps/web/src/keep.ts"], "origin/main", {
        missingFiles: new Set(),
        deletedOrRenamedFiles: new Set(),
      }),
    ),
  ).not.toContain("instruction-references");
});

test("planFastPreflightSteps plans module-ownership check", () => {
  expect(
    ids(
      planFastPreflightSteps(["scripts/ownership/modules.json"], "origin/main"),
    ),
  ).toEqual(["root-check-closure", "module-ownership"]);
  expect(
    ids(
      planFastPreflightSteps(["docs/module-ownership/index.md"], "origin/main"),
    ),
  ).toEqual(["module-ownership"]);
});

const guardCases = [
  {
    id: "instruction-enforcement",
    files: [
      ".ai/local-skills/conventions-ux/SKILL.md",
      "scripts/instruction-enforcement-ledger.json",
      "AGENTS.md",
    ],
    command: [
      "bun",
      "--preload",
      "./scripts/offline-network-preload.ts",
      "scripts/check-instruction-enforcement.ts",
      "--check",
    ],
  },
  {
    id: "chat-mutation-targets",
    files: [
      "apps/api/src/handlers/chat/chat-schema.ts",
      "apps/api/scripts/chat-mutation-matrix.json",
      "apps/web/src/features/chat/chat-runtime.ts",
      "apps/api/src/handlers/chat/tools/tool-schema.test.ts",
    ],
    command: ["bun", "apps/api/scripts/chat-mutation-matrix.ts", "--check"],
  },
  {
    id: "ci-event-policy",
    files: [
      ".github/workflows/mobile-share-journey.yml",
      ".github/ci-event-policy.json",
      ".github/actions/setup/action.yml",
    ],
    command: ["bun", "scripts/check-ci-event-policy.ts"],
  },
  {
    id: "tailwind-sources",
    files: [
      "apps/mobile/package.json",
      "apps/mobile/global.css",
      "bun.lock",
      "packages/chat/src/view.tsx",
    ],
    command: ["bun", "run", "check:tailwind-sources"],
  },
  {
    id: "grant-release-order",
    files: [
      "apps/api/drizzle/20260823190000_public_law_reader_role/migration.sql",
      "apps/api/src/lib/public-law-relations.ts",
      "apps/api/src/lib/db/role-privilege-census.json",
    ],
    command: ["bun", "scripts/check-grant-release-order.ts"],
  },
  {
    id: "projection-totality",
    files: [
      "apps/api/src/handlers/entities/citations/list.ts",
      "apps/api/src/lib/smoke-session/journey-prerequisites.ts",
      "scripts/projection-totality.allowlist.json",
    ],
    command: ["bun", "run", "check:projection-totality"],
  },
];
test("workflow changes check base revisions and API log guards together", () => {
  for (const file of [
    ".github/workflows/ci.yml",
    "scripts/diff-scoped-steps.ts",
    "scripts/ci/guard-committed-side-effects.sh",
  ]) {
    const policy = planFastPreflightSteps([file], "origin/main").find(
      (step) => step.id === "workflow-cache-policy",
    );
    expect(policy?.command).toContain("scripts/diff-scoped-steps.test.ts");
    expect(policy?.command).toContain(
      "scripts/committed-side-effects-workflows.test.ts",
    );
  }
});

const censusCommand = [
  "bun",
  "test",
  "scripts/ci-root-checks.test.ts",
  "scripts/flaky-test-evidence.test.ts",
  "scripts/global-rule-inputs.test.ts",
];
test("a reader edit or a new workflow command runs the three CI censuses once", () => {
  const commands = (paths: string[]) =>
    planFastPreflightSteps(paths, "origin/main")
      .filter((step) => step.id === "root-check-closure")
      .map((step) => step.command);
  const paths = [
    "apps/api/scripts/test-batch-plan.ts",
    ".github/workflows/ci.yml",
    ".github/actions/checkout/action.yml",
    ".github/ci-checks/ci-checks-rest.yml",
    ".github/global-rule-inputs.json",
    "scripts/ci-root-check-inputs.json",
    "scripts/flaky-test-evidence.ts",
  ];
  for (const file of paths) {
    expect(commands([file]), file).toEqual([censusCommand]);
  }
  expect(commands(paths)).toEqual([censusCommand]);
  expect(
    commands([
      "apps/api/src/handlers/chat/list.ts",
      "apps/web/src/routes/help.tsx",
    ]),
  ).toEqual([]);
});

test.each(guardCases)(
  "fast guards select $id once and skip unrelated paths",
  ({ id, files, command }) => {
    const commands = (paths: string[]) =>
      planFastPreflightSteps(paths, "origin/main")
        .filter((step) => step.id === id)
        .map((step) => step.command);
    for (const file of files) {
      expect(commands([file])).toEqual([command]);
    }
    expect(commands(files)).toEqual([command]);
    expect(commands(["apps/web/src/routes/help.tsx"])).toEqual([]);
  },
);

// The test that fails is rarely the file that changed, so each case names an
// input the check reads and a neighbour it does not.
test.each([
  [
    "package-launches",
    "packages/agent-engine/src/process-tree.ts",
    "apps/api/src/a.ts",
  ],
  ["failure-tags", "packages/errors/src/new-error.ts", "apps/api/scripts/a.ts"],
  ["child-output-buffer", "apps/desktop/tests/clip.mts", "docs/a.md"],
  [
    "connection-budget",
    "apps/api/scripts/run-postgres-tests.ts",
    "packages/a/src/a.ts",
  ],
  ["api-test-timeouts", "apps/api/src/a.test.ts", "apps/api/src/a.ts"],
  ["root-check-closure", "scripts/ratchet.ts", "apps/api/src/handlers/a.ts"],
  ["install-free-ci", "scripts/diff-scoped-steps.ts", "apps/web/src/a.ts"],
  [
    "ci-gate-coverage",
    "apps/api/scripts/a.postgres.test.ts",
    "apps/api/scripts/a.ts",
  ],
  ["result-boundary", "apps/web/src/app.tsx", "scripts/a.ts"],
  ["patched-dependencies", "patches/a.patch", "docs/a.md"],
  ["resolution-ranges", "apps/api/package.json", "docs/a.md"],
  ["mailauth-nodemailer", "bun.lock", "package.json"],
  [
    "workflow-cache-policy",
    ".github/actions/ci-install/action.yml",
    ".github/CODEOWNERS",
  ],
  [
    "flaky-test-quarantine",
    ".github/workflows/nightly.yml",
    ".github/CODEOWNERS",
  ],
  [
    "migration-identity",
    "apps/api/drizzle/20990101000000_a/migration.sql",
    "apps/api/src/a.ts",
  ],
])(
  "%s runs for a file it reads and not for its neighbour",
  (id, read, other) => {
    const planned = (file: string) =>
      ids(planFastPreflightSteps([file], "origin/main")).filter(
        (step) => step === id,
      );
    expect(planned(read)).toEqual([id]);
    expect(planned(other)).toEqual([]);
  },
);

test("the bridge version step runs for every file its script holds", () => {
  const listed = Bun.spawnSync(
    [
      "bash",
      "-c",
      `source scripts/bridge-surface-files.sh; printf '%s\\n' "\${bridge_files[@]}"`,
    ],
    { cwd: path.resolve(import.meta.dir, ".."), stdout: "pipe" },
  );
  const files = listed.stdout.toString().trim().split("\n");
  expect(files).toContain("apps/desktop/src-tauri/src/bridge.rs");
  for (const file of files) {
    expect(ids(planFastPreflightSteps([file], "origin/main")), file).toContain(
      "bridge-version",
    );
  }
  expect(
    ids(planFastPreflightSteps(["apps/desktop/src/app.tsx"], "origin/main")),
  ).not.toContain("bridge-version");
});

test("the failure tag step is its generated family's check, for each of its inputs", () => {
  const family = GENERATORS.find(({ id }) => id === "failure-tags");
  expect(family?.inputs.length).toBeGreaterThan(0);
  for (const input of family?.inputs ?? []) {
    const step = planFastPreflightSteps(
      [globWitness(input)],
      "origin/main",
    ).find(({ id }) => id === "failure-tags");
    expect(step?.command, input).toEqual(family?.check ?? undefined);
  }
});

test("a repository check counts as run only when every command of it is planned", () => {
  const source = Bun.YAML.stringify({
    checks: [
      { name: "whole", run: "bun scripts/check-resolution-ranges.ts" },
      {
        name: "half",
        run: "bun test scripts/a.test.ts\nbun scripts/check-patched-dependencies.ts\n",
      },
      { name: "other", run: "bun test scripts/b.test.ts" },
    ],
  });
  const steps = planFastPreflightSteps(["bun.lock"], "origin/main");
  expect(repositoryCheckGap(source, steps)).toBe("2 of 3 repository checks");
  expect(() => repositoryCheckGap("jobs: {}", steps)).toThrow(
    "lists no checks",
  );
});

test("projection totality reports missing generated inputs once and still runs", async () => {
  const repo = mkdtempSync(path.join(tmpdir(), "verify-projection-"));
  const steps = planFastPreflightSteps(
    ["apps/api/src/server.ts"],
    "origin/main",
  ).filter((step) => step.id === "projection-totality");
  const hint =
    "verify --fast: generated files are missing, so projection totality sees fewer imports here; run bun run generate";
  const check = async () => {
    const logs: string[] = [];
    const ran: string[] = [];
    const status = await runFastPreflightSteps({
      repo,
      steps,
      unchecked: [],
      concurrency: 1,
      run: async (step) => {
        ran.push(step.id);
        return { step, exitCode: 0, elapsedMs: 1, stdout: "", stderr: "" };
      },
      io: {
        log: (line) => {
          logs.push(line);
        },
        error: panic,
        writeStdout: panic,
        writeStderr: panic,
      },
    });
    expect(status).toBe(0);
    expect(ran).toEqual(["projection-totality"]);
    return logs.filter((line) => line.includes("bun run generate"));
  };
  try {
    expect(await check()).toEqual([hint]);
    for (const file of CI_GENERATED_OUTPUTS.capabilityRuntime) {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), "");
    }
    expect(await check()).toEqual([]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("workflow evidence compares product and test changes with the selected base", () => {
  for (const file of [
    "apps/api/src/handlers/tasks/create.ts",
    "apps/api/src/lib/tasks/update-task.ts",
    "docs/capability-coverage.md",
    "apps/api/src/tests/workflows/tasks.create.test.ts",
    "apps/web/e2e/core/workflows.ts",
    "apps/web/e2e/core/areas/matters.ts",
    "apps/web/e2e/core/exceptions/money-gaps.json",
    "apps/web/src/routes/_protected.time.tsx",
    "apps/api/src/bullmq-queue-hosts.ts",
    "scripts/journey-coverage.ts",
    "packages/scripts/src/chat-matrix-scenarios.ts",
    "apps/api/scripts/draft-mutation-matrix.json",
    "scripts/workflow-evidence.ts",
    "scripts/guard-rollouts/workflow-evidence.json",
  ]) {
    const steps = planFastPreflightSteps([file], "deadbeef");
    expect(steps.find((step) => step.id === "workflow-evidence")).toEqual({
      id: "workflow-evidence",
      name: "Workflow evidence",
      command: ["bun", "scripts/workflow-evidence.ts", "--base", "deadbeef"],
      env: { RATCHET_BASE_REF: "deadbeef" },
    });
  }
  expect(ids(planFastPreflightSteps(["README.md"], "deadbeef"))).not.toContain(
    "workflow-evidence",
  );
});

const checkReaderOrder = async (reader: string) => {
  const planned = planFastPreflightSteps(
    ["apps/api/src/handlers/chat/send.ts"],
    "origin/main",
  );
  const order = planned.map(({ id }) => id);
  expect(order).toContain(reader);
  expect(order.indexOf(reader)).toBeLessThan(
    order.indexOf("mcp-surface-compat"),
  );
  for (const concurrency of [1, 2, planned.length]) {
    const events: string[] = [];
    await runFastPreflightSteps({
      steps: planned,
      unchecked: [],
      concurrency,
      run: async (step) => {
        events.push(`start ${step.id}`);
        if (step.id === reader) {
          // Every other step that may start has started by then.
          await setImmediate();
        }
        events.push(`end ${step.id}`);
        return { step, exitCode: 0, elapsedMs: 1, stdout: "", stderr: "" };
      },
      io: {
        log: () => undefined,
        error: () => undefined,
        writeStdout: () => undefined,
        writeStderr: () => undefined,
      },
    });
    expect(events).toHaveLength(planned.length * 2);
    expect(events.indexOf(`end ${reader}`)).toBeLessThan(
      events.indexOf("start mcp-surface-compat"),
    );
  }
};

test.each(["result-consumption-api", "projection-totality"])(
  "the MCP surface check waits for %s to finish reading sources",
  checkReaderOrder,
);

test("the MCP surface check runs when a tool, a capability or a contract schema changes", () => {
  for (const file of [
    "apps/api/src/mcp/tools/case-law.ts",
    "apps/api/src/handlers/tasks/create.ts",
    "packages/api-contract/src/legislation-expression.ts",
    "packages/cli/capabilities/tasks.create.json",
  ]) {
    expect(
      planFastPreflightSteps([file], "deadbeef").find(
        (step) => step.id === "mcp-surface-compat",
      ),
    ).toEqual({
      id: "mcp-surface-compat",
      name: "MCP surface compatibility with the last release",
      command: ["bun", "run", "check:mcp-surface-compat"],
      after: [
        "result-consumption-api",
        "result-consumption-rest",
        "projection-totality",
      ],
    });
  }
  for (const file of [
    "apps/api/src/lib/tasks/update-task.ts",
    "apps/web/src/example.ts",
    "packages/api-contract/package.json",
    "packages/cli/src/index.ts",
  ]) {
    expect(ids(planFastPreflightSteps([file], "deadbeef"))).not.toContain(
      "mcp-surface-compat",
    );
  }
});

test("shared type source changes check both app projects for unchanged consumers", () => {
  const projectChecks = (file: string, missingFiles = new Set<string>()) =>
    planFastPreflightSteps([file], "origin/main", { missingFiles }).filter(
      ({ id }) => id.startsWith("shared-types-"),
    );
  const schema = "apps/api/src/db/schema/task.ts";
  for (const file of [
    "apps/api/src/lib/audit/audit-types.ts",
    schema,
    "packages/api-contract/src/legislation-expression.ts",
    "./packages/api-contract/src/law/citations.ts",
  ]) {
    expect(
      projectChecks(file).map(({ command }) => command),
      file,
    ).toEqual([
      ["bun", "--cwd=packages/cli", "run", "codegen:runtime"],
      [
        "bun",
        "check",
        "-i",
        "--no-pretty",
        "--all",
        "--project=apps/api/tsconfig.json",
      ],
      [
        "bun",
        "check",
        "-i",
        "--no-pretty",
        "--all",
        "--project=apps/web/tsconfig.json",
      ],
    ]);
  }
  expect(projectChecks(schema, new Set([schema]))).toHaveLength(3);
  for (const file of [
    "apps/api/src/lib/audit/write-audit.ts",
    "apps/api/src/db/schema-index/tables.ts",
    "packages/api-contract/src/README.md",
    "packages/api-contract/package.json",
    "apps/web/src/features/tasks/task.tsx",
  ]) {
    expect(projectChecks(file), file).toEqual([]);
  }
});

test("the ratchet runs against the selected base when its resolver, metrics or inputs change", () => {
  for (const file of [
    "packages/errors/package.json",
    "packages/scripts/src/git-objects.ts",
    "packages/scripts/src/tree-base-revision.ts",
    "scripts/ratchet.ts",
    "scripts/ratchet-allowances/foo.json",
    "apps/api/src/lib/top-level.ts",
  ]) {
    const steps = planFastPreflightSteps([file], "deadbeef");
    const ratchet = steps.find((step) => step.id === "ratchet-check");
    expect(ratchet).toEqual({
      id: "ratchet-check",
      name: "ratchet check",
      command: ["bun", "scripts/ratchet.ts", "--check"],
      env: { RATCHET_BASE_REF: "deadbeef" },
    });
  }
  // Deeply nested file under apps/api/src/lib/** should not trigger top-level ratchet check.
  expect(
    ids(
      planFastPreflightSteps(["apps/api/src/lib/sub/deep.ts"], "origin/main"),
    ),
  ).not.toContain("ratchet-check");
});

test("parseNameStatusZ tracks deleted, renamed, and api test topology changes", () => {
  const raw = [
    "M",
    "apps/api/src/existing.test.ts",
    "A",
    "apps/api/src/new.test.ts",
    "D",
    "apps/web/src/removed.ts",
    "R100",
    "apps/web/src/before.ts",
    "apps/web/src/after.ts",
    "",
  ].join("\0");
  const parsed = parseNameStatusZ(raw);
  expect(parsed.apiTestTopologyChanged).toBe(true);
  expect([...parsed.deletedOrRenamedFiles].toSorted()).toEqual([
    "apps/web/src/after.ts",
    "apps/web/src/before.ts",
    "apps/web/src/removed.ts",
  ]);
});

test("runFastPreflightSteps runs with bounded concurrency and reports failures cleanly", async () => {
  const steps = planFastPreflightSteps(
    ["bun.lock", "scripts/design-lint-baseline.json", ".agents/guide.md"],
    "origin/main",
  );
  let active = 0;
  let peak = 0;
  const gates = steps.map(() => Promise.withResolvers<undefined>());
  let started = 0;
  const runner: FastPreflightRunner = async (step) => {
    const slot = started;
    started += 1;
    active += 1;
    peak = Math.max(peak, active);
    if (slot === 0) {
      await gates[0]?.promise;
    } else if (slot === 1) {
      gates[0]?.resolve(undefined);
    }
    active -= 1;
    return {
      step,
      exitCode: step.id === "lint-ws" ? 1 : 0,
      elapsedMs: 10,
      stdout: step.id === "lint-ws" ? "workspace mismatch\n" : "",
      stderr: "",
    };
  };

  const logs: string[] = [];
  const errors: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const status = await runFastPreflightSteps({
    steps,
    unchecked: [],
    run: runner,
    concurrency: 2,
    io: {
      log: (line) => {
        logs.push(line);
      },
      error: (line) => {
        errors.push(line);
      },
      writeStdout: (chunk) => {
        stdout.push(chunk);
      },
      writeStderr: (chunk) => {
        stderr.push(chunk);
      },
    },
  });

  expect(status).toBe(1);
  expect(peak).toBeLessThanOrEqual(2);
  expect(
    logs.some((line) => line.includes(`completed ${steps.length} steps in`)),
  ).toBe(true);
  expect(errors.some((line) => line.includes("1 check failed:"))).toBe(true);
  expect(errors.some((line) => line.includes("bun run lint:ws"))).toBe(true);
  expect(stdout).toEqual(["workspace mismatch\n"]);
  expect(stderr).toEqual([]);
});

test("the last stdout line lists complete failed step IDs in plan order", async () => {
  const summary = async (stepIds: string[]) => {
    const logs: string[] = [];
    await runFastPreflightSteps({
      steps: stepIds.map((id) => ({ id, name: "check", command: ["bun"] })),
      unchecked: ["other"],
      concurrency: 2,
      run: async (step) => {
        if (step.id === stepIds[0]) {
          await setImmediate();
        }
        return {
          step,
          exitCode: step.id === "ok" ? 0 : 1,
          elapsedMs: 1,
          stdout: "",
          stderr: "",
        };
      },
      io: {
        log: (line) => {
          logs.push(line);
        },
        error: () => undefined,
        writeStdout: () => undefined,
        writeStderr: () => undefined,
      },
    });
    const lines = logs.filter((line) =>
      line.startsWith("verify --fast: failed-steps="),
    );
    if (lines.length > 0) {
      expect(lines).toEqual(logs.slice(-1));
    }
    return lines;
  };
  expect(
    await summary(["mcp-surface-compat", "bad/id", "ok", "lint-ws"]),
  ).toEqual(["verify --fast: failed-steps=mcp-surface-compat,lint-ws"]);
  const long = "a".repeat(198);
  expect(await summary([long, "b", "c"])).toEqual([
    `verify --fast: failed-steps=${long},b`,
  ]);
  expect(await summary(["ok"])).toEqual([]);
  expect(await summary(["x".repeat(201)])).toEqual([]);
});

test("a family counts as checked only when a planned step runs its check", () => {
  const families = GENERATORS.filter(({ id }) =>
    ["module-ownership", "online-migration-entries"].includes(id),
  );
  expect(
    uncheckedFamilies(
      families,
      planFastPreflightSteps(["scripts/ownership/modules.ts"], "origin/main"),
    ),
  ).toEqual(["online-migration-entries"]);
  expect(
    uncheckedFamilies(
      families,
      planFastPreflightSteps(["apps/web/src/example.ts"], "origin/main"),
    ).toSorted(),
  ).toEqual(["module-ownership", "online-migration-entries"]);
});

test("unchecked families close a fast run before any failed-step summary", async () => {
  const unchecked = ["cli-registry", "online-migration-entries"];
  const notice =
    "verify --fast: not checked here: cli-registry, online-migration-entries: run bun run verify";
  const planned = planFastPreflightSteps(["bun.lock"], "origin/main");
  for (const steps of [[], planned]) {
    for (const exitCode of steps.length === 0 ? [0] : [0, 1]) {
      const lines: string[] = [];
      const record = (line: string) => {
        lines.push(line);
      };
      const status = await runFastPreflightSteps({
        steps,
        unchecked,
        run: async (step) => ({
          step,
          exitCode,
          elapsedMs: 1,
          stdout: "",
          stderr: "",
        }),
        concurrency: 1,
        io: {
          log: record,
          error: record,
          writeStdout: record,
          writeStderr: record,
        },
      });
      expect(status).toBe(exitCode);
      if (exitCode === 0) {
        expect(lines.at(-1)).toBe(notice);
      } else {
        expect(lines.slice(-2)).toEqual([
          notice,
          `verify --fast: failed-steps=${steps.map((step) => step.id).join(",")}`,
        ]);
      }
      expect(lines.join("\n")).not.toContain("no checks needed");
    }
    expect(formatFastPreflightPlan(steps, unchecked).at(-1)).toBe(notice);
  }
});

test("collectFastPreflightDiff and --fast --list reflect git diff + untracked files", () => {
  const tempRepo = mkdtempSync(path.join(tmpdir(), "stella-verify-fast-"));
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: tempRepo,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString());
    }
    return result.stdout.toString().trim();
  };
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    mkdirSync(path.join(tempRepo, "scripts"));
    const script = path.join(tempRepo, "scripts/guard.ts");
    writeFileSync(script, 'import "./old";\nexport const limit = 1;\n');
    writeFileSync(path.join(tempRepo, "README.md"), "hello\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);
    const baseSha = git(["rev-parse", "HEAD"]);

    // Clean tree -> empty plan.
    const cleanDiff = collectFastPreflightDiff(tempRepo, baseSha);
    expect(cleanDiff.changedFiles).toEqual([]);
    expect(
      planFastPreflightSteps(
        cleanDiff.changedFiles,
        cleanDiff.base,
        cleanDiff.context,
      ),
    ).toEqual([]);

    // Untracked TS file + modified manifest -> planned steps.
    writeFileSync(path.join(tempRepo, "package.json"), "{}\n");
    writeFileSync(path.join(tempRepo, "new-file.ts"), "export const x = 1;\n");
    const dirtyDiff = collectFastPreflightDiff(tempRepo, baseSha);
    expect(dirtyDiff.changedFiles).toEqual(["new-file.ts", "package.json"]);
    const steps = planFastPreflightSteps(
      dirtyDiff.changedFiles,
      dirtyDiff.base,
      dirtyDiff.context,
    );
    expect(ids(steps)).toEqual([
      "bun-lint-type-aware",
      "result-consumption-rest",
      "dedupe-check",
      "lint-ws",
      "tailwind-sources",
      "env-usages",
      "child-output-buffer",
      "install-free-ci",
      "patched-dependencies",
      "resolution-ranges",
    ]);
    expect(formatFastPreflightPlan(steps, [])).toEqual([
      "fast: bun lint --type-aware --type-check (1 file) — bun scripts/lint.ts --files --no-error-on-unmatched-pattern new-file.ts",
      `fast: Result consumption (rest, changed files) — bun packages/scripts/src/result-consumption.ts --without-importers --base ${dirtyDiff.base} --leg rest`,
      "fast: bun dedupe --check — bun --no-env-file dedupe --check",
      "fast: bun run lint:ws — bun run lint:ws",
      "fast: Tailwind sources — bun run check:tailwind-sources",
      "fast: Cataloged environment reads — bun --no-env-file scripts/env-tool.ts usages new-file.ts",
      "fast: Child process output limits — bun test --timeout 35000 scripts/child-output-buffer.test.ts",
      "fast: Steps before the install — bun test --timeout 35000 scripts/install-free-ci.test.ts",
      "fast: Patched dependencies apply — bun scripts/check-patched-dependencies.ts",
      "fast: Resolution range guard — bun scripts/check-resolution-ranges.ts",
      "verify --fast: not seen here, only in CI: unchanged callers of a function that now returns a Result",
      "verify --fast: not seen here, only in CI: environment keys that nothing reads",
    ]);

    const closure = () => {
      const diff = collectFastPreflightDiff(tempRepo, baseSha);
      return planFastPreflightSteps(diff.changedFiles, diff.base, diff.context)
        .filter((step) => step.id === "root-check-closure")
        .map((step) => step.command);
    };
    writeFileSync(script, 'import "./old";\nexport const limit = 2;\n');
    // A new call to an existing import can turn a module into a reader.
    const command = censusCommand;
    expect(closure()).toEqual([command]);
    writeFileSync(script, 'import "./new";\n');
    expect(closure()).toEqual([command]);
    writeFileSync(script, 'import "./old";\nexport const limit = 1;\n');
    writeFileSync(
      path.join(tempRepo, "scripts/new.ts"),
      'export * from "./guard";\n',
    );
    expect(closure()).toEqual([command]);
    rmSync(path.join(tempRepo, "scripts/new.ts"));
    rmSync(script);
    expect(closure()).toEqual([command]);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});

test("collectFastPreflightDiff keeps a deleted path recreated on disk in the checked lists", () => {
  const tempRepo = mkdtempSync(path.join(tmpdir(), "stella-verify-fast-"));
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: tempRepo,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    mkdirSync(path.join(tempRepo, "packages/a/src"), { recursive: true });
    const recreated = "packages/a/src/recreated.test.ts";
    const gone = "packages/a/src/gone.test.ts";
    writeFileSync(path.join(tempRepo, recreated), "export {};\n");
    writeFileSync(path.join(tempRepo, gone), "export {};\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);
    const baseSha = git(["rev-parse", "HEAD"]);

    git(["rm", "-q", recreated, gone]);
    mkdirSync(path.join(tempRepo, "packages/a/src"), { recursive: true });
    writeFileSync(path.join(tempRepo, recreated), "export {};\n");
    const diff = collectFastPreflightDiff(tempRepo, baseSha);
    expect(diff.changedFiles).toEqual([gone, recreated]);
    expect([...(diff.context.missingFiles ?? [])]).toEqual([gone]);
    const steps = planFastPreflightSteps(
      diff.changedFiles,
      diff.base,
      diff.context,
    );
    for (const id of ["bun-lint-type-aware", "property-ids"]) {
      const command = steps.find((step) => step.id === id)?.command ?? [];
      expect(command).toContain(recreated);
      expect(command).not.toContain(gone);
    }
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }
});
