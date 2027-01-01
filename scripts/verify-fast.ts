import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { ownsCodeCheckPath } from "../packages/scripts/src/code-quality-partition";
import { CI_GENERATED_OUTPUTS } from "../packages/scripts/src/generated-files";
import { untrackedPaths } from "../packages/scripts/src/git-tracked-paths";
import designLintBacklog from "./design-lint-baseline.json" with { type: "json" };
import { GRANT_ORDER_INPUT } from "./grant-order-sources";
import { DESIGN_SYSTEM_CONSUMER_FILES } from "./product-frontend-files";
import { RATCHET_SOURCE_RE } from "./ratchet-sources";
import {
  ciShfmtVersion,
  isShellSource,
  SHFMT_FLAGS,
  SOURCE_TOOLS_FILE,
} from "./shell-format";
import { VerifyError } from "./verify-error";

export type FastPreflightStep = {
  id: string;
  name: string;
  command: readonly string[];
  env?: Record<string, string>;
  /** What CI's run of this check sees and this shorter one does not. */
  unseen?: string;
  /** Earlier planned steps that must end first: they read files this one rewrites. */
  after?: readonly string[];
};

export type FastPreflightContext = {
  // Changed paths absent from the working tree. A path git reports deleted
  // but that was recreated on disk is live and still checked.
  missingFiles?: ReadonlySet<string>;
  deletedOrRenamedFiles?: ReadonlySet<string>;
  apiTestTopologyChanged?: boolean;
};

export type FastPreflightDiff = {
  base: string;
  changedFiles: string[];
  context: FastPreflightContext;
};

export type FastPreflightStepResult = {
  step: FastPreflightStep;
  exitCode: number;
  elapsedMs: number;
  stdout: string;
  stderr: string;
};

export type FastPreflightRunner = (
  step: FastPreflightStep,
) => Promise<FastPreflightStepResult>;

const TS_FILE_RE = /\.tsx?$/u;
const TEST_FILE_RE = /\.test\.tsx?$/u;
const API_TEST_FILE_RE = /^apps\/api\/src\/.*\.test\.ts$/u;
const CASE_LAW_PACKAGE_RE = /^packages\/case-law-[^/]+\//u;
const PACKAGE_MANIFEST_RE = /^packages\/[^/]+\/package\.json$/u;
const OXLINT_FIXTURES_DIR = ".oxlint-plugins/__fixtures__/";
const TOP_LEVEL_API_LIB_RE = /^apps\/api\/src\/lib\/[^/]+$/u;
const SHARED_TYPE_DIRECTORIES_RE =
  /^(?:apps\/api\/src\/db\/schema|packages\/api-contract\/src)\/.+\.ts$/u;

