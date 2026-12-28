import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { repoRelativePath } from "@stll/portable-path";

import {
  readSelectionGraph,
  type SelectionGraph,
} from "./ci-affected-selection";
import {
  aliasTargetsOf,
  checkModuleFiles,
  checkProject,
  type PageEndRead,
  permittedReadProblems,
  type ProjectCheck,
  SEARCH_CONTRACT_FILE,
  searchPageEndProjects,
  searchPageEndScope,
  selectSearchPageEndProjects,
  withAliasEdges,
} from "./search-page-end-readers";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE_PARENT = path.join(REPO_ROOT, "apps/api/.cache");

const PAGE_MODULE = `
import type {
  CaseLawSearchPaginationOutcome,
  SearchPageReach,
} from "@stll/api-contract/search";

export type Page = {
  nextCursor: string | null;
  paginationOutcome: CaseLawSearchPaginationOutcome;
  pageReach: SearchPageReach;
};

/** A page typed off the wire, not by the contract. */
export type WirePage = {
  paginationOutcome:
    | { type: "complete" }
    | { type: "truncated"; reason: "scan_budget" };
  pageReach: "reached" | "scan_budget";
};

export declare const page: Page;
export declare const wire: WirePage;
`;

const REEXPORT_MODULE = `
export {
  SEARCH_PAGE_REACH as PLACES,
  SEARCH_PAGINATION_COMPLETE as DONE,
} from "@stll/api-contract/search";
`;

const PAGE_IMPORT = `import { page, type Page, wire } from "./page";\n`;
const CONTRACT_IMPORT = `import {
  type CaseLawSearchPaginationOutcome,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  type SearchPageReach,
  searchPageEnd,
} from "@stll/api-contract/search";\n`;

/**
 * Every way a reader was shown to decide a page's end around the earlier
 * syntax guard, plus the forms that guard already saw. Each is a module of
 * its own, so each must be seen on its own.
 */
