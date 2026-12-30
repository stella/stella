import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkParserVersions,
  comparisonBase,
  DERIVED_OUTPUT_VERSIONS,
  derivedOutputOwners,
  IDENTIFIER_RETYPES_PATH,
  NO_STORED_ROW_EFFECT_REASONS,
  type ParserReplayDeclaration,
  patchEditsOnlyDeclarations,
  readGitTree,
  readParserVersionCheck,
  valueImportGraph,
} from "./check-parser-versions";
import { DERIVED_OUTPUT_STREAM } from "./derived-output-streams";
import {
  PARSER_ENTRY_DIRECTORY,
  PARSER_REGISTRY_OUTPUT,
} from "./parser-registry";
import { SHARED_TEXT_RULE_VERSIONS_PATH } from "./shared-text-rule-guard";

const INGESTION = "apps/api/src/handlers/case-law/ingestion/";
const ADAPTERS = `${INGESTION}adapters/`;
const PARSERS = `${INGESTION}parsers/`;
const LEGISLATION_ADAPTERS =
  "apps/api/src/handlers/legislation/ingestion/adapters/";
const ENV_BASE = "apps/api/src/env-base.ts";
const TAGGED_ERRORS = "apps/api/src/lib/errors/tagged-errors.ts";
const LOGGER = "apps/api/src/lib/observability/logger.ts";
const VERSION = "apps/api/src/lib/version.ts";

const replayDirectory = `${INGESTION}replay-declarations`;
const replayA = `${replayDirectory}/test-a.json`;
const legacyReplay = `${replayDirectory}.json`;
const pendingReplay = (parserVersion: number) =>
  ({
    source: "test-a",
    parserVersion,
    type: "pending-enrolment-wave",
    wave: "fixture",
  }) satisfies ParserReplayDeclaration;

type FixtureOptions = {
  versions?: Partial<Record<"A" | "B" | "C", number>>;
  adapters?: readonly ("A" | "B" | "C")[];
  parserSources?: Partial<Record<"A" | "B" | "C", string>>;
  helperSource?: string;
  markerSource?: string;
  missingVersion?: "A" | "B" | "C";
  bareVersion?: boolean;
  entryLayout?: boolean;
};

const fixture = ({
  versions = {},
  adapters = ["A", "B"],
  parserSources = {},
  helperSource = "export const helper = () => 'base';\n",
  markerSource = "",
  missingVersion,
  bareVersion = false,
  entryLayout = false,
}: FixtureOptions = {}): Map<string, string> => {
  const entries = adapters
    .map((key) => `[ADAPTER_KEYS.${key}]: Adapter${key}`)
    .join(",\n  ");
  const imports = adapters
    .map(
      (key) =>
        `import { Adapter${key} } from "./adapter-${key.toLowerCase()}";`,
    )
    .join("\n");
  const versionEntries = adapters
    .map((key) => `[ADAPTER_KEYS.${key}]: ${versions[key] ?? 1}`)
    .join(",\n  ");
  const files = new Map<string, string>([
    [
      `${ADAPTERS}adapter-registry.ts`,
      [
        'import { ADAPTER_KEYS } from "../ingestion-constants";',
        imports,
        `export const ADAPTER_REGISTRY = {\n  ${entries},\n};`,
        "export const IMPORT_REGISTRY = {};",
      ].join("\n"),
    ],
    [
      `${INGESTION}ingestion-constants.ts`,
      [
        'export const ADAPTER_KEYS = { A: "test-a", B: "test-b", C: "test-c" };',
        "export const IMPORT_SOURCE_KEYS = {};",
        `export const PARSER_VERSIONS = {\n  ${versionEntries},\n};`,
        ...(bareVersion
          ? [`export const A_PARSER_VERSION = ${versions.A ?? 1};`]
          : []),
      ].join("\n"),
    ],
    [`${PARSERS}shared-helper.ts`, `${markerSource}${helperSource}`],
    [ENV_BASE, "export const env = {};"],
    [TAGGED_ERRORS, "export class TaggedError extends Error {}"],
    [LOGGER, "export const logger = { info: () => {} };"],
    [VERSION, "export const APP_VERSION = 'test';"],
  ]);

  for (const key of adapters) {
    const keyLower = key.toLowerCase();
    const source = `test-${keyLower}`;
    const version = versions[key] ?? 1;
    if (version > 1) {
      files.set(
        `${replayDirectory}/${source}.json`,
        JSON.stringify(
          Array.from({ length: version - 1 }, (_, index) => ({
            ...pendingReplay(index + 2),
            source,
          })),
        ),
      );
    }
    const versionImport =
      bareVersion && key === "A"
        ? 'import { A_PARSER_VERSION } from "../ingestion-constants";'
        : 'import { ADAPTER_KEYS, PARSER_VERSIONS } from "../ingestion-constants";';
    let parserVersion = `PARSER_VERSIONS[ADAPTER_KEYS.${key}]`;
    if (missingVersion === key) {
      parserVersion = "MISSING_PARSER_VERSION";
    } else if (bareVersion && key === "A") {
      parserVersion = "A_PARSER_VERSION";
    }
    files.set(
      `${ADAPTERS}adapter-${keyLower}.ts`,
      [
        versionImport,
        `import { parse${key} } from "../parsers/parser-${keyLower}";`,
        `export const Adapter${key} = { parserVersion: ${parserVersion}, parse: parse${key} };`,
      ].join("\n"),
    );
    files.set(
      `${ADAPTERS}replay-parser-fingerprints/test-${keyLower}.json`,
      `${JSON.stringify(
        {
          version: versions[key] ?? 1,
          fingerprint: "0".repeat(64),
        },
        null,
        2,
      )}\n`,
    );
    files.set(
      `${PARSERS}parser-${keyLower}.ts`,
      [
        'import { helper } from "./shared-helper";',
        parserSources[key] ?? `export const parse${key} = () => helper();\n`,
      ].join("\n"),
    );
  }
  if (entryLayout) {
    files.set(
      `${INGESTION}ingestion-constants.ts`,
      'export { ADAPTER_KEYS, PARSER_VERSIONS } from "../../../../../../packages/case-law-ingestion-core/src/parser-registry.gen";\n',
    );
    const keyEntries = ["A", "B", "C"]
      .map((key) => `${key}: "test-${key.toLowerCase()}"`)
      .join(", ");
    const inlineVersionEntries = adapters
      .map((key) => `"test-${key.toLowerCase()}": ${versions[key] ?? 1}`)
      .join(", ");
    const fingerprintEntries = ["A", "B", "C"]
      .map((key) => `"test-${key.toLowerCase()}": 0`)
      .join(", ");
    const scopeEntries = adapters
      .map((key) => {
        const sourceKey = `test-${key.toLowerCase()}`;
        const version = versions[key] ?? 1;
        return `"${sourceKey}": { version: ${version}, scope: { type: "all", reason: "fixture" } }`;
      })
      .join(", ");
    files.set(
      PARSER_REGISTRY_OUTPUT,
      [
        `export const ADAPTER_KEYS = { ${keyEntries} };`,
        "export const IMPORT_SOURCE_KEYS = {};",
        `export const PARSER_VERSIONS = { ${inlineVersionEntries} };`,
        `export const SOURCE_FINGERPRINT_VERSIONS = { ${fingerprintEntries} };`,
        `export const PARSER_VERSION_SCOPES = { ${scopeEntries} };`,
      ].join("\n"),
    );
  }
  return files;
};

const changed = (base: Map<string, string>, head: Map<string, string>) =>
  checkParserVersions({ base, head });

class LazySourceTree extends Map<string, string> {
  private readonly sources: ReadonlyMap<string, string>;

  constructor(sources: ReadonlyMap<string, string>) {
    super([...sources.keys()].map((file) => [file, ""]));
    this.sources = new Map(sources);
  }

  override get(file: string): string | undefined {
    const cached = super.get(file);
    if (cached !== "" || !this.has(file)) {
      return cached;
    }
    const source = this.sources.get(file);
    if (source !== undefined) {
      this.set(file, source);
    }
    return source;
  }

  peek(file: string): string | undefined {
    return super.get(file);
  }
}

test("value import graphs read lazy sources without registry generation", () => {
  const files = fixture({ entryLayout: true });
  files.set(`${PARSER_ENTRY_DIRECTORY}unread.json`, "not a TypeScript module");
  const lazy = new LazySourceTree(files);
  const graph = valueImportGraph(lazy);
  const parser = `${PARSERS}parser-a.ts`;
  const helper = `${PARSERS}shared-helper.ts`;

  expect(graph.imports(parser)).toContain(helper);
  expect(graph.closure(parser).has(helper)).toBe(true);
  expect(lazy.peek(`${PARSER_ENTRY_DIRECTORY}unread.json`)).toBe("");
});

test("dependency graphs follow imports through the generated registry", () => {
  const files = fixture({ entryLayout: true });
  const parser = `${PARSERS}parser-a.ts`;
  files.set(
    PARSER_REGISTRY_OUTPUT,
    `import { parseA } from "@/api/handlers/case-law/ingestion/parsers/parser-a"; export const value = parseA;`,
  );
  const graph = valueImportGraph(new LazySourceTree(files));
  expect(graph.closure(PARSER_REGISTRY_OUTPUT).has(parser)).toBe(true);
});

test("a parser change passes when its registered adapter version increases", () => {
  const base = fixture();
  const head = fixture({
    versions: { A: 2 },
    parserSources: { A: "export const parseA = () => 'changed';\n" },
  });

  expect(changed(base, head)).toEqual([]);
});

test("missing and equal bumps fail, catching merge-group version collisions", () => {
  const base = fixture();
  const parserSources = { A: "export const parseA = () => 'changed';\n" };
  const higherBase = fixture({ versions: { A: 2 } });

  expect(changed(base, fixture({ parserSources }))).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
  expect(
    changed(higherBase, fixture({ versions: { A: 2 }, parserSources })),
  ).toEqual([
    expect.stringContaining("test-a: parser version 2 must exceed base 2"),
  ]);
});

test("a queue entry is checked against the entry ahead of it, not the target branch", () => {
  const main = fixture();
  // The first entry changes A's parser and bumps A.
  const first = fixture({
    versions: { A: 2 },
    parserSources: { A: "export const parseA = () => 'first';\n" },
  });
  // The second entry changes the helper both adapters read and bumps only B.
  const second = fixture({
    versions: { A: 2, B: 2 },
    parserSources: { A: "export const parseA = () => 'first';\n" },
    helperSource: "export const helper = () => 'second';\n",
  });

  // Against the target branch the first entry's bump hides the missing one.
  expect(changed(main, second)).toEqual([]);
  expect(changed(first, second)).toEqual([
    expect.stringContaining("test-a: parser version 2 must exceed base 2"),
  ]);

  // This guard runs before dependencies are installed, so the workflow is
  // read with plain property lookups rather than a schema library.
  const field = (value: unknown, key: string): unknown =>
    typeof value === "object" && value !== null
      ? Reflect.get(value, key)
      : undefined;
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(
      path.join(import.meta.dirname, "../.github/workflows/ci.yml"),
      "utf-8",
    ),
  );
  // The plan's entry base is the entry ahead in a merge group and empty
  // elsewhere (scripts/ci-completed-depth.test.ts runs the step).
  const previousEntryBase = [
    "$",
    "{{ needs.ci-plan.outputs.entry_base_sha",
    " || needs.ci-plan.outputs.target_base_sha }}",
  ].join("");
  for (const job of ["pr-heavy-gate", "ci-quick-checks"]) {
    const steps = field(field(field(workflow, "jobs"), job), "steps");
    const list: unknown[] = Array.isArray(steps) ? steps : [];
    const guard = list.find(
      (step) =>
        field(step, "name") ===
        "parser-version-guard: Check parser version guard",
    );
    expect(field(field(guard, "env"), "BASE_SHA"), job).toBe(previousEntryBase);
  }
});