const normalizePath = (filePath: string): string =>
  filePath.replaceAll("\\", "/").replace(/^\.\//u, "");

const isSrcPath = (filePath: string): boolean =>
  filePath.startsWith("src/") || filePath.includes("/src/");

const RESULT_CONSUMPTION_LEGS = ["api", "rest"] as const;
const RESULT_CONSUMPTION_STEP_IDS = RESULT_CONSUMPTION_LEGS.map(
  (leg) => `result-consumption-${leg}`,
);

/**
 * The released MCP surface: curated tools, the capabilities projected from
 * handler configs (and their committed CLI shards), and the contract schemas
 * both use. The check compares it with the last stable release.
 */
const MCP_SURFACE_PREFIXES = [
  "apps/api/src/mcp/",
  "apps/api/src/handlers/",
  "packages/api-contract/src/",
  "packages/cli/capabilities/",
] as const;

const mcpSurfaceSteps = (normalized: readonly string[]): FastPreflightStep[] =>
  normalized.some((file) =>
    MCP_SURFACE_PREFIXES.some((prefix) => file.startsWith(prefix)),
  )
    ? [
        {
          id: "mcp-surface-compat",
          name: "MCP surface compatibility with the last release",
          command: ["bun", "run", "check:mcp-surface-compat"],
          // Run after the planned readers even though generated modules now change by rename.
          after: [...RESULT_CONSUMPTION_STEP_IDS, "projection-totality"],
        },
      ]
    : [];

// Changed-file lint cannot report an incomplete map in an untouched consumer.
const sharedTypeSteps = (changed: readonly string[]): FastPreflightStep[] =>
  changed.some(
    (file) =>
      file === "apps/api/src/lib/audit/audit-types.ts" ||
      SHARED_TYPE_DIRECTORIES_RE.test(file),
  )
    ? [
        {
          id: "shared-types-cli-runtime",
          name: "Prepare CLI modules imported by the API project",
          command: ["bun", "--cwd=packages/cli", "run", "codegen:runtime"],
          after: [
            ...RESULT_CONSUMPTION_STEP_IDS,
            "projection-totality",
            "mcp-surface-compat",
          ],
        },
        {
          id: "shared-types-api",
          name: "API project typecheck for shared type changes",
          command: [
            "bun",
            "check",
            "-i",
            "--no-pretty",
            "--all",
            "--project=apps/api/tsconfig.json",
          ],
          after: ["bun-lint-type-aware", "shared-types-cli-runtime"],
        },
        {
          id: "shared-types-web",
          name: "Web project typecheck for shared type changes",
          command: [
            "bun",
            "check",
            "-i",
            "--no-pretty",
            "--all",
            "--project=apps/web/tsconfig.json",
          ],
          after: ["shared-types-api"],
        },
      ]
    : [];

/**
 * Each package's `i18n:check` and its catalogs. CI also runs it for a source
 * change, which can only leave a key unused; that takes a scan of every source.
 */
const I18N_CHECKS = [
  { directory: "apps/web", catalogs: "apps/web/src/i18n/" },
  { directory: "apps/landing", catalogs: "apps/landing/src/i18n/" },
  { directory: "apps/desktop", catalogs: "apps/desktop/src/i18n/" },
  { directory: "apps/mobile", catalogs: "apps/mobile/src/i18n/" },
  { directory: "apps/outlook", catalogs: "apps/outlook/src/i18n/" },
  {
    directory: "packages/transactional",
    catalogs: "packages/transactional/i18n/",
  },
] as const;

/** Read by the check of every package. */
const isSharedI18nInput = (file: string): boolean =>
  file === "apps/web/src/i18n/glossary.json" ||
  /^packages\/scripts\/src\/(?:i18n-|glossary-)[^/]*\.ts$/u.test(file);

const i18nSteps = (changed: readonly string[]): FastPreflightStep[] =>
  I18N_CHECKS.filter(({ catalogs }) =>
    changed.some(
      (file) => isSharedI18nInput(file) || file.startsWith(catalogs),
    ),
  ).map(({ directory }) => ({
    id: `i18n-${path.posix.basename(directory)}`,
    name: `i18n sync (${directory})`,
    command: ["bun", "run", "--cwd", directory, "i18n:check"],
  }));

/**
 * CI scans the changed files with every module that imports them, one leg per
 * runner. This scans the changed files alone, in the legs that own one. The
 * web leg loads too large a program for a short preflight; CI alone scans it.
 */
const resultConsumptionSteps = (
  sourceFiles: readonly string[],
  base: string,
): FastPreflightStep[] =>
  RESULT_CONSUMPTION_LEGS.filter((leg) =>
    sourceFiles.some((file) => ownsCodeCheckPath(file, leg)),
  ).map((leg) => ({
    id: `result-consumption-${leg}`,
    name: `Result consumption (${leg}, changed files)`,
    command: [
      "bun",
      "packages/scripts/src/result-consumption.ts",
      "--without-importers",
      "--base",
      base,
      "--leg",
      leg,
    ],
    unseen: "unchanged callers of a function that now returns a Result",
  }));

const DESIGN_LINT_BACKLOG_FILES: ReadonlySet<string> = new Set(
  Object.values(designLintBacklog).flatMap((counts) => Object.keys(counts)),
);

/** The lint rules and settings behind the backlog's counts. */
const isDesignLintDefinition = (file: string): boolean =>
  file === "scripts/design-lint-baseline.json" ||
  file === "scripts/design-lint-baseline.ts" ||
  file === "scripts/design-lint-policy.ts" ||
  file.startsWith("lint/design/");

const TRANSFER_READ_SOURCE_RE = /^(?:apps|packages)\/.+\/src\/.+\.tsx?$/u;

const isTransferReadDefinition = (file: string): boolean =>
  file === "scripts/transfer-read-guard.ts" ||
  file === "scripts/transfer-read-guard-baseline.json";

const isTransferReadSource = (file: string): boolean =>
  TRANSFER_READ_SOURCE_RE.test(file) &&
  !TEST_FILE_RE.test(file) &&
  !file.includes("/tests/");

const UI_USAGE_GLOBS = DESIGN_SYSTEM_CONSUMER_FILES.map(
  (pattern) => new Bun.Glob(pattern),
);

const isUiUsageInput = (file: string): boolean =>
  file === ".oxlint-plugins/ui-usage-ledger.json" ||
  file === "scripts/ui-drift-ledgers.ts" ||
  (!TEST_FILE_RE.test(file) &&
    UI_USAGE_GLOBS.some((pattern) => pattern.match(file)));

/** Repository checks that take seconds and depend on the changed files. */
const ledgerSteps = (changed: readonly string[]): FastPreflightStep[] => {
  const steps = i18nSteps(changed);
  if (
    changed.some(
      (file) =>
        file.startsWith("packages/ui/src/") &&
        !/\.(?:spec|test)\.tsx?$|\/(?:tests|__tests__|fixtures)\//u.test(file),
    )
  ) {
    steps.push({
      id: "ui-api-report",
      name: "UI package API report",
      command: [
        "bun",
        "--preload",
        "./scripts/offline-network-preload.ts",
        "scripts/package-api-report.ts",
        "--check",
        "--ui",
      ],
      unseen: "compatibility with the base and release intent",
    });
  }
  if (
    changed.some(
      (file) =>
        DESIGN_LINT_BACKLOG_FILES.has(file) || isDesignLintDefinition(file),
    )
  ) {
    steps.push({
      id: "design-lint-baseline",
      name: "design lint baseline check",
      command: ["bun", "scripts/design-lint-baseline.ts", "--check"],
    });
  }
  const transferSources = changed.filter(isTransferReadSource);
  const transferDefinition = changed.some(isTransferReadDefinition);
  if (transferDefinition || transferSources.length > 0) {
    steps.push({
      id: "transfer-read-guard",
      name: "Transfer timeout and fixed read guard",
      command: [
        "bun",
        "scripts/transfer-read-guard.ts",
        ...(transferDefinition ? [] : ["--files", ...transferSources]),
      ],
    });
  }
  if (changed.some(isUiUsageInput)) {
    steps.push({
      id: "ui-usage-ledger",
      name: "UI usage ledger",
      command: [
        "bun",
        "test",
        // Bun takes a hidden directory as a path only with the leading `./`.
        "./.oxlint-plugins/__tests__/ui-usage-ledger.test.ts",
      ],
    });
  }
  return steps;
};

const isWorkflowEvidenceInput = (file: string): boolean =>
  file === "docs/capability-coverage.md" ||
  file.startsWith("apps/web/e2e/core/") ||
  file.startsWith("apps/web/src/routes/") ||
  file === "apps/api/src/bullmq-queue-hosts.ts" ||
  file === "packages/scripts/src/chat-matrix-scenarios.ts" ||
  file.endsWith("-mutation-matrix.json") ||
  file.startsWith("apps/api/src/handlers/") ||
  file.startsWith("apps/api/src/lib/") ||
  file.startsWith("apps/api/src/tests/workflows/") ||
  file === ".github/workflows/core-journeys.yml" ||
  file === "apps/api/src/tests/helpers/write-workflow.ts" ||
  file.startsWith("scripts/workflow-evidence") ||
  file.startsWith("scripts/journey-") ||
  file === "scripts/capability-document.ts" ||
  file === "scripts/guard-rollouts/workflow-evidence.json";

const isManifestOrLock = (file: string): boolean =>
  file === "bun.lock" ||
  file === "package.json" ||
  file.endsWith("/package.json");

const isAgentInstruction = (file: string): boolean =>
  file.startsWith(".agents/") ||
  file.startsWith(".ai/") ||
  file.startsWith(".claude/");

// The install-free planner needs only paths. Both targets and scenarios use
// a "file" field relative to apps/api, including scenarios under ../web.
const touchesMutationMatrix = (files: readonly string[]): boolean => {
  if (
    files.some(
      (file) =>
        file.endsWith("-mutation-matrix.json") ||
        file.startsWith("apps/api/scripts/chat-mutation-matrix.") ||
        file === "packages/scripts/src/chat-matrix-scenarios.ts" ||
        file === "apps/api/src/tests/helpers/chat-oracles.ts",
    )
  ) {
    return true;
  }
  const targets = new Set<string>();
  const matrices = new Bun.Glob("apps/api/scripts/*-mutation-matrix.json");
  const root = path.resolve(import.meta.dir, "..");
  for (const matrix of matrices.scanSync({ cwd: root })) {
    JSON.parse(
      readFileSync(path.join(root, matrix), "utf-8"),
      (key, value: unknown) => {
        if (key === "file" && typeof value === "string") {
          targets.add(path.posix.join("apps/api", value));
        }
        return value;
      },
    );
  }
  return files.some((file) => targets.has(file));
};

const CODE_FILE = String.raw`\.(?:[cm]?[jt]s|[jt]sx)$`;
const WORKFLOW_FILE = String.raw`^\.github/(?:workflows|actions|ci-checks)/`;
const MANIFEST_FILE = String.raw`(?:^|/)package\.json$|^bun\.lock$`;

// A new use of an existing import can turn a script into a file reader.
// The root census tests this selector against the declared readers and rules.
export const CI_CENSUS_INPUT = new RegExp(
  [
    WORKFLOW_FILE,
    String.raw`^\.github/(?:global-rule-inputs|ci-event-policy)\.json$`,
    String.raw`^(?:scripts|apps/(?:api|web)/scripts|apps/web/e2e/helpers)/`,
    String.raw`^packages/(?:scripts|property-testing)/src/`,
    String.raw`^(?:lint|\.oxlint-plugins)/|^oxlint\.config\.ts$`,
  ].join("|"),
  "u",
);

type RepositoryCheck = {
  id: string;
  name: string;
  /** The files the check reads: one of them, not its own test, breaks it. */
  reads: RegExp;
  command: readonly string[];
  /** What CI's run of this check sees and this one does not. */
  unseen?: string;
};

/** Repository checks CI runs on every change; here only when an input changed. */
const REPOSITORY_CHECKS: readonly RepositoryCheck[] = [
  {
    id: "failure-tags",
    name: "Failure tags",
    reads:
      /^(?:apps\/api|packages\/[^/]+)\/src\/.+\.tsx?$|^scripts\/(?:generate-)?failure-tags\.ts$/u,
    command: ["bun", "scripts/generate-failure-tags.ts"],
  },
  {
    id: "child-output-buffer",
    name: "Child process output limits",
    reads: new RegExp(CODE_FILE, "u"),
    command: [
      "bun",
      "test",
      // CI's own limit: this test parses many files and a busy machine is slow.
      "--timeout",
      "35000",
      "scripts/child-output-buffer.test.ts",
    ],
  },
  {
    id: "root-check-closure",
    name: "CI check inputs and quarantine evidence",
    reads: CI_CENSUS_INPUT,
    command: [
      "bun",
      "test",
      "scripts/ci-root-checks.test.ts",
      "scripts/flaky-test-evidence.test.ts",
      "scripts/global-rule-inputs.test.ts",
    ],
  },
  {
    id: "connection-budget",
    name: "Database connection budget",
    reads: /^apps\/api\/(?:src|scripts)\/.+\.tsx?$/u,
    command: [
      "bun",
      "test",
      "--cwd",
      "apps/api",
      "--timeout",
      "35000",
      "src/db/connection-budget.test.ts",
    ],
  },
  {
    id: "grant-release-order",
    name: "Grant release order",
    reads: GRANT_ORDER_INPUT,
    command: ["bun", "scripts/check-grant-release-order.ts"],
  },
  {
    id: "api-test-timeouts",
    name: "API test timeout guard",
    reads: /^apps\/api\/.+\.test\.ts$|^scripts\/api-test-timeout-guard\.ts$/u,
    command: ["bun", "scripts/api-test-timeout-guard.ts"],
  },
  {
    id: "install-free-ci",
    name: "Steps before the install",
    reads:
      /^\.github\/(?:workflows|actions|ci-checks)\/|^(?:scripts|packages\/scripts)\/.+\.(?:ts|sh)$|^package\.json$/u,
    command: [
      "bun",
      "test",
      "--timeout",
      "35000",
      "scripts/install-free-ci.test.ts",
    ],
  },
  {
    id: "ci-gate-coverage",
    name: "Gated tests run in a workflow",
    reads: new RegExp(
      `\\.test\\.tsx?$|${WORKFLOW_FILE}|^(?:apps|packages)/[^/]+/package\\.json$|^scripts/workflow-steps\\.ts$`,
      "u",
    ),
    command: [
      "bun",
      "test",
      "--cwd",
      "packages/property-testing",
      "--timeout",
      "35000",
      "src/ci-gate-coverage.test.ts",
    ],
  },
  {
    // A new or edited module can join a list, or reach a module it must not.
    id: "web-source-lists",
    name: "Web source lists and import rules",
    reads:
      /^apps\/web\/src\/(?!.*\.(?:test|spec)\.tsx?$).+\.tsx?$|^apps\/web\/src\/(?:components\/viewer\/viewer-coverage|components\/inspector\/new-chat-scope|dialog-form-inventory|features\/knowledge\/views\/knowledge-views-boundary|toolbar-icon-rows)\.test\.ts$/u,
    command: [
      "bun",
      "test",
      "--cwd",
      "apps/web",
      "--timeout",
      "35000",
      "src/components/viewer/viewer-coverage.test.ts",
      "src/components/inspector/new-chat-scope.test.ts",
      "src/dialog-form-inventory.test.ts",
      "src/features/knowledge/views/knowledge-views-boundary.test.ts",
      "src/toolbar-icon-rows.test.ts",
    ],
  },
  {
    id: "result-boundary",
    name: "Result boundary enrolment",
    reads: /^(?:apps|packages)\/.+\.tsx?$|result-boundary/u,
    command: ["bun", "run", "check:result-boundary-enrolment"],
  },
  {
    id: "patched-dependencies",
    name: "Patched dependencies apply",
    reads: new RegExp(
      `${MANIFEST_FILE}|^patches/|^scripts/check-patched-dependencies\\.`,
      "u",
    ),
    command: ["bun", "scripts/check-patched-dependencies.ts"],
  },
  {
    id: "resolution-ranges",
    name: "Resolution range guard",
    reads: new RegExp(
      `${MANIFEST_FILE}|^scripts/check-resolution-ranges\\.`,
      "u",
    ),
    command: ["bun", "scripts/check-resolution-ranges.ts"],
  },
  {
    id: "mailauth-nodemailer",
    name: "Mail parser copy",
    reads: /^bun\.lock$/u,
    command: ["bun", "test", "scripts/mailauth-nodemailer-resolution.test.ts"],
  },
  {
    id: "workflow-cache-policy",
    name: "Workflow policies",
    reads: new RegExp(
      `${WORKFLOW_FILE}|^scripts/(?:workflow-(?:cache-policy|run-trust|concurrency)|ci-install-store|ci-store-save|diff-scoped-steps|committed-side-effects-workflows|ci/guard-committed-side-effects)`,
      "u",
    ),
    command: [
      "bun",
      "test",
      "scripts/workflow-cache-policy.test.ts",
      "scripts/workflow-run-trust.test.ts",
      "scripts/workflow-concurrency.test.ts",
      "scripts/diff-scoped-steps.test.ts",
      "scripts/committed-side-effects-workflows.test.ts",
    ],
  },
  {
    id: "flaky-test-quarantine",
    name: "Flaky test quarantine",
    reads: new RegExp(`${WORKFLOW_FILE}|^scripts/flaky-test-quarantine`, "u"),
    command: ["bun", "test", "scripts/flaky-test-quarantine.test.ts"],
  },
  {
    id: "bridge-version",
    name: "Bridge version guard",
    // Wider than the bridge: the script's own list decides, and parts of it
    // follow the modules bridge.rs calls.
    reads:
      /^apps\/desktop\/(?:src-tauri\/src|src\/shared)\/|^packages\/api-contract\/src\/desktop-|^scripts\/(?:check-bridge-version|bridge-surface-files)\./u,
    command: ["bash", "scripts/check-bridge-version.sh"],
    unseen: "a bridge change that is not committed yet",
  },
  {
    id: "migration-identity",
    name: "Migration identity against main",
    reads:
      /^apps\/api\/drizzle\/|^apps\/api\/src\/lib\/db\/migration-(?:alias-inventory\.json|ledger\.ts)$|^scripts\/check-migration-order\./u,
    // Main's tip, not the merge base: a new migration must follow its newest.
    command: ["bun", "scripts/check-migration-order.ts", "origin/main"],
  },
];

const PACKAGE_CODE_RE = new RegExp(`^packages/.+${CODE_FILE}`, "u");

/** The changed files alone: reading every launch takes longer than the rest. */
const packageLaunchSteps = (
  changed: readonly string[],
): FastPreflightStep[] => {
  const files = changed.filter((file) => PACKAGE_CODE_RE.test(file));
  return files.length === 0
    ? []
    : [
        {
          id: "package-launches",
          name: `Reviewed process launches (${files.length} ${files.length === 1 ? "file" : "files"})`,
          command: ["bun", "scripts/check-package-launches.ts", ...files],
          unseen: "process launches in apps/api",
        },
      ];
};

const ENV_READER_RE =
  /\.(?:[cm]?[jt]sx?|rs|ya?ml|sh)$|(?:^|\/)Dockerfile[^/]*$/u;

/** The changed files alone: the whole audit also needs every reader. */
const envUsageSteps = (changed: readonly string[]): FastPreflightStep[] => {
  const files = changed.filter((file) => ENV_READER_RE.test(file));
  return files.length === 0
    ? []
    : [
        {
          id: "env-usages",
          name: "Cataloged environment reads",
          command: [
            "bun",
            "--no-env-file",
            "scripts/env-tool.ts",
            "usages",
            ...files,
          ],
          unseen: "environment keys that nothing reads",
        },
      ];
};

const repositoryCheckSteps = (
  changed: readonly string[],
): FastPreflightStep[] =>
  REPOSITORY_CHECKS.filter(({ reads }) =>
    changed.some((file) => reads.test(file)),
  ).map(({ reads: _reads, ...step }) => step);

const pathGuardSteps = (normalized: readonly string[]): FastPreflightStep[] => {
  const steps: FastPreflightStep[] = [];
  if (
    normalized.some(isAgentInstruction) ||
    normalized.some(
      (file) =>
        /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/u.test(file) ||
        file.startsWith("scripts/check-instruction-enforcement.") ||
        file === "scripts/instruction-enforcement-ledger.json",
    )
  ) {
    steps.push({
      id: "instruction-enforcement",
      name: "Instruction enforcement",
      command: [
        "bun",
        "--preload",
        "./scripts/offline-network-preload.ts",
        "scripts/check-instruction-enforcement.ts",
        "--check",
      ],
    });
  }

  if (touchesMutationMatrix(normalized)) {
    steps.push({
      id: "chat-mutation-targets",
      name: "Chat mutation targets",
      command: ["bun", "apps/api/scripts/chat-mutation-matrix.ts", "--check"],
    });
  }

  if (
    normalized.some(
      (file) =>
        file.startsWith(".github/workflows/") ||
        file.startsWith(".github/actions/") ||
        file === ".github/ci-event-policy.json" ||
        file.startsWith("scripts/check-ci-event-policy."),
    )
  ) {
    steps.push({
      id: "ci-event-policy",
      name: "Verify CI job event policies",
      command: ["bun", "scripts/check-ci-event-policy.ts"],
    });
  }

  if (
    normalized.some(isManifestOrLock) ||
    normalized.some(
      (file) =>
        file.endsWith(".css") ||
        /^packages\/.+\.[jt]sx?$/u.test(file) ||
        file.startsWith("scripts/check-tailwind-sources."),
    )
  ) {
    steps.push({
      id: "tailwind-sources",
      name: "Tailwind sources",
      command: ["bun", "run", "check:tailwind-sources"],
    });
  }

  // Removing a transitive import can leave a stale exemption far from a route.
  if (
    normalized.some(
      (file) =>
        file.startsWith("apps/api/src/") ||
        file === "scripts/projection-totality.allowlist.json" ||
        file.startsWith("scripts/check-projection-totality."),
    )
  ) {
    steps.push({
      id: "projection-totality",
      name: "Projection totality",
      command: ["bun", "run", "check:projection-totality"],
    });
  }

  return steps;
};

export const planFastPreflightSteps = (
  changedFiles: readonly string[],
  base: string,
  context?: FastPreflightContext,
): FastPreflightStep[] => {
  const normalized = [
    ...new Set(changedFiles.map(normalizePath).filter(Boolean)),
  ].toSorted();
  if (normalized.length === 0) {
    return [];
  }

  const missingFiles = context?.missingFiles;
  const deletedOrRenamedFiles = context?.deletedOrRenamedFiles;

  const steps: FastPreflightStep[] = [];

  // Rule fixtures import API modules the plugin tsconfig cannot resolve; CI
  // lints them without type checking (`scripts/lint-oxlint-fixtures.sh`).
  const tsFiles = normalized.filter(
    (file) =>
      TS_FILE_RE.test(file) &&
      !file.startsWith(OXLINT_FIXTURES_DIR) &&
      !(missingFiles?.has(file) ?? false),
  );
  // The scan reports product code only; a changed test cannot add a finding.
  const productFiles = tsFiles.filter((file) => !TEST_FILE_RE.test(file));
  if (tsFiles.length > 0) {
    steps.push({
      id: "bun-lint-type-aware",
      name: `bun lint --type-aware --type-check (${tsFiles.length} ${tsFiles.length === 1 ? "file" : "files"})`,
      command: [
        "bun",
        "scripts/lint.ts",
        "--files",
        "--no-error-on-unmatched-pattern",
        ...tsFiles,
      ],
      // Named here because the web leg has no Result step to name it.
      ...(productFiles.some((file) => ownsCodeCheckPath(file, "web"))
        ? { unseen: "Result consumption in the web leg" }
        : {}),
    });
  }

  for (const item of resultConsumptionSteps(productFiles, base)) {
    steps.push(item);
  }

  // Install-free CI runs this planner, so the script owns the precise filter.
  const propertyIdFiles = normalized.filter(
    (file) => TEST_FILE_RE.test(file) && !(missingFiles?.has(file) ?? false),
  );
  if (propertyIdFiles.length > 0) {
    steps.push({
      id: "property-ids",
      name: `property ids match test titles (${propertyIdFiles.length} test ${propertyIdFiles.length === 1 ? "file" : "files"})`,
      command: ["bun", "scripts/check-property-ids.ts", ...propertyIdFiles],
    });
  }

  const hasManifestOrLockChange = normalized.some(isManifestOrLock);
  if (hasManifestOrLockChange) {
    steps.push(
      {
        id: "dedupe-check",
        name: "bun dedupe --check",
        command: ["bun", "--no-env-file", "dedupe", "--check"],
      },
      {
        id: "lint-ws",
        name: "bun run lint:ws",
        command: ["bun", "run", "lint:ws"],
      },
    );
  }

  const hasPeakRssChange = normalized.some(
    (file) =>
      file === "test-peak-rss.json" || file.endsWith("/test-peak-rss.json"),
  );
  const hasApiTestChange =
    context?.apiTestTopologyChanged ??
    normalized.some((file) => API_TEST_FILE_RE.test(file));
  if (hasPeakRssChange || hasApiTestChange) {
    steps.push({
      id: "api-memory-batches",
      name: "api test memory batches",
      command: ["bun", "test", "apps/api/scripts/test-memory-batches.test.ts"],
    });
  }

  const hasCaseLawChange = normalized.some(
    (file) =>
      file.startsWith("apps/api/src/handlers/case-law/") ||
      file.startsWith("apps/api/src/lib/case-law/") ||
      CASE_LAW_PACKAGE_RE.test(file),
  );
  if (hasCaseLawChange) {
    steps.push({
      id: "parser-versions",
      name: "check parser versions",
      command: ["bun", "scripts/check-parser-versions.ts"],
      env: { BASE_SHA: base, HEAD_SHA: "HEAD" },
    });
  }

  const hasGeneratedGuardChange = normalized.some(
    (file) =>
      file === "scripts/generated-files.ts" ||
      file.startsWith("apps/api/src/lib/") ||
      file.startsWith("packages/"),
  );
  if (hasGeneratedGuardChange) {
    steps.push({
      id: "generated-files-guard",
      name: "generated files guard (--guard-a)",
      command: ["bun", "scripts/generated-files-guard.ts", "--guard-a"],
    });
  }

  const hasCiChecksChange = normalized.some(
    (file) =>
      file.startsWith(".github/ci-checks/") ||
      file === ".github/global-rule-inputs.json",
  );
  if (hasCiChecksChange) {
    steps.push({
      id: "ci-checks-guards",
      name: "ci-checks partition & pool tests",
      command: [
        "bun",
        "test",
        "scripts/global-rule-inputs.test.ts",
        "scripts/ci-checks-partition.test.ts",
        "scripts/ci-check-pool-registry.test.ts",
      ],
    });
  }

  for (const item of ledgerSteps(normalized)) {
    steps.push(item);
  }

  const hasAgentInstructionChange = normalized.some(isAgentInstruction);
  const hasMovedOrDeletedSrcFile =
    deletedOrRenamedFiles !== undefined &&
    [...deletedOrRenamedFiles].some((file) => isSrcPath(normalizePath(file)));
  if (hasAgentInstructionChange || hasMovedOrDeletedSrcFile) {
    steps.push({
      id: "instruction-references",
      name: "instruction references check",
      command: ["bun", "scripts/check-instruction-references.ts", "--check"],
    });
  }

  for (const item of [
    ...pathGuardSteps(normalized),
    ...packageLaunchSteps(normalized),
    ...envUsageSteps(normalized),
    ...repositoryCheckSteps(normalized),
  ]) {
    steps.push(item);
  }

  const hasOwnershipChange = normalized.some(
    (file) =>
      file.startsWith("scripts/ownership/") ||
      file.startsWith("docs/module-ownership/"),
  );
  if (hasOwnershipChange) {
    steps.push({
      id: "module-ownership",
      name: "module ownership check",
      command: ["bun", "scripts/ownership.ts", "--check"],
    });
  }

  if (normalized.some(isWorkflowEvidenceInput)) {
    steps.push({
      id: "workflow-evidence",
      name: "Workflow evidence",
      command: ["bun", "scripts/workflow-evidence.ts", "--base", base],
      env: { RATCHET_BASE_REF: base },
    });
  }

  for (const item of [
    ...mcpSurfaceSteps(normalized),
    ...sharedTypeSteps(normalized),
  ]) {
    steps.push(item);
  }

  const hasRatchetChange = normalized.some(
    (file) =>
      PACKAGE_MANIFEST_RE.test(file) ||
      file === "packages/scripts/src/git-objects.ts" ||
      file === "packages/scripts/src/tree-base-revision.ts" ||
      file.startsWith("scripts/ratchet") ||
      TOP_LEVEL_API_LIB_RE.test(file),
  );
  if (hasRatchetChange) {
    steps.push({
      id: "ratchet-check",
      name: "ratchet check",
      command: ["bun", "scripts/ratchet.ts", "--check"],
      env: { RATCHET_BASE_REF: base },
    });
  } else if (normalized.some((file) => RATCHET_SOURCE_RE.test(file))) {
    steps.push({
      id: "ratchet-changed-files",
      name: "ratchet check (changed files)",
      command: ["bun", "scripts/ratchet.ts", "--check", "--changed"],
      env: { RATCHET_BASE_REF: base },
      unseen: "metrics that read the whole tree",
    });
  }

  return steps;
};

export const readCiShfmtVersion = (repo: string) =>
  ciShfmtVersion(readFileSync(path.join(repo, SOURCE_TOOLS_FILE), "utf-8"));

export type ShellFormatPlan = {
  steps: FastPreflightStep[];
  gaps: string[];
};

/**
 * The format of the changed shell files. Another shfmt release may format
 * differently, so only the one CI installs gives a verdict; without it the
 * run names the gap and installs nothing.
 */
export const planShellFormat = ({
  changedFiles,
  missingFiles,
  readCiVersion,
  readLocalVersion,
}: {
  changedFiles: readonly string[];
  missingFiles?: ReadonlySet<string> | undefined;
  readCiVersion: () => string;
  readLocalVersion: () => string | null;
}): ShellFormatPlan => {
  const files = changedFiles
    .map(normalizePath)
    .filter((file) => isShellSource(file) && missingFiles?.has(file) !== true);
  if (files.length === 0) {
    return { steps: [], gaps: [] };
  }
  const wanted = readCiVersion();
  const found = readLocalVersion();
  if (found !== wanted) {
    return {
      steps: [],
      gaps: [
        `lint and format of ${files.length} shell file(s): this needs shfmt ${wanted}, ${found === null ? "none is installed" : `found ${found}`}`,
      ],
    };
  }
  return {
    steps: [
      {
        id: "shell-format",
        name: "shell format (shfmt)",
        command: [
          "shfmt",
          ...SHFMT_FLAGS,
          "-d",
          ...files.map((file) => `./${file}`),
        ],
        unseen: "ShellCheck of the shell files",
      },
    ],
    gaps: [],
  };
};

const runGit = (repo: string, args: readonly string[]): string => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.toString().trim();
    throw new VerifyError(
      `git ${args.join(" ")} failed${detail === "" ? "" : `: ${detail}`}`,
    );
  }
  return result.stdout.toString();
};