const BYPASSES = {
  "destructured-kind.ts": `const { type } = page.paginationOutcome;
export const done = type === "complete";`,
  "kind-destructured-with-page.ts": `const { paginationOutcome: { type: kind } } = page;
export const done = kind === "complete";`,
  "bracket-kind.ts": `export const done = page["paginationOutcome"]["type"] === "complete";`,
  "aliased-outcome.ts": `const outcome = page.paginationOutcome;
export const done = outcome?.type === "complete";`,
  "aliased-reach.ts": `const { pageReach: reach } = page;
export const placed = reach !== "reached";`,
  "bracket-reach.ts": `export const placed = page["pageReach"] === "reached";`,
  "switch-on-reach.ts": `export const label = (): string => {
  switch (page.pageReach) {
    case "reached":
      return "placed";
    default:
      return "stopped";
  }
};`,
  "switch-on-kind.ts": `export const label = (): string => {
  switch (page.paginationOutcome.type) {
    case "complete":
      return "done";
    default:
      return "stopped";
  }
};`,
  "template-key-kind.ts":
    'export const done = page[`paginationOutcome`][`type`] === "complete";',
  "template-key-reach.ts":
    'export const placed = page[`pageReach`] === "reached";',
  "const-key-kind.ts": `const KEY = "type";
export const kind = page.paginationOutcome[KEY];`,
  "destructuring-default.ts": `const { paginationOutcome: { type } = SEARCH_PAGINATION_COMPLETE } = page;
export const done = type === "complete";`,
  "nullish-alias.ts": `const outcome = page.paginationOutcome ?? null;
export const done = outcome?.type === "complete";`,
  "reassigned-reach.ts": `let reach;
reach = page.pageReach;
export const placed = reach === "reached";`,
  "import-aliased-constant.ts": `import { SEARCH_PAGE_REACH as REACH } from "@stll/api-contract/search";
export const placed = (value: string): boolean => value === REACH.REACHED;`,
  "reexported-constant.ts": `import { DONE } from "./reexport";
export const done = (kind: string): boolean => kind === DONE.type;`,
  "reexported-reach-constant.ts": `import { PLACES } from "./reexport";
export const placed = (value: string): boolean => value === PLACES.SCAN_BUDGET;`,
  "variable-aliased-constant.ts": `const PLACED = SEARCH_PAGE_REACH.REACHED;
export const placed = (value: string): boolean => value === PLACED;`,
  "variable-aliased-kind.ts": `const DONE_KIND = SEARCH_PAGINATION_COMPLETE.type;
export const done = (kind: string): boolean => kind === DONE_KIND;`,
  "reach-helper.ts": `const reachOf = (from: Page) => from.pageReach;
export const placed = reachOf(page) === "reached";`,
  "reach-lookup.ts": `const LABELS: Record<SearchPageReach, string> = {
  reached: "placed",
  scan_budget: "stopped",
};
export const label = LABELS[page.pageReach];`,
  "reach-truthiness.ts": `export const placed = page.pageReach && "yes";`,
  "wire-typed-reach.ts": `export const placed = wire.pageReach === "reached";`,
  "outcome-identity.ts": `export const done = page.paginationOutcome === SEARCH_PAGINATION_COMPLETE;`,
  "outcome-shape.ts": `export const truncated = "reason" in page.paginationOutcome;`,
  "generic-outcome-helper.ts": `const isDone = <T extends CaseLawSearchPaginationOutcome>(outcome: T) =>
  outcome.type === "complete";
export const done = isDone(page.paginationOutcome);`,
  "spread-copy-with-another-key.ts": `const copy = { ...page.paginationOutcome, seen: true };
export const done = copy.type === "complete";`,
  "projected-with-a-hint.ts": `const withHint = (outcome: CaseLawSearchPaginationOutcome) => ({
  ...outcome,
  hint: "Try a narrower search.",
});
export const done = withHint(page.paginationOutcome).type === "complete";`,
  "intersected-outcome.ts": `declare const marked: CaseLawSearchPaginationOutcome & { seen: boolean };
export const done = marked.type === "complete";`,
  "asserted-to-any.ts": `export const done = (page.paginationOutcome as any).type === "complete";`,
  "angle-asserted-to-any.ts": `export const done = (<any>page.paginationOutcome).type === "complete";`,
  "asserted-through-unknown.ts": `const loose = page as unknown as { paginationOutcome: { type: string } };
export const done = loose.paginationOutcome.type === "complete";`,
  "computed-key-on-an-outcome.ts": `declare const loose: CaseLawSearchPaginationOutcome & Record<string, string>;
declare const key: string;
export const kind = loose[key];`,
  "bracket-reach-constant.ts": `const stopped = SEARCH_PAGE_REACH["SCAN_BUDGET"];
export const placed = page.pageReach !== stopped;`,
  "reach-constant-copied.ts": `const places = { ...SEARCH_PAGE_REACH };
export const placed = page.pageReach === places.REACHED;`,
  "reach-constant-destructured.ts": `const { REACHED } = SEARCH_PAGE_REACH;
export const placed = page.pageReach === REACHED;`,
  "reach-constant-widened.ts": `const places: Record<string, string> = SEARCH_PAGE_REACH;
declare const key: string;
export const place = places[key];`,
  "kind-compared-with-a-variable.ts": `declare const wanted: string;
export const same = page.paginationOutcome.type === wanted;`,
  "reach-compared-with-a-variable.ts": `declare const wanted: string;
export const same = page.pageReach === wanted;`,
} as const;

/**
 * Web reads its pages through generated wire types that copy the contract's
 * outcome shapes instead of naming them, so a read of their kind resolves
 * to no contract declaration. The check does not see it yet; when the
 * generated types name the contract's, this pin fails and the fixture moves
 * to the bypasses.
 */
const NOT_YET_SEEN = {
  "wire-typed-kind.ts": `export const done = wire.paginationOutcome.type === "complete";`,
} as const;