test("layout, comments and types never demand a bump, but output changes do", () => {
  const base = fixture();
  const reformatted = fixture({
    parserSources: {
      A: "// Reads one record.\nexport const parseA = (): string =>\n  helper( )\n",
    },
  });
  const changedOutput = fixture({
    parserSources: {
      A: "export const parseA = (): string =>\n  helper() + '!'\n",
    },
  });

  expect(changed(base, reformatted)).toEqual([]);
  expect(changed(base, changedOutput)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

test("registered versions cannot decrease, including unchanged and exempted output", () => {
  const base = fixture({ versions: { A: 2 } });
  for (const parserSource of [
    "export const parseA = () => helper();\n",
    "export const parseA = () => 'changed';\n",
    "// parser-output-unchanged: refactor only\nexport const parseA = () => helper();\n",
  ]) {
    const head = fixture({
      versions: { A: 1 },
      parserSources: { A: parserSource },
    });
    expect(changed(base, head)).toEqual([
      `${replayA}: Removed replay declaration for test-a:2`,
      "test-a: parser version 1 must not be lower than base 2",
    ]);
  }
});

test("an accepted unchanged marker names every source it must prove, and a bump none", () => {
  const base = fixture();
  const marked = readParserVersionCheck({
    base,
    head: fixture({
      parserSources: {
        A: "// parser-output-unchanged: refactor only\nexport const parseA = () => String(helper());\n",
      },
    }),
  });
  expect(marked).toEqual({
    errors: [],
    unchangedClaims: ["test-a"],
    unprovableClaims: [],
  });
  // A marker on code that did not change claims nothing.
  expect(
    readParserVersionCheck({
      base,
      head: fixture({
        parserSources: {
          A: "// parser-output-unchanged: refactor only\nexport const parseA = () => helper();\n",
        },
      }),
    }).unchangedClaims,
  ).toEqual([]);

  // A marker on a shared helper speaks for each source reaching it.
  const shared = readParserVersionCheck({
    base,
    head: fixture({
      markerSource: "// parser-output-unchanged: helper refactor only\n",
      helperSource: "export const helper = () => 'changed';\n",
    }),
  });
  expect(shared).toEqual({
    errors: [],
    unchangedClaims: ["test-a", "test-b"],
    unprovableClaims: [],
  });

  // A bumped source owes no proof; its output may change.
  expect(
    readParserVersionCheck({
      base,
      head: fixture({
        versions: { A: 2 },
        parserSources: { A: "export const parseA = () => 'changed';\n" },
      }),
    }).unchangedClaims,
  ).toEqual([]);
});

test("an owner-scoped unchanged marker exempts only its registered source", () => {
  const base = fixture();
  const parserChanged = {
    markerSource:
      "// parser-output-unchanged: [test-a] A does not reach this shared change\n",
    helperSource: "export const helper = () => 'changed';\n",
  };
  expect(changed(base, fixture(parserChanged))).toEqual([
    expect.stringContaining("test-b: parser version 1 must exceed base 1"),
  ]);

  const unknownOwner = fixture({
    markerSource:
      "// parser-output-unchanged: [not-registered] no source owns this marker\n",
    helperSource: "export const helper = () => 'changed';\n",
  });
  expect(
    changed(base, unknownOwner).map((message) => message.split(":")[0]),
  ).toEqual(["test-a", "test-b"]);

  const malformedOwner = fixture({
    markerSource:
      "// parser-output-unchanged: [test_a] malformed owner syntax must not become global\n",
    helperSource: "export const helper = () => 'changed';\n",
  });
  expect(
    changed(base, malformedOwner).map((message) => message.split(":")[0]),
  ).toEqual(["test-a", "test-b"]);
});

test("adapter case-law helpers are owned without unrelated dependency fan-out", () => {
  const helper = "apps/api/src/lib/case-law/court.ts";
  const nestedHelper = "apps/api/src/lib/case-law/court-name.ts";
  const logger = "apps/api/src/lib/logger.ts";
  const base = fixture();
  const head = fixture();
  const bumped = fixture({ versions: { A: 2 } });
  for (const tree of [base, head, bumped]) {
    const adapter = `${ADAPTERS}adapter-a.ts`;
    tree.set(
      adapter,
      [
        'import { court } from "@/api/lib/case-law/court";',
        tree.get(adapter),
        "export const assemble = () => court();",
      ].join("\n"),
    );
    tree.set(
      helper,
      [
        'import { courtName } from "./court-name";',
        'import { log } from "../logger";',
        "export const court = () => { log(); return courtName(); };",
      ].join("\n"),
    );
    tree.set(nestedHelper, "export const courtName = () => 'base';");
    tree.set(logger, "export const log = () => {};");
  }
  for (const file of [helper, nestedHelper]) {
    const edited = new Map(head);
    const editedBumped = new Map(bumped);
    const source = `${base.get(file) ?? ""}\nexport const output = 'changed';`;
    edited.set(file, source);
    editedBumped.set(file, source);
    expect(changed(base, edited)).toEqual([
      expect.stringContaining("test-a: parser version 1 must exceed base 1"),
    ]);
    expect(changed(base, editedBumped)).toEqual([]);
  }
  head.set(logger, "export const log = () => 'changed';");
  expect(changed(base, head)).toEqual([]);
});

test("search-only case-law modules do not count as parser inputs", () => {
  const searchIndex = "apps/api/src/lib/case-law/provision-search-index.ts";
  const base = fixture({ adapters: ["A"] });
  const head = fixture({ adapters: ["A"] });
  for (const tree of [base, head]) {
    const adapter = `${ADAPTERS}adapter-a.ts`;
    tree.set(
      adapter,
      [
        'import { indexName } from "@/api/lib/case-law/provision-search-index";',
        tree.get(adapter),
        "export const searchIndexName = indexName;",
      ].join("\n"),
    );
    tree.set(searchIndex, 'export const indexName = "base";');
  }
  head.set(searchIndex, 'export const indexName = "changed";');

  expect(changed(base, head)).toEqual([]);
});

test("a shared helper change fans out to every importing adapter", () => {
  const base = fixture();
  const oneVersionBumped = fixture({
    versions: { A: 2 },
    helperSource: "export const helper = () => 'changed';\n",
  });
  const bothVersionsBumped = fixture({
    versions: { A: 2, B: 2 },
    helperSource: "export const helper = () => 'changed';\n",
  });

  expect(changed(base, oneVersionBumped)).toEqual([
    expect.stringContaining("test-b: parser version 1 must exceed base 1"),
  ]);
  expect(changed(base, bothVersionsBumped)).toEqual([]);
});

test("a change confined to an output boundary needs no version bump", () => {
  const base = fixture();
  const head = fixture();
  for (const tree of [base, head]) {
    tree.set(
      `${PARSERS}parser-a.ts`,
      'import { logger } from "@/api/lib/observability/logger";\nexport const parseA = () => { logger.info(); return "same"; };',
    );
  }
  head.set(LOGGER, "export const logger = { info: () => 'changed' };");

  expect(changed(base, head)).toEqual([]);
});

test("an output module reached only through a boundary is not owned", () => {
  const base = fixture();
  const head = fixture();
  const hidden = "apps/api/src/lib/output-hidden-by-logger.ts";
  for (const tree of [base, head]) {
    tree.set(
      `${PARSERS}parser-a.ts`,
      'import { logger } from "@/api/lib/observability/logger";\nexport const parseA = () => { logger.info(); return "same"; };',
    );
    tree.set(
      LOGGER,
      'import { hidden } from "../output-hidden-by-logger";\nexport const logger = { info: () => hidden };',
    );
    tree.set(hidden, "export const hidden = 'base';");
  }
  head.set(hidden, "export const hidden = 'changed';");

  expect(changed(base, head)).toEqual([]);
});

test("a stale output boundary fails", () => {
  const base = fixture();
  const head = fixture();
  head.delete(LOGGER);

  expect(changed(base, head)).toContain(
    `Parser output boundary does not exist in head tree: ${LOGGER}`,
  );
});

test("output boundaries cannot lie in any output-shaping root", () => {
  const roots = [
    `${ADAPTERS}boundary.ts`,
    `${LEGISLATION_ADAPTERS}boundary.ts`,
    `${PARSERS}boundary.ts`,
    "apps/api/src/lib/legal-search/parsers/boundary.ts",
    "apps/api/src/lib/case-law/boundary.ts",
    "packages/legal-ast/boundary.ts",
    "packages/text-normalize/boundary.ts",
    "packages/sha256/boundary.ts",
    "packages/case-law-ingestion-core/src/ingestion-constants.ts",
    PARSER_REGISTRY_OUTPUT,
    `${PARSER_ENTRY_DIRECTORY}a.json`,
  ];
  for (const boundary of roots) {
    const base = fixture();
    const head = fixture();
    base.set(boundary, "export {};\n");
    head.set(boundary, "export {};\n");

    expect(
      checkParserVersions({
        base,
        head,
        boundaries: [{ path: boundary, reason: "invalid test boundary" }],
      }),
    ).toContain(
      `Parser output boundary lies in an output-shaping root: ${boundary}`,
    );
  }
});

test("an output module also reachable without a boundary still needs a bump", () => {
  const base = fixture();
  const head = fixture();
  for (const tree of [base, head]) {
    tree.set(
      `${PARSERS}parser-a.ts`,
      [
        'import { logger } from "@/api/lib/observability/logger";',
        'import { helper } from "./shared-helper";',
        "export const parseA = () => { logger.info(); return helper(); };",
      ].join("\n"),
    );
    tree.set(
      LOGGER,
      [
        'import { helper } from "@/api/handlers/case-law/ingestion/parsers/shared-helper";',
        'import { hidden } from "../output-hidden-by-logger";',
        "export const logger = { info: () => helper() + hidden };",
      ].join("\n"),
    );
    tree.set(
      "apps/api/src/lib/output-hidden-by-logger.ts",
      "export const hidden = 'base';",
    );
  }
  head.set(
    `${PARSERS}shared-helper.ts`,
    "export const helper = () => 'changed';\n",
  );

  expect(changed(base, head)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
    expect.stringContaining("test-b: parser version 1 must exceed base 1"),
  ]);

  head.set(
    `${PARSERS}shared-helper.ts`,
    "export const helper = () => 'base';\n",
  );
  head.set(
    "apps/api/src/lib/output-hidden-by-logger.ts",
    "export const hidden = 'changed';",
  );
  expect(changed(base, head)).toEqual([]);
});

test("a newly added marker exempts only its changed file", () => {
  const base = fixture();
  const head = fixture({
    parserSources: {
      A: "// parser-output-unchanged: parser refactor only\nexport const parseA = () => helper();\n",
    },
  });

  expect(changed(base, head)).toEqual([]);
});

test("an old marker cannot exempt a later edit to the same file", () => {
  const base = fixture({
    parserSources: {
      A: "// parser-output-unchanged: earlier refactor\nexport const parseA = () => helper();\n",
    },
  });
  const head = fixture({
    parserSources: {
      A: "// parser-output-unchanged: earlier refactor\nexport const parseA = () => 'new behavior';\n",
    },
  });

  expect(changed(base, head)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

test("a marker in another changed file does not exempt an unmarked parser change", () => {
  const base = fixture();
  const head = fixture({
    parserSources: { A: "export const parseA = () => 'changed';\n" },
    markerSource: "// parser-output-unchanged: helper refactor only\n",
    helperSource: "export const helper = () => 'changed';\n",
  });

  expect(changed(base, head)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("test-a: parser version 1 must exceed base 1"),
    ]),
  );
});

const deletedFacade = (facadeSource: string) => {
  const base = fixture();
  const facade = `${PARSERS}facade.ts`;
  const parser = `${PARSERS}parser-a.ts`;
  base.set(facade, facadeSource);
  base.set(
    parser,
    'import { helper } from "./facade";\nexport const parseA = () => helper();\n',
  );
  const head = new Map(base);
  head.delete(facade);
  head.set(
    parser,
    "// parser-output-unchanged: imports helper directly from its owner\n" +
      'import { helper } from "./shared-helper";\nexport const parseA = () => helper();\n',
  );
  return { base, head, facade, parser };
};

const movedHelper = ({
  changedOutput = false,
  keepCounterpart = true,
} = {}) => {
  const base = fixture({ adapters: ["A"] });
  const head = new Map(base);
  const original = `${PARSERS}shared-helper.ts`;
  const destination = `${PARSERS}moved-helper.ts`;
  head.delete(original);
  if (keepCounterpart) {
    head.set(
      destination,
      changedOutput
        ? "export const helper = () => 'changed';\n"
        : `${base.get(original) ?? ""}// parser-output-unchanged: file moved without output changes\n`,
    );
  }
  head.set(
    `${PARSERS}parser-a.ts`,
    [
      ...(keepCounterpart
        ? ["// parser-output-unchanged: helper moved without output changes"]
        : []),
      keepCounterpart
        ? 'import { helper } from "./moved-helper";'
        : "const helper = () => 'base';",
      "export const parseA = () => helper();",
    ].join("\n"),
  );
  return { base, head };
};

test("verbatim parser source moves do not require a version bump", () => {
  const { base, head } = movedHelper();
  expect(changed(base, head)).toEqual([]);
});

test("moving non-code assets does not enter parser-source move detection", () => {
  const base = fixture({ adapters: ["A"] });
  const head = new Map(base);
  const assets = new Map([
    [`${PARSERS}assets/manifest.json`, '{"schema":"v1"}\n'],
    [
      `${PARSERS}assets/frame.html`,
      '<!doctype html><html><head><meta charset="utf-8"></head></html>\n',
    ],
  ]);
  for (const [original, source] of assets) {
    const destination = original.replace("/assets/", "/assets-v2/");
    base.set(original, source);
    head.delete(original);
    head.set(destination, source);
  }

  expect(changed(base, head)).toEqual([]);
});

test("verbatim parser source moves require equivalent resolved dependencies", () => {
  const base = fixture({ adapters: ["A"] });
  const originalDirectory = `${PARSERS}original`;
  const destinationDirectory = `${PARSERS}destination`;
  const helperSource =
    'import { dependency } from "./dependency";\nexport const helper = () => dependency();\n';
  base.set(`${originalDirectory}/helper.ts`, helperSource);
  base.set(
    `${originalDirectory}/dependency.ts`,
    "export const dependency = () => 'base';\n",
  );
  base.set(
    `${destinationDirectory}/dependency.ts`,
    "export const dependency = () => 'different';\n",
  );
  base.set(
    `${PARSERS}parser-a.ts`,
    'import { helper } from "./original/helper";\nexport const parseA = () => helper();\n',
  );
  const head = new Map(base);
  head.delete(`${originalDirectory}/helper.ts`);
  head.set(`${destinationDirectory}/helper.ts`, helperSource);
  head.set(
    `${PARSERS}parser-a.ts`,
    '// parser-output-unchanged: helper moved\nimport { helper } from "./destination/helper";\nexport const parseA = () => helper();\n',
  );

  expect(changed(base, head)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

test("verbatim moves of location-dependent parser sources still require a version bump", () => {
  const base = fixture({ adapters: ["A"] });
  const helperSource = "export const helper = () => import.meta.url;\n";
  base.set(`${PARSERS}original/helper.ts`, helperSource);
  base.set(
    `${PARSERS}parser-a.ts`,
    'import { helper } from "./original/helper";\nexport const parseA = () => helper();\n',
  );
  const head = new Map(base);
  head.delete(`${PARSERS}original/helper.ts`);
  head.set(`${PARSERS}destination/helper.ts`, helperSource);
  head.set(
    `${PARSERS}parser-a.ts`,
    '// parser-output-unchanged: helper moved\nimport { helper } from "./destination/helper";\nexport const parseA = () => helper();\n',
  );

  expect(changed(base, head)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

test("verbatim moves that swap dependency bindings still require a version bump", () => {
  const base = fixture({ adapters: ["A"] });
  const helperSource =
    'import { value as a } from "./a";\nimport { value as b } from "./b";\nexport const helper = () => a() + b();\n';
  const aSource = "export const value = () => 'a';\n";
  const bSource = "export const value = () => 'b';\n";
  base.set(`${PARSERS}original/helper.ts`, helperSource);
  base.set(`${PARSERS}original/a.ts`, aSource);
  base.set(`${PARSERS}original/b.ts`, bSource);
  base.set(
    `${PARSERS}parser-a.ts`,
    'import { helper } from "./original/helper";\nexport const parseA = () => helper();\n',
  );
  const head = new Map(base);
  for (const name of ["helper", "a", "b"]) {
    head.delete(`${PARSERS}original/${name}.ts`);
  }
  head.set(`${PARSERS}destination/helper.ts`, helperSource);
  head.set(`${PARSERS}destination/a.ts`, bSource);
  head.set(`${PARSERS}destination/b.ts`, aSource);
  head.set(
    `${PARSERS}parser-a.ts`,
    '// parser-output-unchanged: helper moved\nimport { helper } from "./destination/helper";\nexport const parseA = () => helper();\n',
  );

  expect(changed(base, head)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

test("a verbatim parser folder move preserves moved dependencies", () => {
  const base = fixture({ adapters: ["A"] });
  const head = new Map(base);
  const originalDirectory = `${PARSERS}original`;
  const destinationDirectory = `${PARSERS}destination`;
  const movedFiles = new Map([
    [
      "helper.ts",
      'import { dependency } from "./dependency";\nexport const helper = () => dependency();\n',
    ],
    ["dependency.ts", "export const dependency = () => 'base';\n"],
  ]);
  for (const [file, source] of movedFiles) {
    base.set(`${originalDirectory}/${file}`, source);
    head.set(`${destinationDirectory}/${file}`, source);
  }
  base.set(
    `${PARSERS}parser-a.ts`,
    'import { helper } from "./original/helper";\nexport const parseA = () => helper();\n',
  );
  head.delete(`${originalDirectory}/helper.ts`);
  head.delete(`${originalDirectory}/dependency.ts`);
  head.set(
    `${PARSERS}parser-a.ts`,
    '// parser-output-unchanged: helper folder moved\nimport { helper } from "./destination/helper";\nexport const parseA = () => helper();\n',
  );

  expect(changed(base, head)).toEqual([]);
});

test("parser source moves with logic changes still require a version bump", () => {
  const { base, head } = movedHelper({ changedOutput: true });
  expect(changed(base, head)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

test("parser source deletions without a counterpart still require a version bump", () => {
  const { base, head } = movedHelper({ keepCounterpart: false });
  expect(changed(base, head)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

const deletedWorkspaceDependency = (marker = "") => {
  const base = fixture({ adapters: ["A"] });
  const parser = `${PARSERS}parser-a.ts`;
  base.set(
    "packages/dependency/package.json",
    JSON.stringify({ exports: "./src/index.ts" }),
  );
  base.set(
    "packages/dependency/src/index.ts",
    "export const dependency = () => 'base';\n",
  );
  base.set(
    parser,
    'import { dependency } from "@stll/dependency";\nimport { helper } from "./shared-helper";\nexport const parseA = () => dependency() + helper();\n',
  );
  const head = new Map(base);
  head.delete("packages/dependency/package.json");
  head.delete("packages/dependency/src/index.ts");
  head.set(
    parser,
    `${marker}import { dependency } from "@stll/dependency";\nimport { helper } from "./shared-helper";\nexport const parseA = () => dependency() + helper();\n`,
  );
  return { base, head, parser };
};

test("an owner-level marker exempts a deleted parser dependency", () => {
  const { base, head } = deletedWorkspaceDependency(
    "// parser-output-unchanged: [test-a] dependency now resolves to the equivalent published package\n",
  );
  expect(changed(base, head)).toEqual([]);
  // The waived package files are a claim its fixtures must prove.
  expect(readParserVersionCheck({ base, head }).unchangedClaims).toEqual([
    "test-a",
  ]);
});

test("a deleted parser dependency without an owner-level marker requires a version bump", () => {
  const { base, head } = deletedWorkspaceDependency();
  expect(changed(base, head)).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

test("an owner-level marker does not exempt another modified parser dependency", () => {
  const { base, head } = deletedWorkspaceDependency(
    "// parser-output-unchanged: [test-a] dependency now resolves to the equivalent published package\n",
  );
  head.set(
    `${PARSERS}shared-helper.ts`,
    "export const helper = () => 'changed';\n",
  );
  expect(changed(base, head)).toEqual([
    expect.stringContaining(`${PARSERS}shared-helper.ts`),
  ]);
});

test("an owner-level marker does not exempt another deleted parser dependency", () => {
  const marker =
    "// parser-output-unchanged: [test-a] dependency now resolves to the equivalent published package\n";
  const { base, head, parser } = deletedWorkspaceDependency(marker);
  head.delete(`${PARSERS}shared-helper.ts`);
  head.set(
    parser,
    `${marker}import { dependency } from "@stll/dependency";\nexport const parseA = () => dependency() + "base";\n`,
  );
  expect(changed(base, head)).toEqual([
    expect.stringContaining(`${PARSERS}shared-helper.ts`),
  ]);
});

test("an owner-level marker does not exempt a removed package the parser no longer imports", () => {
  const { base, head, parser } = deletedWorkspaceDependency();
  head.set(
    parser,
    '// parser-output-unchanged: [test-a] dependency now resolves to the equivalent published package\nimport { helper } from "./shared-helper";\nexport const parseA = () => helper();\n',
  );
  expect(changed(base, head)).toEqual([
    expect.stringContaining("packages/dependency/src/index.ts"),
  ]);
});

test("deleted modules containing only reexports need no parser version bump", () => {
  for (const source of [
    'export { helper } from "./shared-helper";\n',
    '// facade\nexport { helper as helper } from "./shared-helper";\n',
    '/* types too */\nexport type { Helper } from "./shared-helper";\nexport { helper } from "./shared-helper";\n',
    'export * from "./shared-helper";\n',
    'export type * from "./shared-helper";\nexport { helper } from "./shared-helper";\n',
    'export /* const local = 1 */ { helper } /* comment */ from "./shared-helper";\n',
    'export { type Helper, helper, } from "./shared-helper";\n',
    'export type { Helper as Renamed } from "./shared-helper";\nexport { helper } from "./shared-helper";\n',

    'export {\n helper,\n} from "./shared-helper"\n\n// trailing comment\n',
  ]) {
    const { base, head } = deletedFacade(source);
    expect(changed(base, head)).toEqual([]);
  }
});

test("deleted reexport modules with any local code still need a bump", () => {
  for (const localCode of [
    "export const local = 1;",
    "const local = 1;",
    "type Local = string;",
    "export type Local = string;",
    "declare const local: string;",
    "const unused = '/* export */';",
    "export default 1;",

    "interface Local { value: string }",
    'import "./shared-helper";',
    "export { helper };",
    'void "export * from ./shared-helper";',
  ]) {
    const { base, head, facade } = deletedFacade(
      `export { helper } from "./shared-helper";\n${localCode}\n`,
    );
    head.set(
      `${PARSERS}parser-a.ts`,
      'import { helper } from "./shared-helper";\nexport const parseA = () => helper();\n',
    );
    expect(changed(base, head)).toEqual([expect.stringContaining(facade)]);
  }
});

test("deleting a reexport module cannot exempt another unmarked parser change", () => {
  const { base, head, parser } = deletedFacade(
    'export { helper } from "./shared-helper";\n',
  );
  head.set(
    parser,
    'import { helper } from "./shared-helper";\nexport const parseA = () => helper();\n',
  );
  expect(changed(base, head)).toEqual([
    `test-a: parser version 1 must exceed base 1; changed: ${parser}`,
  ]);
});

test("registry additions are discovered automatically and still require versions", () => {
  const withoutC = fixture();
  const addedC = fixture({ adapters: ["A", "B", "C"] });
  const base = fixture({ adapters: ["A", "B", "C"] });
  const changedC = fixture({
    adapters: ["A", "B", "C"],
    parserSources: { C: "export const parseC = () => 'changed';\n" },
  });
  const bumpedC = fixture({
    adapters: ["A", "B", "C"],
    versions: { C: 2 },
    parserSources: { C: "export const parseC = () => 'changed';\n" },
  });

  expect(changed(withoutC, addedC)).toEqual([]);
  expect(changed(base, changedC)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("test-c: parser version 1 must exceed base 1"),
    ]),
  );
  expect(changed(base, bumpedC)).toEqual([]);
  expect(changed(base, fixture({ missingVersion: "A" }))).toEqual(
    expect.arrayContaining([
      expect.stringContaining(
        'Registry entry "test-a" has no resolvable adapter or parser version',
      ),
    ]),
  );
});

test("bare imported version constants remain supported", () => {
  const base = fixture({ bareVersion: true });
  const head = fixture({
    bareVersion: true,
    versions: { A: 2 },
    parserSources: { A: "export const parseA = () => 'changed';\n" },
  });

  expect(changed(base, head)).toEqual([]);
});

test("independent parser entries enforce the current version floor", () => {
  const base = fixture({ entryLayout: true, versions: { A: 3 } });
  const lowered = fixture({ entryLayout: true, versions: { A: 2 } });

  expect(changed(base, lowered)).toEqual([
    `${replayA}: Removed replay declaration for test-a:3`,
    expect.stringContaining(
      "test-a: parser version 2 must not be lower than base 3",
    ),
  ]);
});

test("independent parser entries accept the matching parser bump", () => {
  const base = fixture({ entryLayout: true });
  const head = fixture({
    entryLayout: true,
    versions: { A: 2 },
    parserSources: { A: "export const parseA = () => 'changed';\n" },
  });

  expect(changed(base, head)).toEqual([]);
});

test("an unrelated entry version change does not add a parser bump requirement", () => {
  const base = fixture({ entryLayout: true });
  const head = fixture({
    entryLayout: true,
    versions: { A: 2, B: 2 },
    parserSources: { A: "export const parseA = () => 'changed';\n" },
  });

  expect(changed(base, head)).toEqual([]);
});

test("duplicate source keys in the committed index fail static resolution", () => {
  const base = fixture({ entryLayout: true });
  const head = fixture({ entryLayout: true });
  head.set(
    PARSER_REGISTRY_OUTPUT,
    (head.get(PARSER_REGISTRY_OUTPUT) ?? "").replace(
      'B: "test-b"',
      'B: "test-a"',
    ),
  );

  expect(changed(base, head)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("Cannot statically read ADAPTER_REGISTRY"),
    ]),
  );
});

test("entry additions and version changes do not hide shared parser helper changes", () => {
  const base = fixture({ entryLayout: true });
  const head = fixture({
    entryLayout: true,
    adapters: ["A", "B", "C"],
    versions: { B: 2 },
  });
  head.set(
    `${PARSERS}shared-helper.ts`,
    "export const helper = () => 'changed';\n",
  );

  expect(changed(base, head)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("test-a: parser version 1 must exceed base 1"),
    ]),
  );
});

test("parser entry files cannot be declared as output boundaries", () => {
  const base = fixture({ entryLayout: true });
  const head = fixture({ entryLayout: true });
  const entry = `${PARSER_ENTRY_DIRECTORY}a.json`;
  base.set(entry, "{}");
  head.set(entry, "{}");

  expect(
    checkParserVersions({
      base,
      head,
      boundaries: [{ path: entry, reason: "invalid parser entry boundary" }],
    }),
  ).toContain(
    `Parser output boundary lies in an output-shaping root: ${entry}`,
  );
});

test("adapter-local output changes require a bump", () => {
  const base = fixture();
  const head = fixture();
  const adapter = `${ADAPTERS}adapter-a.ts`;
  head.set(
    adapter,
    `${head.get(adapter) ?? ""}\nexport const assemble = () => 'changed output';\n`,
  );
  expect(changed(base, head)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("test-a: parser version 1 must exceed base 1"),
    ]),
  );
});

test("unresolved repository dependencies fail closed", () => {
  const base = fixture();
  const head = fixture();
  head.set(
    `${PARSERS}parser-a.ts`,
    'import { missing } from "./missing-parser"; export const parseA = () => missing();',
  );
  expect(changed(base, head)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("Unresolved repository import ./missing-parser"),
    ]),
  );
});

test("version-only edits do not force unrelated bumps through a shared constants import", () => {
  const base = fixture();
  const head = fixture({ versions: { A: 2 } });
  for (const tree of [base, head]) {
    tree.set(
      `${PARSERS}shared-helper.ts`,
      'import { ADAPTER_KEYS } from "../ingestion-constants"; export const helper = () => ADAPTER_KEYS.A;',
    );
  }
  expect(changed(base, head)).toEqual([]);
});

test("versions an imported module declares for its own records do not count as the source's", () => {
  // Adapter A imports adapter B and a collection helper; each stamps its own
  // records with a version that differs from A's.
  const withImports = (tree: Map<string, string>) => {
    const adapterA = `${ADAPTERS}adapter-a.ts`;
    tree.set(
      adapterA,
      [
        'import { AdapterB } from "./adapter-b";',
        'import { enrich } from "./collections";',
        tree.get(adapterA),
      ].join("\n"),
    );
    tree.set(
      `${ADAPTERS}collections.ts`,
      [
        "export const COLLECTION_PARSER_VERSION = 9;",
        "export const enrich = () => ({ parserVersion: COLLECTION_PARSER_VERSION });",
      ].join("\n"),
    );
    return tree;
  };
  const parserSources = { A: "export const parseA = () => 'changed';\n" };
  const base = withImports(fixture({ versions: { B: 5 } }));

  expect(
    changed(
      base,
      withImports(fixture({ versions: { A: 2, B: 5 }, parserSources })),
    ),
  ).toEqual([]);
  expect(
    changed(base, withImports(fixture({ versions: { B: 5 }, parserSources }))),
  ).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
  ]);
});

const PDF_PATCH = "patches/pdf-reader@1.0.0.patch";

/** The fixture with `pdf-reader` patched and read by adapter A's parser only. */
const withPatchedReader = (
  tree: Map<string, string>,
  patch: string,
  manifestPatch = PDF_PATCH,
): Map<string, string> => {
  tree.set(
    "package.json",
    JSON.stringify({
      patchedDependencies: { "pdf-reader@1.0.0": manifestPatch },
    }),
  );
  tree.set(PDF_PATCH, patch);
  const parserA = `${PARSERS}parser-a.ts`;
  tree.set(
    parserA,
    ['import { read } from "pdf-reader";', tree.get(parserA), "read();"].join(
      "\n",
    ),
  );
  return tree;
};

test("a dependency patch change demands a bump of every parser importing the package", () => {
  const base = withPatchedReader(fixture(), "git-blob:old");

  expect(changed(base, withPatchedReader(fixture(), "git-blob:new"))).toEqual([
    "test-a: parser version 1 must exceed base 1; changed: patches/pdf-reader@1.0.0.patch (patches pdf-reader)",
  ]);
  expect(
    changed(
      base,
      withPatchedReader(fixture({ versions: { A: 2 } }), "git-blob:new"),
    ),
  ).toEqual([]);
  // A parser-output-unchanged marker cannot waive a patch.
  expect(
    changed(
      base,
      withPatchedReader(
        fixture({ markerSource: "// parser-output-unchanged: [test-a] no.\n" }),
        "git-blob:new",
      ),
    ),
  ).toEqual([expect.stringContaining("test-a: parser version 1 must exceed")]);
});

const declarationPatch = (...files: string[]): string =>
  files
    .map((file) =>
      [
        `diff --git a/${file} b/${file}`,
        `--- a/${file}`,
        `+++ b/${file}`,
        "@@ -1 +1 @@",
        "-interface Shape {}",
        "+export interface Shape {}",
      ].join("\n"),
    )
    .join("\n");

test("a patch editing type declarations only never demands a bump", () => {
  const unpatched = fixture();
  const parserA = `${PARSERS}parser-a.ts`;
  unpatched.set(
    parserA,
    [
      'import { read } from "pdf-reader";',
      unpatched.get(parserA),
      "read();",
    ].join("\n"),
  );

  expect(
    changed(
      unpatched,
      withPatchedReader(
        fixture(),
        declarationPatch("dist/index.d.mts", "dist/index.d.cts", "lib/a.d.ts"),
      ),
    ),
  ).toEqual([]);
  // Any runtime file in the patch counts, as does a patch without headers.
  expect(
    changed(
      unpatched,
      withPatchedReader(
        fixture(),
        declarationPatch("dist/index.d.mts", "dist/index.mjs"),
      ),
    ),
  ).toEqual([expect.stringContaining("test-a: parser version 1 must exceed")]);
  expect(
    changed(unpatched, withPatchedReader(fixture(), "git-blob:new")),
  ).toEqual([expect.stringContaining("test-a: parser version 1 must exceed")]);
  // Turning a runtime patch into a declaration-only one drops runtime code.
  expect(
    changed(
      withPatchedReader(fixture(), "git-blob:old"),
      withPatchedReader(fixture(), declarationPatch("dist/index.d.mts")),
    ),
  ).toEqual([expect.stringContaining("test-a: parser version 1 must exceed")]);
});

test("patchEditsOnlyDeclarations reads every target of the patch", () => {
  expect(
    patchEditsOnlyDeclarations(declarationPatch("a.d.ts", "b.d.cts")),
  ).toBe(true);
  expect(patchEditsOnlyDeclarations(declarationPatch("a.d.ts", "b.ts"))).toBe(
    false,
  );
  expect(patchEditsOnlyDeclarations("")).toBe(false);
  const typesOnly = declarationPatch("dist/index.d.mts");
  // A runtime file behind a header the strict form cannot read still counts.
  for (const hidden of [
    "diff --git a/dist/my file.js b/dist/my file.js",
    'diff --git "a/dist/a\\tb.js" "b/dist/a\\tb.js"',
    "diff --git a/dist/index.js b/dist/index.js\r",
    "--- a/dist/index.js\n+++ b/dist/index.js",
  ]) {
    expect(patchEditsOnlyDeclarations(`${typesOnly}\n${hidden}`)).toBe(false);
  }
  expect(
    patchEditsOnlyDeclarations(
      "diff --git a/a.d.ts b/a.d.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.d.ts",
    ),
  ).toBe(true);
});

test("a patched dependency the tree does not hold fails closed", () => {
  const base = withPatchedReader(fixture(), "git-blob:old");

  expect(
    changed(
      base,
      withPatchedReader(fixture(), "git-blob:old", "patches/missing.patch"),
    ),
  ).toEqual([
    "package.json patchedDependencies entry pdf-reader@1.0.0 names no package and patch file the tree holds",
    // Unread, the patch counts as changed for the parser importing it.
    "test-a: parser version 1 must exceed base 1; changed: patches/pdf-reader@1.0.0.patch (patches pdf-reader)",
  ]);
});

type PatchedImportOptions = {
  entry: string;
  patch: string;
  importLine: string;
};

/** The fixture with one patched package entry, read by adapter A's parser through `importLine`. */
const withPatchedImport = (
  tree: Map<string, string>,
  { entry, patch, importLine }: PatchedImportOptions,
): Map<string, string> => {
  const file = `patches/${entry.replace("/", "%2F")}.patch`;
  tree.set(
    "package.json",
    JSON.stringify({ patchedDependencies: { [entry]: file } }),
  );
  tree.set(file, patch);
  const parserA = `${PARSERS}parser-a.ts`;
  tree.set(parserA, [importLine, tree.get(parserA), "use();"].join("\n"));
  return tree;
};

const READER_BOUNDARY = [
  { specifier: "pdf-reader", reason: "fixture: output-independent entry" },
];

test("a patch change behind a package boundary needs no bump", () => {
  const reader = (patch: string) =>
    withPatchedImport(fixture(), {
      entry: "pdf-reader@1.0.0",
      patch,
      importLine: 'import { use } from "pdf-reader";',
    });

  expect(
    checkParserVersions({
      base: reader("git-blob:old"),
      head: reader("git-blob:new"),
      packageBoundaries: READER_BOUNDARY,
    }),
  ).toEqual([]);
});

test("an unlisted package or another subpath of a listed one still needs a bump", () => {
  for (const [importLine, packageBoundaries] of [
    ['import { use } from "pdf-reader/native";', READER_BOUNDARY],
    [
      'import { use } from "pdf-reader";',
      [{ specifier: "other-reader", reason: "fixture: unrelated entry" }],
    ],
  ] as const) {
    const reader = (patch: string) =>
      withPatchedImport(fixture(), {
        entry: "pdf-reader@1.0.0",
        patch,
        importLine,
      });

    expect(
      checkParserVersions({
        base: reader("git-blob:old"),
        head: reader("git-blob:new"),
        packageBoundaries,
      }),
    ).toEqual([
      "test-a: parser version 1 must exceed base 1; changed: patches/pdf-reader@1.0.0.patch (patches pdf-reader)",
    ]);
  }
});

test("a type-only reach of a patched package does not count", () => {
  for (const importLine of [
    'import type { Page } from "pdf-reader";\nconst use = (page?: Page) => page;',
    'import { type Page } from "pdf-reader";\nconst use = (page?: Page) => page;',
  ]) {
    const reader = (patch: string) =>
      withPatchedImport(fixture(), {
        entry: "pdf-reader@1.0.0",
        patch,
        importLine,
      });

    expect(
      checkParserVersions({
        base: reader("git-blob:old"),
        head: reader("git-blob:new"),
        packageBoundaries: [],
      }),
    ).toEqual([]);
  }
});

test("an ORM upgrade that re-targets its patch needs no bump unless a driver entry is reached", () => {
  const orm = (version: string, importLine: string) =>
    withPatchedImport(fixture(), {
      entry: `drizzle-orm@${version}`,
      patch: `git-blob:${version}`,
      importLine,
    });
  const schemaOnly = [
    'import { sql } from "drizzle-orm";',
    'import { varchar } from "drizzle-orm/pg-core";',
    "const use = () => [sql, varchar];",
  ].join("\n");
  const withDriver = [
    'import { drizzle } from "drizzle-orm/bun-sql/postgres";',
    "const use = () => drizzle;",
  ].join("\n");

  expect(
    changed(orm("1.0.0-rc.5", schemaOnly), orm("1.0.0-rc.6", schemaOnly)),
  ).toEqual([]);
  expect(
    changed(orm("1.0.0-rc.5", withDriver), orm("1.0.0-rc.6", withDriver)),
  ).toEqual([
    "test-a: parser version 1 must exceed base 1; changed: patches/drizzle-orm@1.0.0-rc.6.patch (patches drizzle-orm)",
  ]);
});

test("package boundaries must be reasoned bare npm specifiers", () => {
  expect(
    checkParserVersions({
      base: fixture(),
      head: fixture(),
      packageBoundaries: [
        { specifier: "./local", reason: "fixture" },
        { specifier: "node:fs", reason: "fixture" },
        { specifier: "pdf-reader", reason: " " },
        { specifier: "pdf-reader", reason: "fixture" },
      ],
    }),
  ).toEqual([
    "Parser package boundary is not a bare npm specifier: ./local",
    "Parser package boundary is not a bare npm specifier: node:fs",
    "Parser package boundary pdf-reader needs a reason",
    "Duplicate parser package boundary: pdf-reader",
  ]);
});

test("a version an imported module stamps on its own records is checked like an adapter's", () => {
  const withCollections = (
    tree: Map<string, string>,
    {
      version = 9,
      body = "'base'",
      patch = "git-blob:old",
      name = "COLLECTION_PARSER_VERSION",
      duplicateName,
      consumer = "A",
    }: {
      version?: number;
      body?: string;
      patch?: string;
      name?: string;
      duplicateName?: string;
      consumer?: "A" | "B";
    } = {},
  ) => {
    for (const key of ["A", "B"] as const) {
      const adapter = `${ADAPTERS}adapter-${key.toLowerCase()}.ts`;
      const source = tree.get(adapter) ?? "";
      const withoutEnrichmentImport = source.replace(
        'import { enrich } from "./collections";\n',
        "",
      );
      tree.set(
        adapter,
        key === consumer
          ? `import { enrich } from "./collections";\n${withoutEnrichmentImport}`
          : withoutEnrichmentImport,
      );
    }
    tree.set(
      `${ADAPTERS}collections.ts`,
      [
        'import { read } from "pdf-reader";',
        `export const ${name} = ${version};`,
        `export const enrich = () => ({ parserVersion: ${name}, text: read(${body}) });`,
        ...(duplicateName === undefined
          ? []
          : [
              `export const ${duplicateName} = ${version};`,
              `export const enrichAgain = () => ({ parserVersion: ${duplicateName} });`,
            ]),
      ].join("\n"),
    );
    tree.set(
      "package.json",
      JSON.stringify({
        patchedDependencies: { "pdf-reader@1.0.0": PDF_PATCH },
      }),
    );
    tree.set(PDF_PATCH, patch);
    return tree;
  };
  const base = withCollections(fixture());
  const record =
    "COLLECTION_PARSER_VERSION in apps/api/src/handlers/case-law/ingestion/adapters/collections.ts";

  // The enrichment's own reading changed: its record version and the
  // importing adapter's both move.
  expect(
    changed(base, withCollections(fixture(), { body: "'changed'" })),
  ).toEqual([
    expect.stringContaining("test-a: parser version 1 must exceed base 1"),
    `${record}: parser version 9 must exceed base 9; changed: apps/api/src/handlers/case-law/ingestion/adapters/collections.ts`,
  ]);
  expect(
    changed(
      base,
      withCollections(fixture({ versions: { A: 2 } }), {
        body: "'changed'",
        version: 10,
      }),
    ),
  ).toEqual([]);
  // The package it reads with was patched.
  expect(
    changed(
      base,
      withCollections(fixture({ versions: { A: 2 } }), {
        patch: "git-blob:new",
      }),
    ),
  ).toEqual([
    `${record}: parser version 9 must exceed base 9; changed: patches/pdf-reader@1.0.0.patch (patches pdf-reader)`,
  ]);
  expect(changed(base, withCollections(fixture(), { version: 8 }))).toEqual([
    `${record}: parser version 8 must not be lower than base 9`,
  ]);

  // Renaming the declaration keeps the same stream identity. A parser bump
  // cannot waive the record version's independent output change.
  expect(
    changed(
      base,
      withCollections(fixture({ versions: { A: 2 } }), {
        body: "'changed'",
        name: "COLLECTION_OUTPUT_VERSION",
      }),
    ),
  ).toEqual([
    expect.stringContaining(
      "COLLECTION_OUTPUT_VERSION in apps/api/src/handlers/case-law/ingestion/adapters/collections.ts: parser version 9 must exceed base 9",
    ),
  ]);

  // A marker on the record stream is proven through a source carrying it
  // that kept its version; when its only consumer was bumped, nothing can.
  const collections = `${ADAPTERS}collections.ts`;
  const marked = (tree: Map<string, string>) =>
    new Map(tree).set(
      collections,
      `// parser-output-unchanged: refactor only\n${tree.get(collections) ?? ""}`,
    );
  const provable = readParserVersionCheck({
    base,
    head: marked(withCollections(fixture(), { body: "'changed'" })),
  });
  expect(provable).toEqual({
    errors: [],
    unchangedClaims: ["test-a"],
    unprovableClaims: [],
  });
  const unprovable = readParserVersionCheck({
    base,
    head: marked(
      withCollections(fixture({ versions: { A: 2 } }), { body: "'changed'" }),
    ),
  });
  expect(unprovable).toEqual({
    errors: [],
    unchangedClaims: [],
    unprovableClaims: [record],
  });

  // A source reaching only the marked helper does not carry the stream, so
  // it cannot prove it once the stream's own consumer was bumped.
  const readsHelper = (tree: Map<string, string>) =>
    new Map(tree).set(
      collections,
      `import { helper } from "../parsers/shared-helper";\nexport const viaHelper = () => helper();\n${tree.get(collections) ?? ""}`,
    );
  expect(
    readParserVersionCheck({
      base: readsHelper(base),
      head: readsHelper(
        withCollections(
          fixture({
            versions: { A: 2 },
            markerSource: "// parser-output-unchanged: helper refactor only\n",
            helperSource: "export const helper = () => 'changed';\n",
          }),
        ),
      ),
    }),
  ).toEqual({
    errors: [],
    unchangedClaims: ["test-b"],
    unprovableClaims: [record],
  });
  expect(
    changed(
      base,
      withCollections(fixture({ versions: { A: 2 } }), {
        body: "'changed'",
        name: "COLLECTION_OUTPUT_VERSION",
        version: 10,
      }),
    ),
  ).toEqual([]);

  // Moving the stamp to another consumer creates a different identity; the
  // missing base stream must be reported even when both parser owners bump.
  expect(
    changed(
      base,
      withCollections(fixture({ versions: { A: 2, B: 2 } }), {
        consumer: "B",
      }),
    ),
  ).toEqual([
    expect.stringContaining(
      "COLLECTION_PARSER_VERSION in apps/api/src/handlers/case-law/ingestion/adapters/collections.ts disappeared or changed its stamped-in modules",
    ),
  ]);
  expect(
    changed(
      base,
      withCollections(fixture(), {
        duplicateName: "COLLECTION_CACHE_VERSION",
      }),
    ),
  ).toEqual(
    expect.arrayContaining([
      expect.stringContaining(
        "Record version stream in apps/api/src/handlers/case-law/ingestion/adapters/collections.ts stamped by apps/api/src/handlers/case-law/ingestion/adapters/adapter-a.ts has multiple declarations",
      ),
    ]),
  );
});

test("the queue compares against its exact base while pull requests use the merge-base", () => {
  const commands: string[][] = [];
  const runGit = (args: string[]) => {
    commands.push(args);
    const ok = (output: string) =>
      ({ type: "ok", output: new TextEncoder().encode(output) }) as const;
    // "pr-merge" is GitHub's test merge of "pr-head"; "branch-merge" is a
    // branch head that merged main into itself; "pr-head" is no merge.
    if (args.includes("pr-head^2")) {
      return { type: "failed", detail: "not a merge" } as const;
    }
    if (args.includes("pr-merge^2")) {
      return ok("pr-head");
    }
    if (args.includes("branch-merge^2")) {
      return ok("main-tip");
    }
    return ok(args.at(0) === "rev-parse" ? "queue-base" : "fork-base");
  };
  const queue = comparisonBase({
    event: "merge_group",
    base: "queue-base",
    head: "queue-head",
    runGit,
  });
  const pullRequest = comparisonBase({
    event: "pull_request",
    base: "main-head",
    head: "pr-head",
    pullRequestHead: "pr-head",
    runGit,
  });
  // A stale event base must not pull later base commits into the comparison.
  const mergedPullRequest = comparisonBase({
    event: "pull_request",
    base: "stale-main",
    head: "pr-merge",
    pullRequestHead: "pr-head",
    runGit,
  });
  const branchMerge = comparisonBase({
    event: "pull_request",
    base: "main-head",
    head: "branch-merge",
    pullRequestHead: "branch-merge",
    runGit,
  });
  expect(commands).toEqual([
    ["rev-parse", "--verify", "queue-base^{commit}"],
    ["rev-parse", "--verify", "--quiet", "pr-head^2"],
    ["merge-base", "main-head", "pr-head"],
    ["rev-parse", "--verify", "--quiet", "pr-merge^2"],
    ["merge-base", "--is-ancestor", "stale-main", "pr-merge^1"],
    ["rev-parse", "--verify", "pr-merge^1^{commit}"],
    ["rev-parse", "--verify", "--quiet", "branch-merge^2"],
    ["merge-base", "main-head", "branch-merge"],
  ]);
  expect(queue.type).toBe("ok");
  expect(pullRequest.type).toBe("ok");
  expect(mergedPullRequest.type).toBe("ok");
  expect(branchMerge.type).toBe("ok");
  // Both PRs pass at their fork point; the second fails after the first bump
  // becomes the queue base, so it cannot publish another change at version 2.
  const second = fixture({
    versions: { A: 2 },
    parserSources: { A: "export const parseA = () => 'second fix';" },
  });
  expect(changed(fixture(), second)).toEqual([]);
  expect(changed(fixture({ versions: { A: 2 } }), second)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("test-a: parser version 2 must exceed base 2"),
    ]),
  );
  expect(
    comparisonBase({
      event: "merge_group",
      base: "",
      head: "queue-head",
      runGit,
    }).type,
  ).toBe("failed");
  expect(commands).toHaveLength(8);
});

test("published packages are external while unresolved workspace exports fail closed", () => {
  const base = fixture();
  const head = fixture();
  for (const tree of [base, head]) {
    tree.set(
      `${PARSERS}shared-helper.ts`,
      'import { text } from "@stll/docx-core/model"; export const helper = <T>(value: T) => text(value);',
    );
  }
  expect(changed(base, head)).toEqual([]);
  head.set(
    "packages/docx-core/package.json",
    JSON.stringify({ exports: { "./other": "./src/other.ts" } }),
  );
  expect(changed(base, head)).toEqual(
    expect.arrayContaining([
      expect.stringContaining(
        "Unresolved repository import @stll/docx-core/model",
      ),
    ]),
  );
});

test("a blobless clone fetches every missing source blob in one round trip", () => {
  const root = mkdtempSync(path.join(tmpdir(), "parser-guard-blobless-"));
  try {
    const run = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=guard",
          "-c",
          "user.email=guard@example.com",
          ...args,
        ],
        { cwd, stdout: "pipe", stderr: "pipe" },
      );
      expect(
        result.exitCode,
        `${args.join(" ")}: ${result.stderr.toString()}`,
      ).toBe(0);
      return result.stdout.toString().trim();
    };
    const source = path.join(root, "source");
    const clone = path.join(root, "clone");
    const files = Array.from(
      { length: 20 },
      (_, index) => `apps/api/src/module-${String(index)}.ts`,
    );
    run(root, "init", "-q", "-b", "main", source);
    run(source, "config", "uploadpack.allowFilter", "true");
    run(source, "config", "uploadpack.allowAnySHA1InWant", "true");
    mkdirSync(path.join(source, "apps/api/src"), { recursive: true });
    const commit = (label: string) => {
      for (const file of files) {
        writeFileSync(
          path.join(source, file),
          `export const value = "${label}:${file}";\n`,
        );
      }
      run(source, "add", "-A");
      run(source, "commit", "-q", "-m", label);
      return run(source, "rev-parse", "HEAD");
    };
    const base = commit("base");
    commit("head");
    // Reachability bitmaps make the server, like GitHub, skip objects reachable
    // from commits the client negotiates as present, including missing blobs.
    run(source, "repack", "-a", "-d", "-b", "-q");
    run(root, "clone", "-q", "--filter=blob:none", `file://${source}`, clone);

    // Count the server round trips the clone makes from here on.
    const log = path.join(root, "upload-pack.log");
    const wrapper = path.join(root, "upload-pack.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh\necho fetch >> "${log}"\nexec git upload-pack "$@"\n`,
      {
        mode: 0o755,
      },
    );
    writeFileSync(log, "");
    run(clone, "config", "remote.origin.uploadpack", wrapper);
    const baseBlob = run(clone, "rev-parse", `${base}:${files.at(0) ?? ""}`);
    expect(
      Bun.spawnSync(["git", "--no-lazy-fetch", "cat-file", "-e", baseBlob], {
        cwd: clone,
      }).exitCode,
    ).not.toBe(0);

    const tree = readGitTree(base, { repository: clone });

    expect(tree.type).toBe("ok");
    const read = tree.type === "ok" ? tree.files : new Map<string, string>();
    for (const file of files) {
      expect(read.get(file)).toBe(`export const value = "base:${file}";\n`);
    }
    expect(readFileSync(log, "utf-8").trim().split("\n")).toEqual(["fetch"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("trees without decoded source retain empty and non-code identities", () => {
  const repository = mkdtempSync(path.join(tmpdir(), "parser-guard-empty-"));
  try {
    const run = (...args: string[]) => {
      const result = Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=guard",
          "-c",
          "user.email=guard@example.com",
          ...args,
        ],
        { cwd: repository, stdout: "pipe", stderr: "pipe" },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    run("init", "-q");
    run("commit", "-q", "--allow-empty", "-m", "empty");
    const empty = readGitTree("HEAD", { repository });
    expect(empty.type).toBe("ok");
    if (empty.type === "ok") {
      expect([...empty.files]).toEqual([]);
    }

    const file = "apps/api/src/fixture.wasm";
    mkdirSync(path.join(repository, "apps/api/src"), { recursive: true });
    writeFileSync(path.join(repository, file), "opaque fixture");
    run("add", file);
    run("commit", "-q", "-m", "non-code");
    const identity = `git-blob:${run("rev-parse", `HEAD:${file}`)}`;
    const nonCode = readGitTree("HEAD", { repository });
    expect(nonCode.type).toBe("ok");
    if (nonCode.type === "ok") {
      expect([...nonCode.files]).toEqual([[file, identity]]);
    }
  } finally {
    rmSync(repository, { force: true, recursive: true });
  }
});

test.each([
  [`${replayDirectory}/unknown.json`, [], "unregistered source"],
  [replayA, [{ ...pendingReplay(2), source: "test-b" }], "test-b"],
  [replayA, [pendingReplay(10), pendingReplay(2)], "ascending"],
  [replayA, [pendingReplay(2), pendingReplay(2)], "Duplicate"],
  [legacyReplay, [], "Remove"],
] as const)("replay files reject %s %j (%s)", (file, rows, reason) => {
  const base = fixture();
  const head = fixture();
  head.set(file, JSON.stringify(rows));
  const errors = checkParserVersions({ base, head });
  expect(errors).toEqual([expect.stringContaining(file)]);
  expect(errors.at(0)).toContain(reason);
});

test.each([legacyReplay, replayA])(
  "replay history survives a base using %s",
  (file) => {
    const base = fixture();
    const head = fixture();
    const rows = JSON.stringify([pendingReplay(2), pendingReplay(10)]);
    base.set(file, rows);
    head.set(replayA, rows);
    expect(checkParserVersions({ base, head })).toEqual([]);
    head.set(replayA, JSON.stringify([pendingReplay(10)]));
    expect(checkParserVersions({ base, head })).toEqual([
      expect.stringContaining(
        `${replayA}: Removed replay declaration for test-a:2`,
      ),
    ]);
    head.delete(replayA);
    expect(checkParserVersions({ base, head })).toHaveLength(2);
  },
);

test("every parser bump requires a declaration for its exact source and target version", () => {
  const base = fixture();
  const head = fixture({ versions: { A: 2 } });
  expect(checkParserVersions({ base, head })).toEqual([]);
  head.set(replayA, "[]");
  expect(checkParserVersions({ base, head })).toEqual([
    expect.stringContaining(
      "test-a: parser version 2 requires a replay declaration",
    ),
  ]);
  head.set(
    `${replayDirectory}/test-b.json`,
    JSON.stringify([
      {
        source: "test-b",
        parserVersion: 2,
        type: "pending-enrolment-wave",
        wave: "fixture",
      },
    ]),
  );
  expect(checkParserVersions({ base, head })).toEqual([
    expect.stringContaining(
      "test-a: parser version 2 requires a replay declaration",
    ),
  ]);
  head.set(
    replayA,
    JSON.stringify([
      {
        source: "test-a",
        parserVersion: 1,
        type: "pending-enrolment-wave",
        wave: "fixture",
      },
    ]),
  );
  expect(checkParserVersions({ base, head })).toEqual([
    expect.stringContaining(
      "test-a: parser version 2 requires a replay declaration",
    ),
  ]);
});

test("typed no-stored-row-effect reasons cover deliberate bumps without a stored replay", () => {
  const base = fixture();
  const head = fixture({ versions: { A: 2 } });
  for (const reason of NO_STORED_ROW_EFFECT_REASONS) {
    head.set(
      replayA,
      JSON.stringify([
        {
          source: "test-a",
          parserVersion: 2,
          type: "no-stored-row-effect",
          reason,
          explanation: "The fixture change cannot alter stored derived output.",
        },
      ]),
    );
    expect(checkParserVersions({ base, head })).toEqual([]);
  }
  for (const declaration of [
    {
      source: "test-a",
      parserVersion: 2,
      type: "pending-enrolment-wave",
      wave: " ",
    },
    {
      source: "test-a",
      parserVersion: 2,
      type: "no-stored-row-effect",
      reason: "not-reviewed",
      explanation: "Fixture",
    },
    {
      source: "test-a",
      parserVersion: 2,
      type: "no-stored-row-effect",
      reason: "unchanged-derived-output",
      explanation: " ",
    },
  ]) {
    head.set(replayA, JSON.stringify([declaration]));
    expect(checkParserVersions({ base, head })).toEqual([
      expect.stringContaining("Every replay declaration requires"),
      expect.stringContaining(
        "test-a: parser version 2 requires a replay declaration",
      ),
    ]);
  }
});

test("replay declaration self-test rejects deletion, duplicates and malformed registries", () => {
  const base = fixture();
  const head = fixture({ versions: { A: 2 } });
  expect(checkParserVersions({ base, head })).toEqual([]);
  head.delete(replayA);
  expect(checkParserVersions({ base, head })).toEqual([
    expect.stringContaining("requires a replay declaration"),
  ]);
  head.set(replayA, "{}");
  expect(checkParserVersions({ base, head })).toEqual([
    expect.stringContaining("must be an array"),
    expect.stringContaining("requires a replay declaration"),
  ]);
  head.set(replayA, "[");
  expect(checkParserVersions({ base, head })).toEqual([
    expect.stringContaining("must be valid JSON"),
    expect.stringContaining("requires a replay declaration"),
  ]);
  const declaration = {
    source: "test-a",
    parserVersion: 2,
    type: "pending-enrolment-wave",
    wave: "fixture",
  } satisfies ParserReplayDeclaration;
  head.set(replayA, JSON.stringify([declaration, declaration]));
  expect(checkParserVersions({ base, head })).toEqual([
    `${replayA}: Duplicate replay declaration for test-a:2`,
  ]);
});

const SCHEMA_BARREL = "apps/api/src/db/schema.ts";
const CITATION_SCHEMA = "apps/api/src/db/schema/citations.ts";
const SCHEMA_WIDTHS = "apps/api/src/db/schema/widths.ts";
const STORAGE_BOUNDS = "apps/api/src/lib/case-law/storage-bounds.ts";

type SchemaFixtureOptions = {
  keyWidth?: string;
  noteWidth?: number;
  constantWidth?: number;
  extraTable?: string;
  reads?: string;
};

/** Adapter A reaches a case-law helper that reads declared column widths. */
const withSchemaReads = (
  tree: Map<string, string>,
  {
    keyWidth = "128",
    noteWidth = 64,
    constantWidth = 512,
    extraTable = "",
    reads = "getColumns(citations).citationKey.length + getColumns(citations).citationText.length",
  }: SchemaFixtureOptions = {},
): Map<string, string> => {
  tree.set(SCHEMA_BARREL, 'export * from "./schema/citations";\n');
  tree.set(
    SCHEMA_WIDTHS,
    `export const CITATION_TEXT_WIDTH = ${constantWidth};\n`,
  );
  tree.set(
    CITATION_SCHEMA,
    [
      'import * as p from "drizzle-orm/pg-core";',
      'import { CITATION_TEXT_WIDTH } from "./widths";',
      "export const citations = p.pgTable(",
      '  "citations",',
      "  {",
      '    id: p.uuid("id").primaryKey(),',
      `    citationKey: p.varchar("citation_key", { length: ${keyWidth} }),`,
      '    citationText: p.varchar("citation_text", { length: CITATION_TEXT_WIDTH }).notNull(),',
      `    note: p.varchar({ length: ${String(noteWidth)} }),`,
      '    body: p.text("body"),',
      "  },",
      '  (t) => [p.index("citations_key").on(t.citationKey)],',
      ");",
      extraTable,
    ].join("\n"),
  );
  tree.set(
    STORAGE_BOUNDS,
    [
      'import { getColumns } from "drizzle-orm";',
      'import { citations } from "@/api/db/schema";',
      `export const widths = () => ${reads};`,
    ].join("\n"),
  );
  const adapter = `${ADAPTERS}adapter-a.ts`;
  tree.set(
    adapter,
    [
      'import { widths } from "@/api/lib/case-law/storage-bounds";',
      tree.get(adapter),
      "export const bound = widths;",
    ].join("\n"),
  );
  return tree;
};

test("a declared width a parser reads demands a bump; other schema edits do not", () => {
  const base = withSchemaReads(fixture());

  expect(
    changed(base, withSchemaReads(fixture(), { keyWidth: "256" })),
  ).toEqual([
    "test-a: parser version 1 must exceed base 1; changed: apps/api/src/db/schema/citations.ts (citations.citationKey width 128 -> 256)",
  ]);
  expect(
    changed(base, withSchemaReads(fixture(), { constantWidth: 1024 })),
  ).toEqual([
    "test-a: parser version 1 must exceed base 1; changed: apps/api/src/db/schema/citations.ts (citations.citationText width 512 -> 1024)",
  ]);
  expect(
    changed(
      base,
      withSchemaReads(fixture({ versions: { A: 2 } }), { keyWidth: "256" }),
    ),
  ).toEqual([]);
  // An unread column, a new table and an index never reach parser output.
  expect(
    changed(
      base,
      withSchemaReads(fixture(), {
        noteWidth: 100,
        extraTable:
          'export const other = p.pgTable("other", { name: p.varchar({ length: 8 }) });',
      }),
    ),
  ).toEqual([]);
});

test("a table moved between schema modules still compares its read widths", () => {
  const base = withSchemaReads(fixture());
  const moved = withSchemaReads(fixture(), { keyWidth: "256" });
  const source = moved.get(CITATION_SCHEMA) ?? "";
  moved.delete(CITATION_SCHEMA);
  moved.set("apps/api/src/db/schema/case-law.ts", source);
  moved.set(SCHEMA_BARREL, 'export * from "./schema/case-law";\n');

  expect(changed(base, moved)).toEqual([
    "test-a: parser version 1 must exceed base 1; changed: apps/api/src/db/schema/case-law.ts (citations.citationKey width 128 -> 256)",
  ]);
});

test("schema reads the guard cannot resolve fail closed", () => {
  for (const [reads, detail] of [
    ["citations.citationKey", "reads citations from"],
    ["getColumns(citations).body.length", "reads citations.body.length"],
    ["Object.keys(getColumns(citations)).length", "reads citations from"],
    ["getColumns(citations).citationKey.length", undefined],
  ] as const) {
    const tree = withSchemaReads(fixture(), { reads });
    const errors = changed(tree, new Map(tree));
    if (detail === undefined) {
      expect(errors).toEqual([]);
      continue;
    }
    expect(errors).toContainEqual(
      expect.stringContaining(`${STORAGE_BOUNDS} ${detail}`),
    );
  }
  const namespace = withSchemaReads(fixture());
  namespace.set(
    STORAGE_BOUNDS,
    'import * as schema from "@/api/db/schema"; export const widths = () => schema;',
  );
  expect(changed(namespace, new Map(namespace))).toContainEqual(
    expect.stringContaining(
      `${STORAGE_BOUNDS} imports @/api/db/schema in a form the guard cannot follow`,
    ),
  );
  for (const [keyWidth, detail] of [
    ["WIDTHS.key", "declares no literal varchar or char length"],
    ["UNDECLARED_WIDTH", "is not a positive integer constant"],
  ] as const) {
    const computed = withSchemaReads(fixture(), { keyWidth });
    expect(changed(computed, new Map(computed))).toContainEqual(
      expect.stringContaining(detail),
    );
  }
});

const CORE = "packages/case-law-ingestion-core";
const PARSER_PACKAGE = "packages/case-law-parsers";
const LOCALES = "packages/locales";

/** Adapter A imports an ingestion-core helper and a package parser. */
const withPackageSources = (tree: Map<string, string>): Map<string, string> => {
  tree.set(
    `${CORE}/package.json`,
    JSON.stringify({ exports: { "./assembly": "./src/assembly.ts" } }),
  );
  tree.set(`${CORE}/src/assembly.ts`, "export const assemble = () => 'base';");
  tree.set(
    `${PARSER_PACKAGE}/package.json`,
    JSON.stringify({ exports: { "./parse-a": "./src/parse-a.ts" } }),
  );
  tree.set(
    `${PARSER_PACKAGE}/src/parse-a.ts`,
    'import { label } from "@stll/locales"; export const parse = () => label();',
  );
  tree.set(
    `${LOCALES}/package.json`,
    JSON.stringify({ exports: { ".": "./src/index.ts" } }),
  );
  tree.set(`${LOCALES}/src/index.ts`, "export const label = () => 'base';");
  const adapter = `${ADAPTERS}adapter-a.ts`;
  tree.set(
    adapter,
    [
      'import { assemble } from "@stll/case-law-ingestion-core/assembly";',
      'import { parse } from "@stll/case-law-parsers/parse-a";',
      tree.get(adapter),
      "export const output = () => [assemble(), parse()];",
    ].join("\n"),
  );
  return tree;
};

test("output-shaping package sources count for every adapter reaching them", () => {
  const base = withPackageSources(fixture());
  for (const file of [
    `${CORE}/src/assembly.ts`,
    `${PARSER_PACKAGE}/src/parse-a.ts`,
    // A package parser's whole closure counts, as a parsers/ module's does.
    `${LOCALES}/src/index.ts`,
  ]) {
    const head = withPackageSources(fixture());
    head.set(file, `${head.get(file) ?? ""}\nexport const output = 'changed';`);
    expect(changed(base, head)).toEqual([
      `test-a: parser version 1 must exceed base 1; changed: ${file}`,
    ]);
    const bumped = withPackageSources(fixture({ versions: { A: 2 } }));
    bumped.set(file, head.get(file) ?? "");
    expect(changed(base, bumped)).toEqual([]);
  }
});

const SHARED_RULE_FILE = `${PARSERS}shared-helper.ts`;

type RuleFixtureOptions = {
  gate?: string;
  other?: string;
  marker?: string;
  ruleVersion?: number;
  replaySources?: readonly string[];
  baselineSources?: readonly string[];
  priorReplay?: readonly { version: number; sources: readonly string[] }[];
  adapterVersions?: FixtureOptions["versions"];
  independent?: true;
  ownsImports?: true;
};

const sharedRuleFixture = ({
  gate = "old",
  other = "unchanged",
  marker = "",
  ruleVersion,
  replaySources,
  baselineSources,
  priorReplay = [],
  adapterVersions,
  independent,
  ownsImports,
}: RuleFixtureOptions = {}) => {
  const files = fixture({
    adapters: ["A", "B", "C"],
    ...(adapterVersions === undefined ? {} : { versions: adapterVersions }),
    markerSource: marker,
    helperSource: `export const helper = () => "${gate}";\nexport const other = () => "${other}";\n`,
  });
  // C does not reach the shared rule through its registered module.
  files.set(
    `${PARSERS}parser-c.ts`,
    'export const parseC = () => "independent";\n',
  );
  if (ruleVersion !== undefined) {
    files.set(
      SHARED_TEXT_RULE_VERSIONS_PATH,
      JSON.stringify({
        "rtf-residue": {
          baseline: 1,
          version: ruleVersion,
          sources: [
            {
              path: SHARED_RULE_FILE,
              ...(ownsImports === true
                ? {
                    imports: [
                      {
                        specifier: "./rule-imports",
                        names: ["prior", "next"],
                      },
                    ],
                  }
                : {}),
              regions: [
                {
                  from: "export const helper =",
                  until: "export const other =",
                  independentParserVersion: independent,
                },
              ],
            },
          ],
          replay: [
            ...(baselineSources === undefined
              ? []
              : [{ type: "baseline", version: 1, sources: baselineSources }]),
            ...priorReplay.map((entry) => ({
              type: "pending-enrolment-wave",
              ...entry,
              wave: "fixture",
            })),
            ...(replaySources === undefined
              ? []
              : [
                  {
                    type: "pending-enrolment-wave",
                    version: ruleVersion,
                    sources: replaySources,
                    wave: "fixture",
                  },
                ]),
          ],
        },
      }),
    );
  }
  return files;
};

test("registering a shared rule preserves the installed baseline", () => {
  const base = sharedRuleFixture();
  const head = sharedRuleFixture({ ruleVersion: 1 });
  expect(checkParserVersions({ base, head })).toEqual([]);
  expect(
    checkParserVersions({
      base,
      head: sharedRuleFixture({ ruleVersion: 1, gate: "changed" }),
    }),
  ).toContain(
    "New shared text rule rtf-residue must register its unchanged baseline",
  );
});

test("the baseline runtime audience matches the parser ownership graph", () => {
  const base = sharedRuleFixture({ ruleVersion: 1 });
  expect(
    checkParserVersions({
      base,
      head: sharedRuleFixture({
        ruleVersion: 1,
        baselineSources: ["test-a", "test-b"],
      }),
    }),
  ).toEqual([]);
  expect(
    checkParserVersions({
      base,
      head: sharedRuleFixture({
        ruleVersion: 1,
        baselineSources: ["test-a", "test-c"],
      }),
    }),
  ).toContain(
    "Shared text rule rtf-residue baseline readers must match the registered readers: test-a, test-b",
  );
});

test("shared output changes require a separate version and an exact replay audience", () => {
  const base = sharedRuleFixture({ ruleVersion: 1 });
  expect(
    checkParserVersions({
      base,
      head: sharedRuleFixture({ ruleVersion: 1, gate: "changed" }),
    }),
  ).toContain(
    `Shared text rule rtf-residue: version 1 must exceed base 1; changed: ${SHARED_RULE_FILE}`,
  );

  const head = sharedRuleFixture({
    ruleVersion: 2,
    gate: "changed",
    replaySources: ["test-b", "test-a"],
  });
  expect(checkParserVersions({ base, head })).toEqual([]);

  for (const replaySources of [
    undefined,
    ["test-a"],
    ["test-a", "test-b", "test-c"],
  ]) {
    expect(
      checkParserVersions({
        base,
        head: sharedRuleFixture({
          ruleVersion: 2,
          gate: "changed",
          ...(replaySources === undefined ? {} : { replaySources }),
        }),
      }),
    ).toContain(
      "Shared text rule rtf-residue version 2 requires a replay declaration for exactly these registered readers: test-a, test-b",
    );
  }
});

test("published shared-rule audiences survive unchanged versions and later bumps", () => {
  const sources = ["test-a", "test-b"];
  const base = sharedRuleFixture({ ruleVersion: 2, replaySources: sources });
  for (const replaySources of [undefined, ["test-a"], ["test-a", "test-c"]]) {
    expect(
      checkParserVersions({
        base,
        head: sharedRuleFixture({
          ruleVersion: 2,
          ...(replaySources === undefined ? {} : { replaySources }),
        }),
      }),
    ).toContain(
      "Shared text rule rtf-residue must preserve the published replay audience for version 2",
    );
  }
  expect(
    checkParserVersions({
      base,
      head: sharedRuleFixture({
        ruleVersion: 2,
        replaySources: sources.toReversed(),
      }),
    }),
  ).toEqual([]);
  expect(
    checkParserVersions({
      base,
      head: sharedRuleFixture({ ruleVersion: 3, replaySources: sources }),
    }),
  ).toContain(
    "Shared text rule rtf-residue must preserve the published replay audience for version 2",
  );
  expect(
    checkParserVersions({
      base,
      head: sharedRuleFixture({
        ruleVersion: 3,
        replaySources: sources,
        priorReplay: [{ version: 2, sources: sources.toReversed() }],
      }),
    }),
  ).toEqual([]);
});

test("shared-rule boundaries match transpiled loop layout, not raw source layout", () => {
  const base = sharedRuleFixture({ ruleVersion: 1 });
  base.set(
    SHARED_RULE_FILE,
    'export function helper() {\n  for (;;) {\n    return "old";\n  }\n}\nexport const other = () => "unchanged";\n',
  );
  const registry = base.get(SHARED_TEXT_RULE_VERSIONS_PATH) ?? "";
  const normalized = registry.replace(
    '"from":"export const helper ="',
    '"after":"  for (;; ) {"',
  );
  expect(normalized).not.toBe(registry);
  base.set(SHARED_TEXT_RULE_VERSIONS_PATH, normalized);
  expect(checkParserVersions({ base, head: base })).toEqual([]);
  const rawBoundary = new Map(base);
  rawBoundary.set(
    SHARED_TEXT_RULE_VERSIONS_PATH,
    normalized.replace('"after":"  for (;; ) {"', '"after":"  for (;;) {"'),
  );
  expect(checkParserVersions({ base, head: rawBoundary })).toContainEqual(
    expect.stringContaining("missing, repeated or reversed source boundary"),
  );
});

test("a shared rule replay cannot cover independent parser code in the same file", () => {
  const base = sharedRuleFixture({ ruleVersion: 1 });
  const changing = {
    ruleVersion: 2,
    gate: "changed",
    other: "also-changed",
    replaySources: ["test-a", "test-b"],
  };
  expect(
    checkParserVersions({ base, head: sharedRuleFixture(changing) }),
  ).toEqual([
    `test-a: parser version 1 must exceed base 1; changed: ${SHARED_RULE_FILE}`,
    `test-b: parser version 1 must exceed base 1; changed: ${SHARED_RULE_FILE}`,
  ]);
  expect(
    checkParserVersions({
      base,
      head: sharedRuleFixture({ ...changing, adapterVersions: { A: 2, B: 2 } }),
    }),
  ).toEqual([]);
});

test("scoped import ownership survives normalized specifiers", () => {
  const sources = ["test-a", "test-b"];
  const withImports = (
    files: Map<string, string>,
    rule: "prior" | "next",
    other: "neutral" | "unowned",
  ) => {
    files.set(
      `${PARSERS}rule-imports.ts`,
      [
        "export const prior = () => 'prior';",
        "export const next = () => 'next';",
        "export const neutral = () => 'neutral';",
        "export const unowned = () => 'unowned';",
      ].join("\n"),
    );
    files.set(
      SHARED_RULE_FILE,
      [
        `import { ${rule} as detector, ${other} as external } from "./rule-imports";`,
        "export const helper = () => detector();",
        "export const other = () => external();",
      ].join("\n"),
    );
    return files;
  };
  const existing = { ownsImports: true, ruleVersion: 1 } as const;
  const advanced = { ...existing, ruleVersion: 2, replaySources: sources };
  const base = withImports(sharedRuleFixture(existing), "prior", "neutral");
  expect(
    checkParserVersions({
      base,
      head: withImports(sharedRuleFixture(existing), "next", "neutral"),
    }),
  ).toContain(
    `Shared text rule rtf-residue: version 1 must exceed base 1; changed: ${SHARED_RULE_FILE}`,
  );
  expect(
    checkParserVersions({
      base,
      head: withImports(sharedRuleFixture(advanced), "next", "neutral"),
    }),
  ).toEqual([]);
  expect(
    checkParserVersions({
      base,
      head: withImports(sharedRuleFixture(advanced), "next", "unowned"),
    }),
  ).toContain(
    `test-a: parser version 1 must exceed base 1; changed: ${SHARED_RULE_FILE}`,
  );
});

test("a shared lexer change keeps its independent parser version requirement", () => {
  const base = sharedRuleFixture({ ruleVersion: 1, independent: true });
  const head = sharedRuleFixture({
    ruleVersion: 2,
    independent: true,
    gate: "changed",
    replaySources: ["test-a", "test-b"],
  });
  expect(checkParserVersions({ base, head })).toContain(
    `test-a: parser version 1 must exceed base 1; changed: ${SHARED_RULE_FILE}`,
  );
});

test.each([
  "// parser-output-unchanged: claims this behavior is unchanged\n",
  "// parser-output-unchanged: [test-a] claims this behavior is unchanged\n",
])("registered shared output changes reject marker %s", (marker) => {
  const base = sharedRuleFixture({ ruleVersion: 1 });
  const head = sharedRuleFixture({
    ruleVersion: 2,
    gate: "changed",
    replaySources: ["test-a", "test-b"],
    marker,
    adapterVersions: { A: 2, B: 2 },
  });
  expect(checkParserVersions({ base, head })).toEqual([
    "Shared text rule rtf-residue changed in a file marked parser-output-unchanged",
  ]);
});

test("shared rule versions cannot regress or disappear", () => {
  const base = sharedRuleFixture({
    ruleVersion: 2,
    replaySources: ["test-a", "test-b"],
  });
  expect(
    checkParserVersions({ base, head: sharedRuleFixture({ ruleVersion: 1 }) }),
  ).toContain(
    "Shared text rule rtf-residue cannot change its baseline or lower its version",
  );
  expect(checkParserVersions({ base, head: sharedRuleFixture() })).toContain(
    "Shared text rule registry entry rtf-residue cannot be removed",
  );
});

const withRetypes = (
  files: Map<string, string>,
  sinceParserVersions: readonly number[],
): Map<string, string> => {
  files.set(
    IDENTIFIER_RETYPES_PATH,
    JSON.stringify(
      sinceParserVersions.map((sinceParserVersion) => ({
        adapterKey: "test-a",
        sinceParserVersion,
        from: "case-number",
        to: "authority-reference-number",
        reason: "fixture",
      })),
    ),
  );
  return files;
};
const RETYPE_NAME = "test-a:case-number->authority-reference-number";

test("a retype added with its source's bump starts at the bumped version", () => {
  const base = fixture({ versions: { A: 40 } });
  const head = withRetypes(fixture({ versions: { A: 41 } }), [41]);
  expect(changed(base, head)).toEqual([]);
});

test("a retype left behind by a later version bump fails", () => {
  const base = fixture({ versions: { A: 40 } });
  const head = withRetypes(fixture({ versions: { A: 41 } }), [40]);
  expect(changed(base, head)).toEqual([
    `test-a: identifier retype ${RETYPE_NAME} since parser version 40 must equal parser version 41 and exceed base 40`,
  ]);
});

test("a retype added or moved without a bump fails", () => {
  const base = fixture({ versions: { A: 40 } });
  expect(
    changed(base, withRetypes(fixture({ versions: { A: 40 } }), [40])),
  ).toEqual([
    `test-a: identifier retype ${RETYPE_NAME} since parser version 40 must equal parser version 40 and exceed base 40`,
  ]);
  expect(
    changed(
      withRetypes(fixture({ versions: { A: 40 } }), [39]),
      withRetypes(fixture({ versions: { A: 40 } }), [40]),
    ),
  ).toEqual([
    `test-a: identifier retype ${RETYPE_NAME} since parser version 40 must equal parser version 40 and exceed base 40`,
  ]);
});

test("an unchanged retype keeps its version through later bumps", () => {
  const base = withRetypes(fixture({ versions: { A: 40 } }), [40]);
  const head = withRetypes(fixture({ versions: { A: 41 } }), [40]);
  expect(changed(base, head)).toEqual([]);
});

test("the retype module and the guard read one retype file", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const module = path.join(
    root,
    "apps/api/src/lib/case-law/identifier-retypes.ts",
  );
  const jsonImports = new Bun.Transpiler({ loader: "ts" })
    .scanImports(readFileSync(module, "utf-8"))
    .map(({ path: specifier }) => specifier)
    .filter((specifier) => specifier.endsWith(".json"))
    .map((specifier) => path.resolve(path.dirname(module), specifier));
  expect(jsonImports).toEqual([path.join(root, IDENTIFIER_RETYPES_PATH)]);

  const contents = readFileSync(
    path.join(root, IDENTIFIER_RETYPES_PATH),
    "utf-8",
  );
  const repository = mkdtempSync(path.join(tmpdir(), "parser-guard-retypes-"));
  try {
    const run = (...args: string[]) => {
      const result = Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=guard",
          "-c",
          "user.email=guard@example.com",
          ...args,
        ],
        { cwd: repository, stdout: "pipe", stderr: "pipe" },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    };
    run("init", "-q");
    mkdirSync(path.dirname(path.join(repository, IDENTIFIER_RETYPES_PATH)), {
      recursive: true,
    });
    writeFileSync(path.join(repository, IDENTIFIER_RETYPES_PATH), contents);
    run("add", IDENTIFIER_RETYPES_PATH);
    run("commit", "-q", "-m", "retypes");
    const tree = readGitTree("HEAD", { repository });
    expect(tree.type).toBe("ok");
    if (tree.type === "ok") {
      // Decoded, not an object identity: the guard compares its entries.
      expect(tree.files.get(IDENTIFIER_RETYPES_PATH)).toBe(contents);
    }
  } finally {
    rmSync(repository, { force: true, recursive: true });
  }
});

const CITATION_PRODUCER = `${INGESTION}pipeline/citations.ts`;
const CITATION_VERSION_FILE = `${INGESTION}citation-extraction-version.ts`;
const CITATION_EXTRACTOR = `${INGESTION}citation-extractor.ts`;

/** The parser fixture beside a citation producer that reads an extractor. */
const derivedFixture = ({
  version = 1,
  extractor = "export const extract = () => 'base';\n",
  producer = true,
}: {
  version?: number;
  extractor?: string;
  producer?: boolean;
} = {}): Map<string, string> => {
  const files = fixture();
  files.set(
    CITATION_VERSION_FILE,
    `export const CASE_LAW_CITATION_EXTRACTION_VERSION = ${version};\n`,
  );
  files.set(CITATION_EXTRACTOR, extractor);
  if (producer) {
    files.set(
      CITATION_PRODUCER,
      'import { extract } from "../citation-extractor";\nexport const planCitations = () => extract();\n',
    );
  }
  return files;
};

test("a change the citation producer reaches needs its derivation version bumped", () => {
  const extractor = "export const extract = () => 'changed';\n";
  const errors = checkParserVersions({
    base: derivedFixture(),
    head: derivedFixture({ extractor }),
  });
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("case-law-citations");
  expect(errors[0]).toContain(CITATION_EXTRACTOR);

  expect(
    checkParserVersions({
      base: derivedFixture(),
      head: derivedFixture({ extractor, version: 2 }),
    }),
  ).toEqual([]);
});

test.each(["case-law-courts", "case-law-reviews"])(
  "a change to only the contract's %s a producer reads needs its derivation version bumped",
  (entry) => {
    const contractFile = `packages/api-contract/src/${entry}.ts`;
    const withContract = (contract: string, version = 1) => {
      const files = derivedFixture({ version });
      files.set(
        "packages/api-contract/package.json",
        JSON.stringify({ exports: { [`./${entry}`]: `./src/${entry}.ts` } }),
      );
      files.set(contractFile, contract);
      files.set(
        CITATION_PRODUCER,
        `import { VALUES } from "@stll/api-contract/${entry}";\nexport const planCitations = () => VALUES;\n`,
      );
      return files;
    };
    const base = withContract("export const VALUES = ['base'];\n");
    const edited = "export const VALUES = ['changed'];\n";
    const errors = checkParserVersions({ base, head: withContract(edited) });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("case-law-citations");
    expect(errors[0]).toContain(contractFile);
    expect(
      checkParserVersions({ base, head: withContract(edited, 2) }),
    ).toEqual([]);
  },
);

test("a change to only the primary reference the extractor reads needs its derivation version bumped", () => {
  const reference =
    "apps/api/src/lib/legal-search/decision-primary-reference.ts";
  const withReference = (rule: string, version = 1) => {
    const files = derivedFixture({
      version,
      extractor:
        'import { isDocket } from "../../../lib/legal-search/decision-primary-reference";\nexport const extract = () => isDocket();\n',
    });
    files.set(reference, rule);
    return files;
  };
  const base = withReference("export const isDocket = () => true;\n");
  const edited = "export const isDocket = () => false;\n";
  const errors = checkParserVersions({ base, head: withReference(edited) });
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("case-law-citations");
  expect(errors[0]).toContain(reference);
  expect(checkParserVersions({ base, head: withReference(edited, 2) })).toEqual(
    [],
  );
});

test("an unresolved import only a derived producer reaches fails the check", () => {
  const head = derivedFixture({
    extractor:
      'import { rule } from "./citation-rule-missing";\nexport const extract = () => rule;\n',
  });
  const errors = checkParserVersions({ base: derivedFixture(), head });
  expect(
    errors.some((error) =>
      error.includes(
        `Unresolved repository import ./citation-rule-missing in ${CITATION_EXTRACTOR}`,
      ),
    ),
  ).toBe(true);
});

test("only a marker naming the derived output waives its bump", () => {
  const marked = (owner: string) =>
    `// parser-output-unchanged: ${owner}the extractor is only reorganized\nexport const extract = () => 'reorganized';\n`;
  expect(
    checkParserVersions({
      base: derivedFixture(),
      head: derivedFixture({ extractor: marked("[case-law-citations] ") }),
    }),
  ).toEqual([]);
  expect(
    checkParserVersions({
      base: derivedFixture(),
      head: derivedFixture({ extractor: marked("[test-a] ") }),
    }),
  ).toHaveLength(1);
  // An unnamed marker answers for the parsers sharing the file, not for the
  // derived output.
  expect(
    checkParserVersions({
      base: derivedFixture(),
      head: derivedFixture({ extractor: marked("") }),
    }),
  ).toHaveLength(1);
});

test("a derived marker is a claim its own fixture stream proves", () => {
  const check = readParserVersionCheck({
    base: derivedFixture(),
    head: derivedFixture({
      extractor:
        "// parser-output-unchanged: [case-law-citations] the extractor is only reorganized\nexport const extract = () => 'reorganized';\n",
    }),
  });
  // No source carries a derived output: the claim names the stream itself,
  // the key `parser-output-derived-proof.test.ts` proves a claim over.
  expect(check).toEqual({
    errors: [],
    unchangedClaims: [DERIVED_OUTPUT_STREAM.CITATIONS],
    unprovableClaims: [],
  });
});

test("a declared derivation version without its producer fails closed", () => {
  expect(
    checkParserVersions({
      base: derivedFixture(),
      head: derivedFixture({ producer: false }),
    }).some((error) => error.includes("Derived output case-law-citations")),
  ).toBe(true);
});

test("the repository's own check refuses a head that lost a declared derived output", () => {
  const errors = checkParserVersions({
    base: derivedFixture(),
    head: fixture(),
    requireDerivedOutputs: true,
  });
  // Both declarations: the fixture holds neither producer.
  expect(
    DERIVED_OUTPUT_VERSIONS.every(({ key }) =>
      errors.some((error) =>
        error.startsWith(`Derived output ${key} lost its producer`),
      ),
    ),
  ).toBe(true);
});

test("the citation version answers for the extractor its producer reaches", () => {
  const { owners, errors } = derivedOutputOwners(derivedFixture());
  expect(errors).toEqual([]);
  expect(
    owners.get("case-law-citations")?.parsers.has(CITATION_EXTRACTOR),
  ).toBe(true);
});

test("a base from before a derivation version declares nothing to compare", () => {
  const head = derivedFixture({
    extractor: "export const extract = () => 'changed';\n",
  });
  const base = derivedFixture();
  base.delete(CITATION_VERSION_FILE);
  expect(derivedOutputOwners(base).owners.has("case-law-citations")).toBe(
    false,
  );
  expect(checkParserVersions({ base, head })).toEqual([]);
});

test("parser version bump without declaration names its source file and JSON shape", () => {
  const base = fixture();
  const head = fixture({ versions: { A: 2 } });
  head.set(replayA, "[]");
  const errors = checkParserVersions({ base, head });
  expect(errors).toEqual([expect.stringContaining(replayA)]);
  expect(errors[0]).toContain('"parserVersion":2');
});

test("parser version bump without renewed fingerprint names fingerprint path and update command", () => {
  const fpPath = `${ADAPTERS}replay-parser-fingerprints/test-a.json`;
  const base = fixture();
  const head = fixture({ versions: { A: 2 } });
  head.set(fpPath, JSON.stringify({ version: 1, fingerprint: "0".repeat(64) }));
  const errors = checkParserVersions({ base, head });
  expect(errors).toEqual([expect.stringContaining(fpPath)]);
  expect(errors[0]).toContain("update-parser-goldens.ts --source test-a");
});

test("parser version bump missing both declaration and fingerprint reports both messages in one run", () => {
  const fpPath = `${ADAPTERS}replay-parser-fingerprints/test-a.json`;
  const base = fixture();
  const head = fixture({ versions: { A: 2 } });
  head.set(replayA, "[]");
  head.delete(fpPath);
  const errors = checkParserVersions({ base, head });
  expect(errors).toHaveLength(2);
  expect(errors).toEqual(
    expect.arrayContaining([
      expect.stringContaining(replayA),
      expect.stringContaining(fpPath),
    ]),
  );
});

test("complete parser version bump (declaration and renewed fingerprint) passes", () => {
  const fpPath = `${ADAPTERS}replay-parser-fingerprints/test-a.json`;
  const base = fixture();
  const head = fixture({ versions: { A: 2 } });
  head.set(fpPath, JSON.stringify({ version: 2, fingerprint: "1".repeat(64) }));
  expect(checkParserVersions({ base, head })).toEqual([]);
});

test("no parser version bump passes when fingerprints are valid", () => {
  const base = fixture();
  const head = fixture();
  expect(checkParserVersions({ base, head })).toEqual([]);
});

test("unbumped source fails if its fingerprint file is deleted, version-mismatched, or has non-64-hex digest", () => {
  const fpPath = `${ADAPTERS}replay-parser-fingerprints/test-a.json`;
  const base = fixture();

  // Deleted without bump
  const deleted = fixture();
  deleted.delete(fpPath);
  expect(checkParserVersions({ base, head: deleted })).toEqual([
    expect.stringContaining(fpPath),
  ]);

  // Version mismatch without bump
  const wrongVersion = fixture();
  wrongVersion.set(
    fpPath,
    JSON.stringify({ version: 99, fingerprint: "0".repeat(64) }),
  );
  expect(checkParserVersions({ base, head: wrongVersion })).toEqual([
    expect.stringContaining(fpPath),
  ]);

  // Invalid fingerprint hex (uppercase or wrong length) without bump
  for (const badDigest of ["A".repeat(64), "0".repeat(63), "not-hex"]) {
    const badHex = fixture();
    badHex.set(fpPath, JSON.stringify({ version: 1, fingerprint: badDigest }));
    expect(checkParserVersions({ base, head: badHex })).toEqual([
      expect.stringContaining(fpPath),
    ]);
  }
});
