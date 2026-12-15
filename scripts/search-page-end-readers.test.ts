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
  openCheckedProject,
  type PageEndRead,
  permittedReadProblems,
  scanPageEndReads,
  SEARCH_CONTRACT_FILE,
  searchPageEndProjects,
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
  "outcome-helper.ts": `const isDone = (outcome: { type: string } | undefined): boolean =>
  outcome?.type === "complete";
export const done = isDone(page.paginationOutcome);`,
  "generic-kind-helper.ts": `const kindOf = <T extends { type: string }>(outcome: T): T["type"] =>
  outcome.type;
export const done = kindOf(page.paginationOutcome) === "complete";`,
  "reach-helper.ts": `const reachOf = (from: Page) => from.pageReach;
export const placed = reachOf(page) === "reached";`,
  "reach-widened-to-string.ts": `const isPlaced = (value: string): boolean => value === "reached";
export const placed = isPlaced(page.pageReach);`,
  "reach-annotated-as-string.ts": `const reach: string = page.pageReach;
export const placed = reach === "reached";`,
  "reach-in-a-list.ts": `const PLACED: readonly SearchPageReach[] = [SEARCH_PAGE_REACH.REACHED];
export const placed = PLACED.includes(page.pageReach);`,
  "reach-lookup.ts": `const LABELS: Record<SearchPageReach, string> = {
  reached: "placed",
  scan_budget: "stopped",
};
export const label = LABELS[page.pageReach];`,
  "reach-in-a-template.ts": `export const text = \`\${page.pageReach}\`;`,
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
  "asserted-to-a-looser-type.ts": `const loose = page.paginationOutcome as { type: string };
export const done = loose.type === "complete";`,
  "satisfies-unknown.ts": `export const loose = page.paginationOutcome satisfies unknown;`,
  "any-typed-parameter.ts": `const read = (outcome: any): boolean => outcome.type === "complete";
export const done = read(page.paginationOutcome);`,
  "string-indexed-slot.ts": `const fields: Record<string, unknown> = page.paginationOutcome;
declare const key: string;
export const kind = fields[key];`,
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