/**
 * A reach or a kind moved into a plain \`string\` or a hand-written
 * \`{ type: string }\` slot before it is compared. Moving a value is not a
 * read, so the comparison is on a type the contract does not declare and
 * the check does not follow it there.
 */
const WIDENED_BEFORE_THE_DECISION = {
  "outcome-helper.ts": `const isDone = (outcome: { type: string } | undefined): boolean =>
  outcome?.type === "complete";
export const done = isDone(page.paginationOutcome);`,
  "generic-kind-helper.ts": `const kindOf = <T extends { type: string }>(outcome: T): T["type"] =>
  outcome.type;
export const done = kindOf(page.paginationOutcome) === "complete";`,
  "reach-widened-to-string.ts": `const isPlaced = (value: string): boolean => value === "reached";
export const placed = isPlaced(page.pageReach);`,
  "reach-annotated-as-string.ts": `const reach: string = page.pageReach;
export const placed = reach === "reached";`,
  "reach-in-a-list.ts": `const PLACED: readonly SearchPageReach[] = [SEARCH_PAGE_REACH.REACHED];
export const placed = PLACED.includes(page.pageReach);`,
} as const;

/**
 * Reads no rule reports yet: the check does not follow a value out of the
 * contract's types, and no lint rule flags these forms. A rule that starts
 * to see one fails its pin here, and the fixture moves to the bypasses.
 */
const NOT_SEEN_KNOWN = {
  "own-keys-of-an-outcome.ts": `export const truncated = Object.hasOwn(page.paginationOutcome, "reason");
export const named = Object.keys(page.paginationOutcome).includes("reason");`,
  "reflected-kind.ts": `export const done = Reflect.get(page.paginationOutcome, "type") === "complete";`,
  "unknown-guard.ts": `const isDone = (outcome: unknown): boolean =>
  typeof outcome === "object" &&
  outcome !== null &&
  "type" in outcome &&
  outcome.type === "complete";
export const done = isDone(page.paginationOutcome);`,
  "structural-copy.ts": `const copy: { paginationOutcome: { type: string } } = page;
export const done = copy.paginationOutcome.type === "complete";`,
  "asserted-to-a-looser-type.ts": `const loose = page.paginationOutcome as { type: string };
export const done = loose.type === "complete";`,
} as const;

/** Forms that move a page's end without deciding it. */
const LEFT_ALONE = {
  "reach-in-a-template.ts": `export const text = \`\${page.pageReach}\`;`,
  "satisfies-unknown.ts": `export const loose = page.paginationOutcome satisfies unknown;`,
  "satisfies-a-record.ts": `export const checked = page satisfies Record<string, unknown>;`,
  "logged.ts": `declare const log: (fields: Record<string, unknown>) => void;
log({ reach: page.pageReach });
log({ outcome: page.paginationOutcome });
log(page.paginationOutcome);`,
  "reason-read.ts": `declare const truncated: Extract<
  CaseLawSearchPaginationOutcome,
  { reason: string }
>;
export const why = truncated.reason;
export const excluded = truncated.reason === "exclusion_budget";`,
  "page-states-its-end.ts": `export const stated: Page = {
  nextCursor: null,
  paginationOutcome: SEARCH_PAGINATION_COMPLETE,
  pageReach: SEARCH_PAGE_REACH.REACHED,
};`,
  "handed-to-owner.ts": `export const end = searchPageEnd({
  nextCursor: page.nextCursor,
  paginationOutcome: page.paginationOutcome,
  reach: page.pageReach,
});`,
  "copied-into-a-page.ts": `const { pageReach } = page;
export const copy: Page = { ...page, pageReach };
export const again: Page = { ...page, pageReach: page.pageReach };`,
  "outcome-recorded-opaquely.ts": `const record = (fields: Record<string, unknown>) => fields;
export const recorded = record({ outcome: page.paginationOutcome });`,
  "another-result-that-is-complete.ts": `type Read = { type: "complete"; rows: string[] } | { type: "overflow" };
declare const read: Read;
export const done = read.type === "complete" ? read.rows : [];`,
} as const;