export const parseNameStatusZ = (
  output: string,
): {
  changedFiles: string[];
  deletedOrRenamedFiles: Set<string>;
  apiTestTopologyChanged: boolean;
} => {
  const tokens = output.split("\0");
  const changedFiles: string[] = [];
  const deletedOrRenamedFiles = new Set<string>();
  let apiTestTopologyChanged = false;

  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index];
    index += 1;
    if (status === undefined || status === "") {
      continue;
    }
    const kind = status[0];
    if (kind === "R" || kind === "C") {
      const oldPath = tokens[index];
      const newPath = tokens[index + 1];
      index += 2;
      if (oldPath !== undefined && oldPath !== "") {
        const normalizedOld = normalizePath(oldPath);
        changedFiles.push(normalizedOld);
        if (kind === "R") {
          deletedOrRenamedFiles.add(normalizedOld);
          if (API_TEST_FILE_RE.test(normalizedOld)) {
            apiTestTopologyChanged = true;
          }
        }
      }
      if (newPath !== undefined && newPath !== "") {
        const normalizedNew = normalizePath(newPath);
        changedFiles.push(normalizedNew);
        if (kind === "R") {
          deletedOrRenamedFiles.add(normalizedNew);
          if (API_TEST_FILE_RE.test(normalizedNew)) {
            apiTestTopologyChanged = true;
          }
        }
      }
      continue;
    }
    const filePath = tokens[index];
    index += 1;
    if (filePath === undefined || filePath === "") {
      continue;
    }
    const normalizedPath = normalizePath(filePath);
    changedFiles.push(normalizedPath);
    if (kind === "D") {
      deletedOrRenamedFiles.add(normalizedPath);
      if (API_TEST_FILE_RE.test(normalizedPath)) {
        apiTestTopologyChanged = true;
      }
    } else if (kind === "A" && API_TEST_FILE_RE.test(normalizedPath)) {
      apiTestTopologyChanged = true;
    }
  }

  return {
    changedFiles,
    deletedOrRenamedFiles,
    apiTestTopologyChanged,
  };
};