/** Forms that move a page's end without deciding it. */
const LEFT_ALONE = {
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

// timeout: the fixture program type-checks the contract and its imports,
// which can exceed Bun's five-second default on a loaded runner.
beforeAll(async () => {
  mkdirSync(FIXTURE_PARENT, { recursive: true });
  fixtureRoot = mkdtempSync(path.join(FIXTURE_PARENT, "search-page-end-"));
  const config = writeProject(fixtureRoot, {
    "page.ts": PAGE_MODULE,
    "reexport.ts": REEXPORT_MODULE,
    ...Object.fromEntries(
      Object.entries({ ...BYPASSES, ...LEFT_ALONE, ...NOT_YET_SEEN }).map(
        ([name, source]) => [
          name,
          `${PAGE_IMPORT}${CONTRACT_IMPORT}${source}\n`,
        ],
      ),
    ),
  });
  const fixtureDirectory = repoRelativePath(REPO_ROOT, fixtureRoot);
  const opened = await openCheckedProject(config);
  try {
    reads = await scanPageEndReads({
      program: opened.program,
      checker: opened.checker,
      repositoryRoot: REPO_ROOT,
      contractFile: SEARCH_CONTRACT_FILE,
      isInScope: (file) => file.startsWith(`${fixtureDirectory}/`),
      ownerFiles: new Set([SEARCH_CONTRACT_FILE]),
    });
  } finally {
    await opened.close();
  }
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

test("the modules the fixtures share decide nothing", () => {
  expect([...readsIn("page.ts"), ...readsIn("reexport.ts")]).toEqual([]);
});

/**
 * Why opening a project failed, or "opened". Bun's `rejects` matcher holds
 * the event loop the compiler's file callbacks run on, so the outcome is
 * awaited plainly.
 */
const openFailure = async (config: string): Promise<string> =>
  await openCheckedProject(config).then(
    async (opened) => {
      await opened.close();
      return "opened";
    },
    (error: unknown) => (error instanceof Error ? error.message : "unknown"),
  );

test("a missing tsconfig fails the check", async () => {
  expect(
    await openFailure(path.join(fixtureRoot, "absent/tsconfig.json")),
  ).toContain("is missing");
});

// timeout: builds and type-checks a fixture program on a loaded runner; no
// wait is involved.
test("a project with a type error fails the check", async () => {
  const config = writeProject(path.join(fixtureRoot, "type-error"), {
    "broken.ts": `export const count: number = "one";\n`,
  });
  expect(await openFailure(config)).toContain("does not type-check");
}, 60_000);

// timeout: builds and type-checks a fixture program on a loaded runner; no
// wait is involved.
test("a file that does not parse fails the check", async () => {
  const config = writeProject(path.join(fixtureRoot, "parse-error"), {
    "broken.ts": "export const broken = (;\n",
  });
  expect(await openFailure(config)).toContain("does not type-check");
}, 60_000);

// timeout: builds and type-checks a fixture program on a loaded runner; no
// wait is involved.
test("a tsconfig that cannot be read fails the check", async () => {
  const directory = path.join(fixtureRoot, "unreadable-config");
  mkdirSync(directory, { recursive: true });
  const config = path.join(directory, "tsconfig.json");
  writeFileSync(config, "{ compilerOptions: ");
  expect(await openFailure(config)).not.toBe("opened");
}, 60_000);

test("every package that depends on the contract is loaded", () => {
  expect(searchPageEndProjects(REPO_ROOT)).toEqual(
    expect.arrayContaining([
      "packages/api-contract/tsconfig.json",
      "apps/api/tsconfig.json",
      "apps/web/tsconfig.json",
      "apps/mobile/tsconfig.json",
      "packages/mcp-apps/tsconfig.json",
    ]),
  );
});

const readJson = <const TSchema extends v.GenericSchema>(
  schema: TSchema,
  file: string,
) =>
  v.parse(
    schema,
    JSON.parse(readFileSync(path.join(REPO_ROOT, file), "utf-8")),
  );

test("the check runs when any package it loads changes", () => {
  const inputs = readJson(
    v.object({
      "ci-checks-policy": v.object({
        "Search page-end readers": v.array(v.string()),
      }),
    }),
    "scripts/ci-root-check-inputs.json",
  )["ci-checks-policy"]["Search page-end readers"];
  const loaded = searchPageEndProjects(REPO_ROOT).map(
    (project) =>
      readJson(
        v.object({ name: v.string() }),
        path.join(path.dirname(project), "package.json"),
      ).name,
  );
  expect(new Set(inputs.filter((input) => input.startsWith("@stll/")))).toEqual(
    new Set(loaded),
  );
});

test("a dependent package without a tsconfig fails the check", async () => {
  const root = path.join(fixtureRoot, "workspace");
  const manifests = {
    "package.json": { workspaces: ["pkgs/*"] },
    "pkgs/reader/package.json": {
      name: "reader",
      dependencies: { "@stll/api-contract": "workspace:*" },
    },
    "pkgs/other/package.json": { name: "other" },
  };
  for (const [name, manifest] of Object.entries(manifests)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), JSON.stringify(manifest));
  }
  const projects = searchPageEndProjects(root);
  expect(projects).toEqual([
    "packages/api-contract/tsconfig.json",
    "pkgs/reader/tsconfig.json",
  ]);
  expect(
    await openFailure(path.join(root, "pkgs/reader/tsconfig.json")),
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
    { "packages/owner/src/owner.ts": { reads: 2 } },
  );
  expect(problems.at(0)).toStartWith("apps/web/src/stray.ts:3:");
  expect(problems.at(1)).toStartWith(
    "packages/owner/src/owner.ts: holds 1 page-end read lines, permitted 2",
  );
});