const FIXTURE_COMPILER_OPTIONS = {
  strict: true,
  noEmit: true,
  module: "ESNext",
  moduleResolution: "Bundler",
  target: "ESNext",
  lib: ["esnext"],
  types: [],
  skipLibCheck: true,
  paths: {
    "@stll/api-contract/search": [path.join(REPO_ROOT, SEARCH_CONTRACT_FILE)],
  },
};

let fixtureRoot = "";
let reads: readonly PageEndRead[] = [];

const writeProject = (
  directory: string,
  files: Readonly<Record<string, string>>,
): string => {
  mkdirSync(directory, { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(path.join(directory, name), source);
  }
  const config = path.join(directory, "tsconfig.json");
  writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: FIXTURE_COMPILER_OPTIONS,
      include: ["*.ts"],
    }),
  );
  return config;
};

/** Checks a fixture project, its own directory in scope. */
const checkFixture = async (config: string): Promise<ProjectCheck> => {
  const directory = repoRelativePath(REPO_ROOT, path.dirname(config));
  return await checkProject({
    configPath: config,
    repositoryRoot: REPO_ROOT,
    isInScope: (file) => file.startsWith(`${directory}/`),
  });
};

// timeout: the fixture program type-checks the contract and its imports,
// which can exceed Bun's five-second default on a loaded runner.
beforeAll(async () => {
  mkdirSync(FIXTURE_PARENT, { recursive: true });
  fixtureRoot = mkdtempSync(path.join(FIXTURE_PARENT, "search-page-end-"));
  const config = writeProject(fixtureRoot, {
    "page.ts": PAGE_MODULE,
    "reexport.ts": REEXPORT_MODULE,
    ...Object.fromEntries(
      Object.entries({
        ...BYPASSES,
        ...LEFT_ALONE,
        ...NOT_YET_SEEN,
        ...WIDENED_BEFORE_THE_DECISION,
        ...NOT_SEEN_KNOWN,
      }).map(([name, source]) => [
        name,
        `${PAGE_IMPORT}${CONTRACT_IMPORT}${source}\n`,
      ]),
    ),
  });
  const outcome = await checkFixture(config);
  reads =
    outcome.type === "scanned"
      ? outcome.reads
      : panic(`The fixture project was ${outcome.type}`);
}, 120_000);