export const collectFastPreflightDiff = (
  repo: string,
  baseRef: string,
): FastPreflightDiff => {
  let base = baseRef;
  const mergeBaseResult = Bun.spawnSync(
    ["git", "merge-base", baseRef, "HEAD"],
    {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (mergeBaseResult.exitCode === 0) {
    const resolved = mergeBaseResult.stdout.toString().trim();
    if (resolved !== "") {
      base = resolved;
    }
  }

  const nameStatus = parseNameStatusZ(
    runGit(repo, ["diff", "--name-status", "-z", base]),
  );
  const untracked = untrackedPaths(repo).map(normalizePath).filter(Boolean);

  const untrackedHasApiTest = untracked.some((file) =>
    API_TEST_FILE_RE.test(file),
  );
  const changedFiles = [
    ...new Set([...nameStatus.changedFiles, ...untracked]),
  ].toSorted();

  return {
    base,
    changedFiles,
    context: {
      missingFiles: new Set(
        changedFiles.filter((file) => !existsSync(path.join(repo, file))),
      ),
      deletedOrRenamedFiles: nameStatus.deletedOrRenamedFiles,
      apiTestTopologyChanged:
        nameStatus.apiTestTopologyChanged || untrackedHasApiTest,
    },
  };
};

const formatSeconds = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;

/** The families whose check is not the command of a planned step. */
export type CheckedFamilySummary = {
  id: string;
  check: readonly string[] | null;
  checkedWith?: readonly string[];
  write: readonly string[];
};

export const uncheckedFamilies = (
  families: readonly CheckedFamilySummary[],
  steps: readonly FastPreflightStep[],
): string[] => {
  const planned = new Set(steps.map(({ command }) => JSON.stringify(command)));
  return families
    .filter(({ check, checkedWith, write }) => {
      const command =
        check ??
        checkedWith ??
        write.map((argument) =>
          argument === "--write" ? "--check" : argument,
        );
      return !planned.has(JSON.stringify(command));
    })
    .map(({ id }) => id);
};

const REPOSITORY_CHECKS_FILE = ".github/ci-checks/ci-checks-rest.yml";

/** Counts the repository checks of which no planned step runs every command. */
export const repositoryCheckGap = (
  source: string,
  steps: readonly FastPreflightStep[],
): string => {
  const parsed: unknown = Bun.YAML.parse(source);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("checks" in parsed) ||
    !Array.isArray(parsed.checks)
  ) {
    throw new VerifyError(`${REPOSITORY_CHECKS_FILE} lists no checks`);
  }
  const checks: unknown[] = parsed.checks;
  const planned = new Set(steps.map(({ command }) => command.join(" ")));
  const left = checks.filter(
    (check) =>
      !(
        typeof check === "object" &&
        check !== null &&
        "run" in check &&
        typeof check.run === "string" &&
        check.run
          .trim()
          .split("\n")
          .every((line) => planned.has(line.trim()))
      ),
  );
  return `${left.length} of ${checks.length} repository checks`;
};

export const readRepositoryCheckGap = (
  repo: string,
  steps: readonly FastPreflightStep[],
): string =>
  repositoryCheckGap(
    readFileSync(path.join(repo, REPOSITORY_CHECKS_FILE), "utf-8"),
    steps,
  );

/** Names the affected generated families, whose checks a fast run leaves out. */
const uncheckedLines = (unchecked: readonly string[]): string[] =>
  unchecked.length === 0
    ? []
    : [
        `verify --fast: not checked here: ${unchecked.join(", ")}: run bun run verify`,
      ];

/** One line per gap, so a short run is not taken for the full check. */
const unseenLines = (
  steps: readonly FastPreflightStep[],
  gaps: readonly string[],
): string[] =>
  [...new Set([...steps.flatMap(({ unseen }) => unseen ?? []), ...gaps])].map(
    (unseen) => `verify --fast: not seen here, only in CI: ${unseen}`,
  );

export const formatFastPreflightPlan = (
  steps: readonly FastPreflightStep[],
  unchecked: readonly string[],
  gaps: readonly string[] = [],
): string[] => {
  if (steps.length === 0 && unchecked.length === 0 && gaps.length === 0) {
    return ["verify --fast: no checks needed for current diff"];
  }
  return [
    ...steps.map((step) => `fast: ${step.name} — ${step.command.join(" ")}`),
    ...unseenLines(steps, gaps),
    ...uncheckedLines(unchecked),
  ];
};

export const createFastPreflightRunner =
  (
    repo: string,
    baseEnv: NodeJS.ProcessEnv = process.env,
  ): FastPreflightRunner =>
  async (step) => {
    const startedAt = performance.now();
    const proc = Bun.spawn([...step.command], {
      cwd: path.resolve(repo),
      env: { ...baseEnv, ...step.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      step,
      exitCode,
      elapsedMs: performance.now() - startedAt,
      stdout,
      stderr,
    };
  };

type FastPreflightIO = {
  log: (line: string) => void;
  error: (line: string) => void;
  writeStdout: (chunk: string) => void;
  writeStderr: (chunk: string) => void;
};

const DEFAULT_FAST_PREFLIGHT_IO: FastPreflightIO = {
  log: (line) => {
    console.log(line);
  },
  error: (line) => {
    console.error(line);
  },
  writeStdout: (chunk) => {
    process.stdout.write(chunk);
  },
  writeStderr: (chunk) => {
    process.stderr.write(chunk);
  },
};

type FastPreflightRun = {
  repo?: string;
  steps: readonly FastPreflightStep[];
  /** Affected generated families, listed before any failed-step summary. */
  unchecked: readonly string[];
  /** Checks this machine cannot run; named with the gaps of the short ones. */
  gaps?: readonly string[];
  run: FastPreflightRunner;
  concurrency: number;
  io?: FastPreflightIO;
};

export const runFastPreflightSteps = async ({
  repo = path.resolve(import.meta.dir, ".."),
  steps,
  unchecked,
  gaps = [],
  run,
  concurrency,
  io = DEFAULT_FAST_PREFLIGHT_IO,
}: FastPreflightRun): Promise<number> => {
  if (
    steps.some((step) => step.id === "projection-totality") &&
    CI_GENERATED_OUTPUTS.capabilityRuntime.some(
      (file) => !existsSync(path.join(repo, file)),
    )
  ) {
    io.log(
      "verify --fast: generated files are missing, so projection totality sees fewer imports here; run bun run generate",
    );
  }
  const logUnchecked = () => {
    for (const line of [
      ...unseenLines(steps, gaps),
      ...uncheckedLines(unchecked),
    ]) {
      io.log(line);
    }
  };
  if (steps.length === 0) {
    if (unchecked.length === 0 && gaps.length === 0) {
      io.log("verify --fast: no checks needed for current diff (0.00s)");
    }
    logUnchecked();
    return 0;
  }

  const startedAt = performance.now();
  const limit = Math.max(1, concurrency);
  const results = Array.from<FastPreflightStepResult | undefined>({
    length: steps.length,
  });
  const ended = new Map(
    steps.map((step) => [step.id, Promise.withResolvers<undefined>()]),
  );
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      const step = steps[index];
      if (step === undefined) {
        return;
      }
      // Steps start in order, so an earlier step is already running or done.
      const earlier = new Set(steps.slice(0, index).map(({ id }) => id));
      for (const id of step.after ?? []) {
        if (earlier.has(id)) {
          await ended.get(id)?.promise;
        }
      }
      const result = await run(step);
      results[index] = result;
      ended.get(step.id)?.resolve(undefined);
      const badge = result.exitCode === 0 ? "ok" : `FAIL(${result.exitCode})`;
      io.log(
        `verify --fast: [${badge} ${formatSeconds(result.elapsedMs)}] ${step.name}`,
      );
      if (result.exitCode !== 0) {
        if (result.stdout.length > 0) {
          io.writeStdout(result.stdout);
        }
        if (result.stderr.length > 0) {
          io.writeStderr(result.stderr);
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limit, steps.length) }, worker),
  );

  const completed = results.filter(
    (entry): entry is FastPreflightStepResult => entry !== undefined,
  );
  const totalMs = performance.now() - startedAt;
  const failures = completed.filter((entry) => entry.exitCode !== 0);
  const slowest = completed
    .toSorted((left, right) => right.elapsedMs - left.elapsedMs)
    .slice(0, 3)
    .map(({ step, elapsedMs }) => `${step.name} (${formatSeconds(elapsedMs)})`)
    .join(", ");

  io.log(
    `verify --fast: completed ${completed.length} ${completed.length === 1 ? "step" : "steps"} in ${formatSeconds(totalMs)}${slowest === "" ? "" : ` (slowest: ${slowest})`}`,
  );

  if (failures.length > 0) {
    io.error(
      `verify --fast: ${failures.length} ${failures.length === 1 ? "check" : "checks"} failed:`,
    );
    for (const failure of failures) {
      io.error(
        `  - ${failure.step.name} (exit ${failure.exitCode}): ${failure.step.command.join(" ")}`,
      );
    }
  }
  logUnchecked();
  // Worker logs retain this bounded list of plan IDs, never step output.
  let failedIds = "";
  for (const { step } of failures) {
    const { id } = step;
    if (!/^[a-z0-9-]+$/u.test(id)) {
      continue;
    }
    const next = failedIds === "" ? id : `${failedIds},${id}`;
    if (next.length > 200) {
      break;
    }
    failedIds = next;
  }
  if (failedIds !== "") {
    io.log(`verify --fast: failed-steps=${failedIds}`);
  }
  return failures.length > 0 ? 1 : 0;
};