afterAll(() => {
  if (fixtureRoot !== "") {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

const readsIn = (name: string): readonly PageEndRead[] =>
  reads.filter(({ file }) => path.basename(file) === name);

test.each(Object.keys(BYPASSES))("the check sees %s", (name) => {
  expect(readsIn(name)).not.toEqual([]);
});

test.each(Object.keys(LEFT_ALONE))("the check leaves %s alone", (name) => {
  expect(readsIn(name)).toEqual([]);
});

test.each(Object.keys(NOT_YET_SEEN))(
  "a read through a generated web wire type is not seen yet: %s",
  (name) => {
    expect(readsIn(name)).toEqual([]);
  },
);

test.each(Object.keys(WIDENED_BEFORE_THE_DECISION))(
  "a value widened before it is compared is not followed: %s",
  (name) => {
    expect(readsIn(name)).toEqual([]);
  },
);

test.each(Object.keys(NOT_SEEN_KNOWN))(
  "a read no rule reports yet is not seen: %s",
  (name) => {
    expect(readsIn(name)).toEqual([]);
  },
);

test("the modules the fixtures share decide nothing", () => {
  expect([...readsIn("page.ts"), ...readsIn("reexport.ts")]).toEqual([]);
});

/**
 * How checking a project ended, or why it could not start. Bun's \`rejects\`
 * matcher holds the event loop the compiler's file callbacks run on, so
 * the outcome is awaited plainly.
 */
const outcomeOf = async (config: string): Promise<string> =>
  await checkFixture(config)
    .then(({ type }) => type)
    .catch((error: unknown) =>
      error instanceof Error ? error.message : "unknown",
    );

const READER = `import { SEARCH_PAGINATION_COMPLETE } from "@stll/api-contract/search";
export const kind: string = SEARCH_PAGINATION_COMPLETE.type;
`;

test("a missing tsconfig fails the check", async () => {
  expect(
    await outcomeOf(path.join(fixtureRoot, "absent/tsconfig.json")),
  ).toContain("is missing");
});

// timeout: builds and type-checks a fixture program on a loaded runner; no
// wait is involved.
test("a reader of the contract with a type error fails the check", async () => {
  const config = writeProject(path.join(fixtureRoot, "type-error"), {
    "broken.ts": `${READER}export const count: number = "one";\n`,
  });
  expect(await outcomeOf(config)).toBe("broken");
}, 60_000);

// timeout: builds and type-checks a fixture program on a loaded runner; no
// wait is involved.
test("a reader of the contract that does not parse fails the check", async () => {
  const config = writeProject(path.join(fixtureRoot, "parse-error"), {
    "broken.ts": `${READER}export const broken = (;\n`,
  });
  expect(await outcomeOf(config)).toBe("broken");
}, 60_000);

// timeout: builds and type-checks a fixture program on a loaded runner; no
// wait is involved.
test("a type error outside the contract's readers does not block", async () => {
  const config = writeProject(path.join(fixtureRoot, "unrelated-error"), {
    "reader.ts": READER,
    "elsewhere.ts": `export const count: number = "one";\n`,
  });
  expect(await outcomeOf(config)).toBe("scanned");
}, 60_000);

// timeout: builds and type-checks a fixture program on a loaded runner; no
// wait is involved.
test("a project whose program does not load the contract is skipped", async () => {
  const config = writeProject(path.join(fixtureRoot, "no-contract"), {
    "plain.ts": `export const count = 1;\n`,
  });
  expect(await outcomeOf(config)).toBe("skipped");
}, 60_000);

// timeout: builds and type-checks a fixture program on a loaded runner; no
// wait is involved.
test("a tsconfig that cannot be read fails the check", async () => {
  const directory = path.join(fixtureRoot, "unreadable-config");
  mkdirSync(directory, { recursive: true });
  const config = path.join(directory, "tsconfig.json");
  writeFileSync(config, "{ compilerOptions: ");
  expect(await outcomeOf(config)).not.toBe("scanned");
}, 60_000);

/**
 * A page's end laundered into \`unknown\`, \`any\` or \`object\` before it is
 * read is not this check's to see: the lint rules that ban unchecked access
 * report each form, on the line given here.
 */
const LAUNDERED = [
  {
    rule: "typescript(no-unsafe-type-assertion)",
    line: 2,
    source: `const held: unknown = page.paginationOutcome;
export const viaUnknown = (held as { type: string }).type === "complete";`,
  },
  {
    rule: "typescript(no-unsafe-type-assertion)",
    line: 2,
    source: `const opaque: object = page.paginationOutcome;
export const viaObject = (opaque as { type: string }).type === "complete";`,
  },
  {
    rule: "typescript(no-unsafe-type-assertion)",
    line: 1,
    source: `const kindOf = <T,>(outcome: T) => (outcome as { type: string }).type;
export const viaGeneric = kindOf(page.paginationOutcome) === "complete";`,
  },
  {
    rule: "typescript(no-unsafe-member-access)",
    line: 1,
    source: `export const viaJson = JSON.parse(JSON.stringify(page)).paginationOutcome.type === "complete";`,
  },
  {
    rule: "typescript(no-explicit-any)",
    line: 1,
    source: `const readAny = (outcome: any): boolean => outcome.type === "complete";
export const viaAny = readAny(page.paginationOutcome);`,
  },
  {
    rule: "no-computed-key-record-assignment(no-computed-key-record-assignment)",
    line: 3,
    source: `const fields: Record<string, unknown> = page.paginationOutcome;
declare const key: string;
export const viaRecord = fields[key];`,
  },
] as const;

const LintReportSchema = v.object({
  diagnostics: v.array(
    v.object({
      code: v.string(),
      labels: v.array(v.object({ span: v.object({ line: v.number() }) })),
    }),
  ),
});

/** `typescript(no-explicit-any)` as a config key: `typescript/no-explicit-any`. */
const ruleKey = (rule: string) => rule.replace(/^(.+)\((.+)\)$/u, "$1/$2");

// timeout: a type-aware lint of a fixture program on a loaded runner; no
// wait is involved.
test("each laundered read is reported by a lint rule", () => {
  const directory = path.join(fixtureRoot, "laundered");
  const lines = [`import { page } from "../page";`];
  const expected: string[] = [];
  for (const { rule, line, source } of LAUNDERED) {
    expected.push(`${String(lines.length + line)} ${rule}`);
    lines.push(...source.split("\n"));
  }
  writeProject(directory, { "laundered.ts": `${lines.join("\n")}\n` });
  const lintConfig = path.join(directory, "oxlint.json");
  writeFileSync(
    lintConfig,
    JSON.stringify({
      categories: { correctness: "off" },
      plugins: ["typescript"],
      jsPlugins: [
        path.join(
          REPO_ROOT,
          ".oxlint-plugins/no-computed-key-record-assignment.ts",
        ),
      ],
      rules: Object.fromEntries(
        LAUNDERED.map(({ rule }) => [ruleKey(rule), "error"]),
      ),
    }),
  );
  const linted = Bun.spawnSync(
    [
      "bun",
      "lint",
      "--no-script",
      "--flavor=oxlint",
      "--type-aware",
      "--no-ignore",
      "--config",
      lintConfig,
      "--format",
      "json",
      "laundered.ts",
    ],
    { cwd: directory, stdout: "pipe", stderr: "pipe" },
  );
  const stderr = linted.stderr.toString();
  const stdout = linted.stdout.toString();
  expect(linted.exitCode, stderr || stdout).toBe(1);
  expect(stderr).not.toContain("Failed to load");
  expect(stdout.trim(), stderr).not.toBe("");
  const reported = v
    .parse(LintReportSchema, JSON.parse(stdout))
    .diagnostics.flatMap(({ code, labels }) =>
      labels.map(({ span }) => `${String(span.line)} ${code}`),
    );
  expect(reported).toEqual(expect.arrayContaining(expected));
}, 60_000);

test("every package that depends on the contract is loaded", () => {
  expect(
    searchPageEndProjects(readSelectionGraph(REPO_ROOT)).map(
      ({ config }) => config,
    ),
  ).toEqual(
    expect.arrayContaining([
      "packages/api-contract/tsconfig.json",
      "apps/api/tsconfig.json",
      "apps/web/tsconfig.json",
      "apps/mobile/tsconfig.json",
      "packages/mcp-apps/tsconfig.json",
    ]),
  );
});

test("the check runs when any package it loads changes", () => {
  const inputs = v.parse(
    v.object({
      "ci-checks-policy": v.object({
        "Search page-end readers": v.array(v.string()),
      }),
    }),
    JSON.parse(
      readFileSync(
        path.join(REPO_ROOT, "scripts/ci-root-check-inputs.json"),
        "utf-8",
      ),
    ),
  )["ci-checks-policy"]["Search page-end readers"];
  expect(new Set(inputs.filter((input) => input.startsWith("@stll/")))).toEqual(
    searchPageEndScope({
      graph: readSelectionGraph(REPO_ROOT),
      targetsOf: aliasTargetsOf(REPO_ROOT),
      checkInputs: CHECK_INPUTS,
    }),
  );
});

const CHECK_INPUTS = checkModuleFiles(
  REPO_ROOT,
  path.join(REPO_ROOT, "scripts/search-page-end-readers.ts"),
);

test("the check's own inputs come from its module graph", () => {
  expect([...CHECK_INPUTS]).toEqual(
    expect.arrayContaining([
      "scripts/search-page-end-readers.ts",
      "scripts/ci-affected-selection.ts",
      "packages/scripts/src/typescript-program.ts",
      "packages/portable-path/src/index.ts",
    ]),
  );
});

const REPOSITORY_GRAPH = withAliasEdges(
  readSelectionGraph(REPO_ROOT),
  aliasTargetsOf(REPO_ROOT),
);
const REPOSITORY_PROJECTS = searchPageEndProjects(REPOSITORY_GRAPH);
const selectedInRepository = (...changed: string[]) =>
  selectSearchPageEndProjects({
    graph: REPOSITORY_GRAPH,
    projects: REPOSITORY_PROJECTS,
    changed,
    checkInputs: CHECK_INPUTS,
  }).map(({ name }) => name);

test("a package web reads through a tsconfig alias runs web", () => {
  expect(aliasTargetsOf(REPO_ROOT)("apps/web")).toContain(
    "packages/infosoud/src/index.ts",
  );
  expect(selectedInRepository("packages/infosoud/src/index.ts")).toContain(
    "@stll/web",
  );
});

test.each([
  "scripts/generated-artifacts.ts",
  "packages/scripts/src/typescript-program.ts",
])("a change to %s runs every project", (file) => {
  expect(selectedInRepository(file)).toHaveLength(REPOSITORY_PROJECTS.length);
});

/**
 * The CLI reads a page's end through the generated MCP contract's copies of
 * the outcome and reach, as web reads its generated wire types, so it is
 * not one of this check's projects. When the CLI resolves to the contract
 * itself, this pin fails and the CLI joins the projects.
 */
test("the CLI's page end, read through generated contract copies, is not seen yet", () => {
  expect(REPOSITORY_PROJECTS.map(({ name }) => name)).not.toContain(
    "@stll/cli",
  );
  expect(
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a known gap: this fails when the CLI joins the contract, so that it joins the check too
    readFileSync(path.join(REPO_ROOT, "packages/cli/src/page-end.ts"), "utf-8"),
  ).toContain('from "./generated/mcp-contract.js"');
});

const workspacePackage = (directory: string, ...dependencies: string[]) => ({
  directory,
  tests: true,
  scripts: {},
  dependencies: new Set([directory, ...dependencies]),
});

/**
 * A contract, a helper that depends on it, a reader that depends on the
 * helper only, an app that depends on the contract and two packages that
 * do not.
 */
const WORKSPACE: SelectionGraph = {
  packages: new Map([
    ["@stll/api-contract", workspacePackage("packages/api-contract")],
    [
      "@stll/helper",
      workspacePackage("packages/helper", "packages/api-contract"),
    ],
    [
      "@stll/reader",
      workspacePackage(
        "apps/reader",
        "packages/helper",
        "packages/api-contract",
      ),
    ],
    ["@stll/app", workspacePackage("apps/app", "packages/api-contract")],
    ["@stll/other", workspacePackage("packages/other")],
    // Package sources feed the CLI's generated capability files.
    ["@stll/cli", workspacePackage("packages/cli")],
  ]),
  inputs: new Map(),
  globalInputs: [],
};

/** A file the check itself loads, in the made-up workspace. */
const LOADED_BY_THE_CHECK = "packages/other/src/loaded.ts";

const selected = (...changed: string[]) =>
  selectSearchPageEndProjects({
    graph: WORKSPACE,
    projects: searchPageEndProjects(WORKSPACE),
    changed,
    checkInputs: new Set([LOADED_BY_THE_CHECK]),
  }).map(({ name }) => name);

const EVERY_PROJECT = [
  "@stll/app",
  "@stll/reader",
  "@stll/api-contract",
  "@stll/helper",
];

test("the projects are the contract and every package that reaches it", () => {
  expect(searchPageEndProjects(WORKSPACE)).toEqual([
    { name: "@stll/app", config: "apps/app/tsconfig.json" },
    { name: "@stll/reader", config: "apps/reader/tsconfig.json" },
    {
      name: "@stll/api-contract",
      config: "packages/api-contract/tsconfig.json",
    },
    { name: "@stll/helper", config: "packages/helper/tsconfig.json" },
  ]);
});

type Selection = {
  readonly change: string;
  readonly changed: readonly string[];
  readonly expected: readonly string[];
};

const SELECTIONS: readonly Selection[] = [
  {
    change: "a project's own file",
    changed: ["apps/reader/src/page.ts"],
    expected: ["@stll/reader"],
  },
  {
    change: "a package other projects depend on",
    changed: ["packages/helper/src/outcome.ts"],
    expected: ["@stll/reader", "@stll/helper"],
  },
  {
    change: "the contract",
    changed: ["packages/api-contract/src/search.ts"],
    expected: [
      "@stll/app",
      "@stll/reader",
      "@stll/api-contract",
      "@stll/helper",
    ],
  },
  {
    change: "the check",
    changed: ["scripts/search-page-end-readers.ts"],
    expected: [
      "@stll/app",
      "@stll/reader",
      "@stll/api-contract",
      "@stll/helper",
    ],
  },
  {
    change: "the lockfile",
    changed: ["bun.lock"],
    expected: [
      "@stll/app",
      "@stll/reader",
      "@stll/api-contract",
      "@stll/helper",
    ],
  },
  {
    change: "a file no package owns",
    changed: ["docs/notes.md"],
    expected: EVERY_PROJECT,
  },
  {
    change: "nothing, an empty diff",
    changed: [],
    expected: EVERY_PROJECT,
  },
  {
    change: "a module the check loads",
    changed: [LOADED_BY_THE_CHECK],
    expected: EVERY_PROJECT,
  },
  {
    change: "a package no project reaches",
    changed: ["packages/other/src/index.ts"],
    expected: [],
  },
];

test.each(SELECTIONS)(
  "a change to $change runs the projects it can move",
  ({ changed, expected }) => {
    expect(selected(...changed)).toEqual([...expected]);
  },
);

test("a package a project reads through a tsconfig alias runs it", () => {
  const aliased = withAliasEdges(WORKSPACE, (directory) =>
    directory === "apps/app" ? ["packages/other/src/index.ts"] : [],
  );
  expect(
    selectSearchPageEndProjects({
      graph: aliased,
      projects: searchPageEndProjects(aliased),
      changed: ["packages/other/src/index.ts"],
      checkInputs: new Set(),
    }).map(({ name }) => name),
  ).toEqual(["@stll/app"]);
});

test("a project in the graph without a tsconfig fails the check", async () => {
  const [project] = searchPageEndProjects(WORKSPACE);
  expect(
    await outcomeOf(
      path.join(fixtureRoot, project?.config ?? panic("No project")),
    ),
  ).toContain("is missing");
});

const readAt = (file: string, line: number): PageEndRead => ({
  file,
  line,
  kind: "DECIDED",
  text: "",
});

test("a stray reader and a changed count are both reported", () => {
  const problems = permittedReadProblems(
    [
      readAt("apps/web/src/stray.ts", 3),
      readAt("packages/owner/src/owner.ts", 1),
      readAt("packages/owner/src/owner.ts", 1),
    ],
    {
      permitted: { "packages/owner/src/owner.ts": { reads: 2 } },
      scanned: () => true,
    },
  );
  expect(problems.at(0)).toStartWith("apps/web/src/stray.ts:3:");
  expect(problems.at(1)).toStartWith(
    "packages/owner/src/owner.ts: holds 1 page-end read lines, permitted 2",
  );
});

test("a permitted reader in a project that did not run keeps its count", () => {
  expect(
    permittedReadProblems([], {
      permitted: { "packages/owner/src/owner.ts": { reads: 2 } },
      scanned: (file) => !file.startsWith("packages/owner/"),
    }),
  ).toEqual([]);
});
