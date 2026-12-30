import path from "node:path";

import {
  fetchMissingObjects,
  gitIn,
  type GitResult,
  listCommitBlobs,
  readBlobs,
} from "../packages/scripts/src/git-objects";
import { canonicalBaseRef } from "./canonical-base";
import {
  DERIVED_OUTPUT_STREAM,
  type DerivedOutputStream,
} from "./derived-output-streams";
import {
  PARSER_ENTRY_DIRECTORY,
  PARSER_REGISTRY_OUTPUT,
} from "./parser-registry";
import {
  compareSharedTextRules,
  readSharedTextRuleConsumers,
  SHARED_TEXT_RULE_VERSIONS_PATH,
} from "./shared-text-rule-guard";

/**
 * Parser versions cover the source modules that can shape persisted parser
 * output. Traversal stops before the reviewed infrastructure boundaries below:
 * their imported bindings provide observability, configuration, or connection
 * setup and are never written into a parser result. Keep this list small; the
 * guard rejects missing entries and entries under output-shaping roots.
 */
export const PARSER_OUTPUT_BOUNDARIES = [
  {
    path: "apps/api/src/env-base.ts",
    reason:
      "Environment validation provides configuration and never parser output values.",
  },
  {
    path: "apps/api/src/lib/observability/logger.ts",
    reason: "Structured logging is an output-independent side effect.",
  },
  {
    path: "apps/api/src/lib/version.ts",
    reason:
      "The application version configures request identification and telemetry.",
  },
] as const satisfies readonly { path: string; reason: string }[];

/**
 * npm import specifiers whose patches or upgrades cannot change parser output,
 * matched exactly: another subpath of the same package (a database driver
 * entry, say) and every unlisted package still demand a bump. Type-only
 * imports never count. Keep this list small and each reason specific.
 */
export const PARSER_PACKAGE_BOUNDARIES = [
  {
    specifier: "drizzle-orm",
    reason:
      "Parsers reach it only to build SQL fragments, name its error classes and read column widths the repository schema declares; none runs a query, so no row it decodes reaches a parser result.",
  },
  {
    specifier: "drizzle-orm/pg-core",
    reason:
      "Table, column, index and policy declarations and DDL rendering; executing queries needs a driver entry, which stays counted.",
  },
] as const satisfies readonly { specifier: string; reason: string }[];

/**
 * Stored output a decision write derives beside the parse, from code no
 * parser's closure reaches, each versioned by a constant the write stamps on
 * the row and the replay input proof holds. A change in the producer's
 * closure needs that version above base, or a
 * `parser-output-unchanged: [<key>] <reason>` marker, as a parser's does:
 * otherwise rows an older producer wrote stay proved and are never derived
 * again. The marker's key is the derived stream the parser-output fixtures
 * emit, so the proof compares exactly the output the version owns.
 */
const DERIVED_OUTPUT_OWNERS = {
  [DERIVED_OUTPUT_STREAM.CITATIONS]: {
    producer: "apps/api/src/handlers/case-law/ingestion/pipeline/citations.ts",
    version: {
      file: "apps/api/src/handlers/case-law/ingestion/citation-extraction-version.ts",
      name: "CASE_LAW_CITATION_EXTRACTION_VERSION",
    },
  },
  [DERIVED_OUTPUT_STREAM.REVIEWS]: {
    producer:
      "apps/api/src/handlers/case-law/ingestion/pipeline/decision-reviews.ts",
    version: {
      file: "apps/api/src/handlers/case-law/ingestion/review-outcomes.ts",
      name: "CASE_LAW_REVIEW_EXTRACTION_VERSION",
    },
  },
} as const satisfies Record<
  DerivedOutputStream,
  { producer: string; version: { file: string; name: string } }
>;

export const DERIVED_OUTPUT_VERSIONS = Object.values(DERIVED_OUTPUT_STREAM).map(
  (key) => ({ key, ...DERIVED_OUTPUT_OWNERS[key] }),
);

/**
 * Where a derived producer's output-shaping code lives beyond the parser
 * roots: the case-law handlers and helpers its pipeline modules import, and
 * the shared contract that holds docket grammars and court identities.
 */
const DERIVED_OUTPUT_ROOTS = [
  "apps/api/src/handlers/case-law/",
  "apps/api/src/lib/case-law/",
  // The decision identifiers and primary reference a citation key is read
  // from, outside the case-law roots.
  "apps/api/src/lib/legal-search/decision-",
  // The contract's docket grammars, court identities and registry, review
  // outcomes and US reporter rule, not the whole barrel the closure also
  // reaches through shared limits.
  "packages/api-contract/src/decision-",
  "packages/api-contract/src/court-",
  "packages/api-contract/src/case-law-courts.ts",
  "packages/api-contract/src/case-law-reviews.ts",
  "packages/api-contract/src/us-reporter-citation",
];

const REGISTRY_PATH =
  "apps/api/src/handlers/case-law/ingestion/adapters/adapter-registry.ts";
const LEGISLATION_REGISTRY_PATH =
  "apps/api/src/handlers/legislation/ingestion/adapter-registry.ts";
const ADAPTER_DIRECTORY = "apps/api/src/handlers/case-law/ingestion/adapters/";
const ADAPTER_DIRECTORIES = [
  ADAPTER_DIRECTORY,
  "packages/case-law-adapters/src/",
];
const LEGISLATION_DIRECTORY = "apps/api/src/handlers/legislation/";
const LEGISLATION_ADAPTER_DIRECTORY = `${LEGISLATION_DIRECTORY}ingestion/adapters/`;
const CASE_LAW_DIRECTORY = "apps/api/src/lib/case-law/";
const SEARCH_ONLY_CASE_LAW_MODULES = new Set([
  "apps/api/src/lib/case-law/provision-search-index.ts",
]);
const PARSER_DIRECTORIES = [
  "apps/api/src/handlers/case-law/ingestion/parsers/",
  "apps/api/src/lib/legal-search/parsers/",
  "packages/case-law-parsers/src/",
];
/**
 * Table declarations. Parser closures stop here: a parser reads only the
 * column widths `schemaReads` resolves, never the whole schema graph.
 */
const DATABASE_DIRECTORY = "apps/api/src/db/";
/** The root manifest, whose `patchedDependencies` patch npm packages. */
const ROOT_MANIFEST = "package.json";
const PATCH_DIRECTORY = "patches";

/** Type declaration files, which no runtime import executes. */
const DECLARATION_FILE = /\.d\.[cm]?ts$/u;

/**
 * Whether a patch edits type declarations only. Such a patch cannot change
 * what a parser computes, so it never takes a bump. Every file header
 * (`diff --git`, `---`, `+++`) must name a declaration file in a plain
 * `a/...` or `b/...` path; a header it cannot read (quoted or spaced paths,
 * CRLF) or a patch without a `diff --git` header counts as a runtime patch.
 */
export const patchEditsOnlyDeclarations = (patch: string): boolean => {
  const headers = patch
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("diff --git ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ "),
    );
  return (
    headers.some((line) => line.startsWith("diff --git ")) &&
    headers.every((line) => {
      const pair = /^diff --git a\/(\S+) b\/(\S+)$/u.exec(line);
      if (pair !== null) {
        return pair.slice(1).every((file) => DECLARATION_FILE.test(file));
      }
      const side = /^(?:---|\+\+\+) (?:[ab]\/(\S+)|(\/dev\/null))$/u.exec(line);
      return (
        side !== null &&
        (side[2] !== undefined || DECLARATION_FILE.test(side[1] ?? ""))
      );
    })
  );
};
const REPLAY_DIRECTORY =
  "apps/api/src/handlers/case-law/ingestion/replay-declarations";
const LEGACY_REPLAY_FILE = `${REPLAY_DIRECTORY}.json`;
const replayFile = (source: string) => `${REPLAY_DIRECTORY}/${source}.json`;
const PARSER_FINGERPRINT_DIRECTORY =
  "apps/api/src/handlers/case-law/ingestion/adapters/replay-parser-fingerprints";
const FINGERPRINT_HEX = /^[a-f0-9]{64}$/u;

/**
 * Every path where a parser version or its companion declaration/fingerprint
 * lives. Used by `lefthook.yml` and pinned in `scripts/pre-push-policy.test.ts`.
 */
export const PARSER_VERSION_HOOK_GLOBS = [
  `${PARSER_ENTRY_DIRECTORY}*.json`,
  PARSER_REGISTRY_OUTPUT,
  LEGACY_REPLAY_FILE,
  `${REPLAY_DIRECTORY}/*.json`,
  `${PARSER_FINGERPRINT_DIRECTORY}/*.json`,
  `${ADAPTER_DIRECTORY}import-parser-versions.ts`,
  `${ADAPTER_DIRECTORY}courtlistener/map.ts`,
  `${ADAPTER_DIRECTORY}sk-nss-index.ts`,
  `${ADAPTER_DIRECTORY}sk-nss-sentences.ts`,
  `${ADAPTER_DIRECTORY}sk-collections.ts`,
] as const;

const checkParserFingerprintCompanion = ({
  key,
  version,
  base,
  head,
}: {
  key: string;
  version: number;
  base: SourceTree;
  head: SourceTree;
}): string | null => {
  const fingerprintPath = `${PARSER_FINGERPRINT_DIRECTORY}/${key}.json`;
  if (!base.has(fingerprintPath) && !head.has(fingerprintPath)) {
    return null;
  }
  const raw = head.get(fingerprintPath);
  if (raw === undefined) {
    return `${key}: parser version ${version} requires a replay parser fingerprint in ${fingerprintPath}; run bun apps/api/scripts/update-parser-goldens.ts --source ${key}`;
  }
  // The guard imports no packages; it reads the fingerprint with the JSON built-in.
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return `${key}: ${fingerprintPath} must be valid JSON with integer "version" and 64-hex "fingerprint"; run bun apps/api/scripts/update-parser-goldens.ts --source ${key}`;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    typeof parsed.version !== "number" ||
    !Number.isSafeInteger(parsed.version) ||
    !("fingerprint" in parsed) ||
    typeof parsed.fingerprint !== "string" ||
    !FINGERPRINT_HEX.test(parsed.fingerprint)
  ) {
    return `${key}: ${fingerprintPath} must be valid JSON with integer "version" and 64-hex "fingerprint"; run bun apps/api/scripts/update-parser-goldens.ts --source ${key}`;
  }
  if (parsed.version !== version) {
    return `${key}: parser version ${version} does not match ${fingerprintPath} (version ${parsed.version}); run bun apps/api/scripts/update-parser-goldens.ts --source ${key}`;
  }
  return null;
};
export const NO_STORED_ROW_EFFECT_REASONS = [
  "unchanged-derived-output",
  "newly-captured-raw-only",
  "stored-raw-unavailable",
] as const;

type ParserReplayDeclarationIdentity = {
  source: string;
  parserVersion: number;
};
export type ParserReplayDeclaration = ParserReplayDeclarationIdentity &
  (
    | { type: "pending-enrolment-wave"; wave: string }
    | {
        type: "no-stored-row-effect";
        reason: (typeof NO_STORED_ROW_EFFECT_REASONS)[number];
        explanation: string;
      }
  );

const isParserReplayDeclaration = (
  value: unknown,
): value is ParserReplayDeclaration => {
  if (
    typeof value !== "object" ||
    value === null ||
    !("source" in value) ||
    typeof value.source !== "string" ||
    value.source.trim().length === 0 ||
    !("parserVersion" in value) ||
    typeof value.parserVersion !== "number" ||
    !Number.isSafeInteger(value.parserVersion) ||
    value.parserVersion < 1 ||
    !("type" in value)
  ) {
    return false;
  }
  switch (value.type) {
    case "pending-enrolment-wave":
      return (
        "wave" in value &&
        typeof value.wave === "string" &&
        value.wave.trim().length > 0
      );
    case "no-stored-row-effect":
      return (
        "reason" in value &&
        NO_STORED_ROW_EFFECT_REASONS.some(
          (reason) => reason === value.reason,
        ) &&
        "explanation" in value &&
        typeof value.explanation === "string" &&
        value.explanation.trim().length > 0
      );
    default:
      return false;
  }
};

// A comparison base can predate the split. Only heads enforce the current layout.
const readReplayDeclarations = (
  tree: SourceTree,
  owners?: ReadonlyMap<string, SourceOwner>,
) => {
  const declarations = new Map<string, ParserReplayDeclaration>();
  const errors: string[] = [];
  for (const [file, contents] of tree) {
    const legacy = file === LEGACY_REPLAY_FILE;
    if (!legacy && !file.startsWith(`${REPLAY_DIRECTORY}/`)) {
      continue;
    }
    if (legacy && owners !== undefined) {
      errors.push(
        `${file}: Remove this file and move entries to ${replayFile("<source>")}`,
      );
      continue;
    }
    const source = file.slice(REPLAY_DIRECTORY.length + 1, -".json".length);
    if (
      !legacy &&
      (!file.endsWith(".json") || (owners !== undefined && !owners.has(source)))
    ) {
      errors.push(
        `${file}: Replay file names an unregistered source, expected ${replayFile("<source>")}`,
      );
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      errors.push(`${file}: Replay declarations must be valid JSON`);
      continue;
    }
    if (!Array.isArray(parsed)) {
      errors.push(`${file}: Replay declarations must be an array`);
      continue;
    }
    let previous = 0;
    for (const entry of parsed) {
      if (!isParserReplayDeclaration(entry)) {
        errors.push(
          `${file}: Every replay declaration requires a source, positive parserVersion, and a pending enrolment wave or typed no-stored-row-effect reason with explanation`,
        );
        continue;
      }
      if (!legacy && entry.source !== source) {
        errors.push(
          `${file}: Expected source ${source}, found ${entry.source}`,
        );
        continue;
      }
      const identity = `${entry.source}:${entry.parserVersion}`;
      if (declarations.has(identity)) {
        errors.push(`${file}: Duplicate replay declaration for ${identity}`);
      } else if (!legacy && entry.parserVersion < previous) {
        errors.push(`${file}: Sort declarations by ascending parserVersion`);
      }
      previous = entry.parserVersion;
      declarations.set(identity, entry);
    }
  }
  return { declarations, errors };
};

type CompareReplayDeclarationsOptions = {
  base: SourceTree;
  head: SourceTree;
  owners: ReadonlyMap<string, SourceOwner>;
};

const compareReplayDeclarations = ({
  base,
  head,
  owners,
}: CompareReplayDeclarationsOptions) => {
  const history = readReplayDeclarations(base);
  const replay = readReplayDeclarations(head, owners);
  const errors = [...history.errors, ...replay.errors];
  for (const [identity, { source }] of history.declarations) {
    if (!replay.declarations.has(identity)) {
      errors.push(
        `${replayFile(source)}: Removed replay declaration for ${identity}`,
      );
    }
  }
  return { declarations: replay.declarations, errors };
};

export const IDENTIFIER_RETYPES_PATH =
  "apps/api/src/lib/case-law/identifier-retypes.json";

type IdentifierRetypeIdentity = {
  adapterKey: string;
  sinceParserVersion: number;
  from: string;
  to: string;
};

const isIdentifierRetype = (
  value: unknown,
): value is IdentifierRetypeIdentity =>
  typeof value === "object" &&
  value !== null &&
  "adapterKey" in value &&
  typeof value.adapterKey === "string" &&
  "sinceParserVersion" in value &&
  typeof value.sinceParserVersion === "number" &&
  Number.isSafeInteger(value.sinceParserVersion) &&
  "from" in value &&
  typeof value.from === "string" &&
  "to" in value &&
  typeof value.to === "string";

type ReadIdentifierRetypesResult = {
  retypes: readonly IdentifierRetypeIdentity[];
  errors: string[];
};
const readIdentifierRetypes = (
  tree: SourceTree,
): ReadIdentifierRetypesResult => {
  const source = tree.get(IDENTIFIER_RETYPES_PATH);
  // A tree without the list declares no retypes.
  if (source === undefined) {
    return { retypes: [], errors: [] };
  }
  // The guard imports no packages; the API module validates the full entry.
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { retypes: [], errors: ["Identifier retypes must be valid JSON"] };
  }
  if (!Array.isArray(parsed)) {
    return { retypes: [], errors: ["Identifier retypes must be an array"] };
  }
  const retypes = parsed.filter(isIdentifierRetype);
  return {
    retypes,
    errors:
      retypes.length === parsed.length
        ? []
        : [
            "Every identifier retype requires an adapterKey, an integer sinceParserVersion, and from and to types",
          ],
  };
};

const retypeName = ({ adapterKey, from, to }: IdentifierRetypeIdentity) =>
  `${adapterKey}:${from}->${to}`;

/**
 * A retype starts where its source's parser moved the value, so an added or
 * moved entry must name the version this change bumps its source to. An
 * unchanged entry keeps the version it was added at.
 */
const identifierRetypeErrors = (
  base: SourceTree,
  head: SourceTree,
  before: ReadonlyMap<string, SourceOwner>,
  after: ReadonlyMap<string, SourceOwner>,
): string[] => {
  const previous = readIdentifierRetypes(base);
  const current = readIdentifierRetypes(head);
  const earlier = new Map(
    previous.retypes.map((retype) => [
      retypeName(retype),
      retype.sinceParserVersion,
    ]),
  );
  const errors = [...current.errors];
  const names = new Set<string>();
  for (const retype of current.retypes) {
    const name = retypeName(retype);
    if (names.has(name)) {
      errors.push(`Duplicate identifier retype ${name}`);
    }
    names.add(name);
    if (earlier.get(name) === retype.sinceParserVersion) {
      continue;
    }
    const headVersion = after.get(retype.adapterKey)?.version;
    if (headVersion === undefined) {
      errors.push(
        `Identifier retype ${name} names unregistered source ${retype.adapterKey}`,
      );
      continue;
    }
    const baseVersion = before.get(retype.adapterKey)?.version;
    if (
      retype.sinceParserVersion !== headVersion ||
      (baseVersion !== undefined && retype.sinceParserVersion <= baseVersion)
    ) {
      errors.push(
        `${retype.adapterKey}: identifier retype ${name} since parser version ${retype.sinceParserVersion} must equal parser version ${headVersion} and exceed base ${baseVersion ?? "none"}`,
      );
    }
  }
  return errors;
};

const OUTPUT_SHAPING_ROOTS = [
  ADAPTER_DIRECTORY,
  LEGISLATION_ADAPTER_DIRECTORY,
  ...PARSER_DIRECTORIES,
  CASE_LAW_DIRECTORY,
  "packages/case-law-adapters/",
  "packages/case-law-ingestion-core/",
  "packages/case-law-parsers/",
  "packages/legal-ast/",
  "packages/text-normalize/",
  "packages/sha256/",
];
// A new marker stands in for a bump only once prove-unchanged-parser-output.ts
// (the parser-output-proof CI step) shows every source it speaks for parsing
// its fixtures identically; a source without fixtures takes the bump.
const OUTPUT_UNCHANGED =
  /^\s*\/\/\s*parser-output-unchanged:\s+(?:\[([a-z\d-]+)\]\s+\S.*|(?!\[)(\S.*))$/u;
const transpiler = new Bun.Transpiler({ loader: "ts" });
const jsxTranspiler = new Bun.Transpiler({ loader: "tsx" });

export type SourceTree = ReadonlyMap<string, string>;
export type ParserOutputBoundary = {
  path: string;
  reason: string;
};
export type ParserPackageBoundary = {
  specifier: string;
  reason: string;
};
type StaticValue =
  | { type: "number"; file: string; name: string; value: number }
  | {
      type: "map";
      file: string;
      name: string;
      entries: ReadonlyMap<string, string>;
    };
/** A declared varchar width a parser reads through `getColumns(table)`. */
type ColumnWidthRead = {
  /** The module the parser imports the table from. */
  module: string;
  /** The module declaring the table. */
  file: string;
  table: string;
  column: string;
  width: number;
};

type SourceOwner = {
  /** Module imported by a live entry in ADAPTER_REGISTRY or IMPORT_REGISTRY. */
  module: string;
  version: number;
  /** Output-affecting source files reached from this registered adapter. */
  parsers: ReadonlySet<string>;
  /** npm packages imported anywhere in the module's closure. */
  packages: ReadonlySet<string>;
  /** Schema declarations its parser files read, by declaration. */
  schemaReads: ReadonlyMap<string, ColumnWidthRead>;
};

/**
 * A version an imported module stamps on records of its own (a collection
 * enrichment cache), declared as a bare constant. It versions what that
 * module's closure reads, the way a registry entry's version does.
 */
type RecordVersionOwner = SourceOwner & {
  /** The constant, named where the guard reports it. */
  name: string;
  /** The file that declares the constant. */
  file: string;
  /** The registered source modules whose output carries these records. */
  stampedIn: readonly string[];
};

/**
 * A derived producer's closure, versioned by its declared constant. No
 * registered source stamps it: the producer derives it from every source's
 * output.
 */
type DerivedOutputOwner = Omit<RecordVersionOwner, "stampedIn">;

/** A dependency patch that `patchedDependencies` applies. */
type DependencyPatch = {
  /** The patch file, as the root manifest names it. */
  file: string;
  /** The manifest entry and the patch content: any change to either counts. */
  identity: string;
};

type DependencyPatchesResult = {
  /** By patched package name. */
  patches: ReadonlyMap<string, DependencyPatch>;
  errors: readonly string[];
};

type RegisteredParserSource = {
  registry: string;
  key: string;
  module: string;
};

type SourceOwnersResult = {
  owners: ReadonlyMap<string, SourceOwner>;
  /** By declaring file and sorted stamped-in modules. */
  recordOwners: ReadonlyMap<string, RecordVersionOwner>;
  registeredSources: readonly RegisteredParserSource[];
  parserFiles: ReadonlySet<string>;
  errors: readonly string[];
  registryErrors: readonly string[];
};

type MapEntriesOptions = {
  file: string;
  name: string;
  expression: string;
  seen: Set<string>;
};

type SpreadEntriesOptions = {
  file: string;
  name: string;
  seen: Set<string>;
};

type StaticTreeOptions = {
  boundaries: readonly ParserOutputBoundary[];
  packageBoundaries?: readonly ParserPackageBoundary[];
  purpose?: "parser-output" | "dependency-graph";
};

const CLOSING_BRACKETS = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

/**
 * The top-level, comma-separated parts between the bracket at `open` and its
 * match in transpiled code. Text it cannot balance (a template literal
 * substitution, a regular expression with brackets) resolves to nothing.
 */
const bracketParts = (
  text: string,
  open: number,
): readonly string[] | undefined => {
  if (!CLOSING_BRACKETS.has(text.charAt(open))) {
    return undefined;
  }
  const stack: string[] = [];
  const parts: string[] = [];
  let start = open + 1;
  for (let index = open; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === '"' || char === "'" || char === "`") {
      index += 1;
      while (index < text.length && text.charAt(index) !== char) {
        if (char === "`" && text.startsWith("${", index)) {
          return undefined;
        }
        index += text.charAt(index) === "\\" ? 2 : 1;
      }
      continue;
    }
    const closing = CLOSING_BRACKETS.get(char);
    if (closing !== undefined) {
      stack.push(closing);
    } else if (char === ")" || char === "]" || char === "}") {
      if (stack.pop() !== char) {
        return undefined;
      }
      if (stack.length === 0) {
        parts.push(text.slice(start, index));
        return parts.map((part) => part.trim()).filter(Boolean);
      }
    } else if (char === "," && stack.length === 1) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return undefined;
};

// Only source is read: no importing the registry, adapter initialization,
// dependencies, fixtures, or publisher clients into this check.
class StaticTree {
  private readonly importErrors = new Set<string>();
  private readonly versionDeclarations = new Map<string, Set<string>>();
  /** Record versions by constant identity, with the files that stamp them. */
  private readonly recordVersions = new Map<
    string,
    { name: string; file: string; version: number; stampedIn: Set<string> }
  >();
  private readonly codeCache = new Map<string, string>();
  private readonly closureCache = new Map<string, Set<string>>();
  private readonly outputBoundaries: ReadonlySet<string>;
  private readonly packageBoundaries: ReadonlySet<string>;
  private readonly stopsAtDatabase: boolean;
  private readonly schemaErrors = new Set<string>();
  private readonly schemaReadCache = new Map<
    string,
    readonly ColumnWidthRead[]
  >();

  readonly files: SourceTree;

  constructor(
    files: SourceTree,
    {
      boundaries,
      packageBoundaries = [],
      purpose = "parser-output",
    }: StaticTreeOptions,
  ) {
    this.files = files;
    this.outputBoundaries = new Set([
      ...boundaries.map(({ path: file }) => file),
      ...(purpose === "parser-output" ? [PARSER_REGISTRY_OUTPUT] : []),
    ]);
    this.packageBoundaries = new Set(
      packageBoundaries.map(({ specifier }) => specifier),
    );
    this.stopsAtDatabase = purpose === "parser-output";
  }

  code(file: string): string {
    const cached = this.codeCache.get(file);
    if (cached !== undefined) {
      return cached;
    }
    const source = this.files.get(file);
    if (source === undefined || !/\.[cm]?[jt]sx?$/u.test(file)) {
      return "";
    }
    const code = (
      file.endsWith("x") ? jsxTranspiler : transpiler
    ).transformSync(source);
    this.codeCache.set(file, code);
    return code;
  }

  resolve(file: string, specifier: string): string | undefined {
    let target: string;
    if (specifier.startsWith("@/api/")) {
      target = `apps/api/src/${specifier.slice("@/api/".length)}`;
    } else if (specifier.startsWith(".")) {
      target = path.posix.normalize(
        path.posix.join(path.posix.dirname(file), specifier),
      );
    } else if (specifier.startsWith("@stll/")) {
      const [name, ...subpath] = specifier.slice("@stll/".length).split("/");
      if (name === undefined) {
        return undefined;
      }
      const root = `packages/${name}`;
      const manifestSource = this.files.get(`${root}/package.json`);
      if (manifestSource === undefined) {
        return undefined;
      }
      const manifest: unknown = JSON.parse(manifestSource);
      if (
        typeof manifest !== "object" ||
        manifest === null ||
        !("exports" in manifest)
      ) {
        return undefined;
      }
      const exports = manifest.exports;
      const exportKey = subpath.length === 0 ? "." : `./${subpath.join("/")}`;
      let entry: unknown;
      if (typeof exports === "string" && exportKey === ".") {
        entry = exports;
      } else if (typeof exports === "object" && exports !== null) {
        entry = Reflect.get(exports, exportKey);
      }
      if (typeof entry === "object" && entry !== null) {
        entry =
          Reflect.get(entry, "bun") ??
          Reflect.get(entry, "import") ??
          Reflect.get(entry, "default") ??
          Reflect.get(entry, "types");
      }
      if (typeof entry !== "string") {
        return undefined;
      }
      target = path.posix.join(root, entry);
    } else {
      return undefined;
    }
    return [
      target,
      target.replace(/\.js$/u, ".ts"),
      `${target}.ts`,
      `${target}.tsx`,
      `${target}/index.ts`,
      `${target}/index.js`,
    ].find((candidate) => this.files.has(candidate));
  }

  imports(file: string): string[] {
    const source = this.files.get(file);
    if (source === undefined || !/\.[cm]?[jt]sx?$/u.test(file)) {
      return [];
    }
    return (file.endsWith("x") ? jsxTranspiler : transpiler)
      .scanImports(source)
      .flatMap(({ path: specifier }) => {
        const target = this.resolve(file, specifier);
        if (
          target === undefined &&
          (specifier.startsWith(".") ||
            specifier.startsWith("@/api/") ||
            (specifier.startsWith("@stll/") &&
              // Only packages/ is resolved; an app-hosted package fails closed.
              ["packages", "apps"].some((workspace) =>
                this.files.has(
                  `${workspace}/${specifier.slice("@stll/".length).split("/").at(0) ?? ""}/package.json`,
                ),
              )))
        ) {
          this.importErrors.add(
            `Unresolved repository import ${specifier} in ${file}`,
          );
        }
        return target === undefined ? [] : [target];
      });
  }

  closure(file: string): Set<string> {
    const cached = this.closureCache.get(file);
    if (cached !== undefined) {
      return cached;
    }
    const files = new Set<string>();
    const queue = [file];
    while (queue.length > 0) {
      const current = queue.pop();
      if (
        current === undefined ||
        files.has(current) ||
        this.outputBoundaries.has(current) ||
        (this.stopsAtDatabase && current.startsWith(DATABASE_DIRECTORY))
      ) {
        continue;
      }
      files.add(current);
      for (const item of this.imports(current)) {
        queue.push(item);
      }
    }
    this.closureCache.set(file, files);
    return files;
  }

  namedImport(
    file: string,
    local: string,
  ): { module: string; name: string } | undefined {
    for (const match of this.code(file).matchAll(
      /import\s*\{([^}]+)\}\s*from\s*"([^"]+)"/gu,
    )) {
      const [, bindings, specifier] = match;
      if (bindings === undefined || specifier === undefined) {
        continue;
      }
      for (const binding of bindings.split(",")) {
        // The transpiler normalizes whitespace around import aliases.
        const [name, alias] = binding.trim().split(" as ");
        if ((alias ?? name) !== local || name === undefined) {
          continue;
        }
        const module = this.resolve(file, specifier);
        if (module !== undefined) {
          return { module, name };
        }
      }
    }
    return undefined;
  }

  private mapEntries({
    file,
    name,
    expression,
    seen,
  }: MapEntriesOptions): StaticValue | undefined {
    const end = expression.indexOf("}");
    if (end === -1) {
      return undefined;
    }
    const entries = new Map<string, string>();
    for (const property of expression.slice(1, end).split(",")) {
      const trimmed = property.trim();
      if (trimmed === "") {
        continue;
      }
      const spread = /^\.\.\.(\w+)$/u.exec(trimmed)?.at(1);
      if (spread !== undefined) {
        const spreadEntries = this.spreadEntries({
          file,
          name: spread,
          seen,
        });
        if (spreadEntries === undefined) {
          return undefined;
        }
        for (const [key, value] of spreadEntries) {
          if (entries.has(key)) {
            return undefined;
          }
          entries.set(key, value);
        }
        continue;
      }
      const entry =
        /^\s*(?:\[([\w.]+)\]|"([^"]+)"|([\w]+))\s*:\s*("[^"]*"|[\w]+)\s*$/u.exec(
          property,
        );
      const key = entry === null ? undefined : this.mapKey(file, entry);
      const value = entry?.at(4);
      if (key === undefined || value === undefined || entries.has(key)) {
        return undefined;
      }
      entries.set(key, value);
    }
    return { type: "map", file, name, entries };
  }

  private spreadEntries({
    file,
    name,
    seen,
  }: SpreadEntriesOptions): ReadonlyMap<string, string> | undefined {
    const imported = this.namedImport(file, name);
    if (imported === undefined) {
      return undefined;
    }
    const value = this.value(imported.module, imported.name, seen);
    return value?.type === "map" ? value.entries : undefined;
  }

  private mapKey(file: string, entry: RegExpExecArray): string | undefined {
    const computedKey = entry.at(1);
    const literalKey = entry.at(2);
    const propertyKey = entry.at(3);
    if (literalKey !== undefined) {
      return JSON.stringify(literalKey);
    }
    if (propertyKey !== undefined) {
      return propertyKey;
    }
    if (computedKey === undefined) {
      return undefined;
    }
    return JSON.stringify(this.key(file, computedKey) ?? computedKey);
  }

  value(
    file: string,
    name: string,
    seen = new Set<string>(),
  ): StaticValue | undefined {
    const found = this.declaration(file, name, seen);
    if (found === undefined) {
      return undefined;
    }
    const number = /^(\d+)\s*;/u.exec(found.expression)?.at(1);
    if (number !== undefined) {
      return { ...found, type: "number", value: Number(number) };
    }
    if (found.expression.startsWith("{")) {
      return this.mapEntries({ ...found, seen });
    }
    return undefined;
  }

  /** The initializer a binding is declared with, through imports and re-exports. */
  declaration(
    file: string,
    name: string,
    seen = new Set<string>(),
  ): { file: string; name: string; expression: string } | undefined {
    const identity = `${file}::${name}`;
    if (seen.has(identity)) {
      return undefined;
    }
    seen.add(identity);
    const code = this.code(file);
    const declaration = new RegExp(
      `\\b(?:const|let|var)\\s+${name}\\s*=\\s*`,
      "u",
    ).exec(code);
    if (declaration !== null) {
      return {
        file,
        name,
        expression: code.slice(declaration.index + declaration[0].length),
      };
    }
    const imported = this.namedImport(file, name);
    if (imported !== undefined) {
      return this.declaration(imported.module, imported.name, seen);
    }
    for (const match of code.matchAll(
      /export\s*(?:\*|\{([^}]+)\})\s*from\s*"([^"]+)"/gu,
    )) {
      const [, bindings, specifier] = match;
      if (specifier === undefined) {
        continue;
      }
      const exported =
        bindings === undefined
          ? name
          : bindings
              .split(",")
              .map((binding) => binding.trim())
              .find((binding) => binding === name);
      if (exported === undefined) {
        continue;
      }
      const module = this.resolve(file, specifier);
      if (module === undefined) {
        continue;
      }
      const found = this.declaration(module, exported, seen);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  key(file: string, expression: string): string | undefined {
    if (expression.startsWith('"')) {
      return JSON.parse(expression);
    }
    const [constant, member] = expression.split(".");
    if (constant === undefined || member === undefined) {
      return undefined;
    }
    const values = this.value(file, constant);
    const literal =
      values?.type === "map" ? values.entries.get(member) : undefined;
    return literal?.startsWith('"') ? JSON.parse(literal) : undefined;
  }

  version(module: string, sourceKey: string): number | undefined {
    const versions = new Set<number>();
    for (const file of this.closure(module)) {
      if (
        !ADAPTER_DIRECTORIES.some((directory) => file.startsWith(directory))
      ) {
        continue;
      }
      for (const match of this.code(file).matchAll(
        /\bparserVersion\s*:\s*(\w+)(?:\s*\[\s*([\w.]+)\s*\])?/gu,
      )) {
        const [, constant, index] = match;
        if (constant === undefined) {
          return undefined;
        }
        const value = this.value(file, constant);
        let version: number | undefined;
        if (value !== undefined) {
          const declarations =
            this.versionDeclarations.get(value.file) ?? new Set<string>();
          declarations.add(value.name);
          this.versionDeclarations.set(value.file, declarations);
        }
        if (index === undefined && value?.type === "number") {
          // A bare constant in an imported module versions that module's own
          // records (e.g. collection enrichment), not this source's decisions;
          // it is checked as a record version of its own.
          if (file !== module) {
            const identity = `${value.file}::${value.name}`;
            const record = this.recordVersions.get(identity) ?? {
              name: value.name,
              file: value.file,
              version: value.value,
              stampedIn: new Set<string>(),
            };
            record.stampedIn.add(module);
            this.recordVersions.set(identity, record);
            continue;
          }
          version = value.value;
        } else if (index !== undefined && value?.type === "map") {
          const key = index.endsWith(".key")
            ? sourceKey
            : this.key(file, index);
          // An imported adapter declares its own source's version; that one
          // versions another source, not this one.
          if (key !== undefined && key !== sourceKey) {
            continue;
          }
          for (const [entryKey, entryValue] of value.entries) {
            if (
              this.key(value.file, entryKey) === key &&
              /^\d+$/u.test(entryValue)
            ) {
              version = Number(entryValue);
            }
          }
        }
        if (
          version === undefined ||
          !Number.isSafeInteger(version) ||
          version < 1
        ) {
          return undefined;
        }
        versions.add(version);
      }
    }
    return versions.size === 1 ? versions.values().next().value : undefined;
  }

  comparableSource(file: string): string | undefined {
    let source = this.files.get(file);
    if (source === undefined) {
      return undefined;
    }
    // Version declarations may share a module with parser helpers. Ignore only
    // their numeric values, so a bump does not demand another bump elsewhere.
    for (const name of this.versionDeclarations.get(file) ?? []) {
      const declaration = `\\b(?:const|let|var)\\s+${name}(?:\\s*:[^=;]+)?\\s*=\\s*`;
      source = source.replace(
        new RegExp(`(${declaration})\\d+\\b`, "u"),
        (_, start: string) => `${start}0`,
      );
      source = source.replace(
        new RegExp(`(${declaration}\\{)([^}]*)(\\})`, "u"),
        (_, start: string, properties: string, end: string) =>
          `${start}${properties.replace(/(:\s*)\d+\b/gu, (_number, colon: string) => `${colon}0`)}${end}`,
      );
    }
    return printedCode(file, source);
  }

  /**
   * The column widths a parser file reads from the database layer. Any other
   * read of it fails closed: the guard cannot tell what that read shapes.
   */
  schemaReads(file: string): readonly ColumnWidthRead[] {
    const cached = this.schemaReadCache.get(file);
    if (cached !== undefined) {
      return cached;
    }
    const reads: ColumnWidthRead[] = [];
    this.schemaReadCache.set(file, reads);
    const source = this.files.get(file);
    if (source === undefined || !SOURCE_MODULE.test(file)) {
      return reads;
    }
    const modules = new Map<string, string>();
    for (const { path: specifier } of (file.endsWith("x")
      ? jsxTranspiler
      : transpiler
    ).scanImports(source)) {
      const module = this.resolve(file, specifier);
      if (module?.startsWith(DATABASE_DIRECTORY)) {
        modules.set(specifier, module);
      }
    }
    if (modules.size === 0) {
      return reads;
    }
    const fail = (detail: string) => {
      this.schemaErrors.add(
        `${file} ${detail}; parser files may read the database layer only as getColumns(table).column.length`,
      );
    };
    const code = this.code(file);
    let body = code;
    const bindings: { local: string; name: string; module: string }[] = [];
    const getters: string[] = [];
    for (const [statement, names = "", specifier = ""] of code.matchAll(
      /import\s*\{([^}]+)\}\s*from\s*"([^"]+)"/gu,
    )) {
      const module = modules.get(specifier);
      if (module === undefined && specifier !== "drizzle-orm") {
        continue;
      }
      body = body.replace(statement, "");
      for (const binding of names.split(",")) {
        // The transpiler normalizes whitespace around import aliases.
        const [name = "", alias] = binding.trim().split(" as ");
        if (module !== undefined) {
          bindings.push({ local: alias ?? name, name, module });
        } else if (name === "getColumns") {
          getters.push(alias ?? name);
        }
      }
    }
    for (const specifier of modules.keys()) {
      if (body.includes(JSON.stringify(specifier))) {
        fail(`imports ${specifier} in a form the guard cannot follow`);
      }
    }
    for (const { local, name, module } of bindings) {
      const read = new RegExp(
        `\\b(?:${getters.join("|")})\\(\\s*${local}\\s*\\)\\.([$\\w]+)\\.length\\b`,
        "gu",
      );
      for (const [, column = ""] of getters.length === 0
        ? []
        : body.matchAll(read)) {
        const width = this.columnWidth(module, name, column);
        if (width.type === "failed") {
          fail(`reads ${name}.${column}.length, but ${width.detail}`);
          continue;
        }
        reads.push(width.read);
      }
      const rest = getters.length === 0 ? body : body.replace(read, "");
      if (new RegExp(`(?<![$\\w.])${local}(?![$\\w])`, "u").test(rest)) {
        fail(`reads ${name} from ${module} in a form the guard cannot resolve`);
      }
    }
    return reads;
  }

  /** The varchar or char width a table declaration gives one column. */
  private columnWidth(
    module: string,
    table: string,
    column: string,
  ):
    { type: "ok"; read: ColumnWidthRead } | { type: "failed"; detail: string } {
    const declaration = this.declaration(module, table);
    if (declaration === undefined) {
      return { type: "failed", detail: `${module} declares no ${table}` };
    }
    const { file, expression } = declaration;
    const call = /^(?:[$\w]+\.)?pgTable\(\s*"[^"]*"\s*,\s*/u.exec(expression);
    const columns =
      call === null ? undefined : bracketParts(expression, call[0].length);
    if (
      columns === undefined ||
      expression.charAt(call?.[0].length ?? 0) !== "{"
    ) {
      return {
        type: "failed",
        detail: `${file} does not declare ${table} as pgTable(name, { columns })`,
      };
    }
    const initializer = columns
      .map((part) =>
        new RegExp(`^(?:${column}|"${column}")\\s*:\\s*([\\s\\S]*)$`, "u")
          .exec(part)
          ?.at(1),
      )
      .find((value) => value !== undefined);
    const builder =
      initializer === undefined
        ? null
        : /^(?:[$\w]+\.)?(?:varchar|char)\(/u.exec(initializer);
    const config =
      initializer === undefined || builder === null
        ? undefined
        : bracketParts(initializer, builder[0].length - 1)?.find((part) =>
            part.startsWith("{"),
          );
    const length = (config === undefined ? undefined : bracketParts(config, 0))
      ?.map((part) => /^length\s*:\s*([$\w]+)$/u.exec(part)?.at(1))
      .find((value) => value !== undefined);
    if (length === undefined) {
      return {
        type: "failed",
        detail: `${file} declares no literal varchar or char length for ${table}.${column}`,
      };
    }
    const constant = /^\d+$/u.test(length)
      ? { type: "number", value: Number(length) }
      : this.value(file, length);
    const width = constant?.type === "number" ? constant.value : Number.NaN;
    if (!Number.isSafeInteger(width) || width < 1) {
      return {
        type: "failed",
        detail: `the width ${length} of ${table}.${column} in ${file} is not a positive integer constant`,
      };
    }
    return { type: "ok", read: { module, file, table, column, width } };
  }

  /**
   * The npm packages a module imports by name, at run time, except through a
   * reviewed package boundary specifier.
   */
  packageImports(file: string): string[] {
    const source = this.files.get(file);
    if (source === undefined || !SOURCE_MODULE.test(file)) {
      return [];
    }
    return (file.endsWith("x") ? jsxTranspiler : transpiler)
      .scanImports(source)
      .flatMap(({ path: specifier }) => {
        if (
          specifier.startsWith(".") ||
          specifier.startsWith("@/") ||
          /^(?:node|bun):/u.test(specifier) ||
          this.packageBoundaries.has(specifier) ||
          this.resolve(file, specifier) !== undefined
        ) {
          return [];
        }
        const [scope = "", name = ""] = specifier.split("/");
        return [scope.startsWith("@") ? `${scope}/${name}` : scope];
      });
  }

  /**
   * What a module's output depends on: its output-shaping files, packages
   * and the schema declarations those files read.
   */
  outputOf(
    module: string,
    {
      extraRoots = [],
      readsSchema = true,
    }: {
      /** Roots counted as output-shaping beyond {@link OUTPUT_SHAPING_ROOTS}. */
      extraRoots?: readonly string[];
      /**
       * Whether its files are parser files, which may read the schema only
       * for column widths. A derived producer writes through the database
       * layer by design; its closure stops there, and its widths are not a
       * parse's.
       */
      readsSchema?: boolean;
    } = {},
  ): Pick<SourceOwner, "parsers" | "packages" | "schemaReads"> {
    const parsers = new Set<string>();
    const packages = new Set<string>();
    for (const file of this.closure(module)) {
      for (const name of this.packageImports(file)) {
        packages.add(name);
      }
      // Adapter-local assemblers, stored-raw decoders and case-law helpers
      // determine output even when no dedicated parser module exists; the
      // roots that boundaries may not enter are the roots that count.
      if (
        [...OUTPUT_SHAPING_ROOTS, ...extraRoots].some((root) =>
          file.startsWith(root),
        ) &&
        !SEARCH_ONLY_CASE_LAW_MODULES.has(file)
      ) {
        parsers.add(file);
      }
      if (PARSER_DIRECTORIES.some((directory) => file.startsWith(directory))) {
        for (const dependency of this.closure(file)) {
          parsers.add(dependency);
        }
      }
    }
    const schemaReads = new Map<string, ColumnWidthRead>();
    for (const file of readsSchema ? parsers : []) {
      for (const read of this.schemaReads(file)) {
        // Keyed by what the parser imports, so moving a table between schema
        // modules still compares its widths.
        schemaReads.set(`${read.module}:${read.table}.${read.column}`, read);
      }
    }
    return { parsers, packages, schemaReads };
  }

  /**
   * The dependency patches the root manifest applies, by package. A patch it
   * names that the tree does not hold, or an entry naming no package, fails
   * closed. A patch editing type declarations only is left out, as if the
   * package were unpatched.
   */
  dependencyPatches(): DependencyPatchesResult {
    const patches = new Map<string, DependencyPatch>();
    const source = this.files.get(ROOT_MANIFEST);
    if (source === undefined) {
      return { patches, errors: [] };
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(source);
    } catch {
      return { patches, errors: [`Cannot parse ${ROOT_MANIFEST}`] };
    }
    const entries =
      typeof manifest === "object" && manifest !== null
        ? Reflect.get(manifest, "patchedDependencies")
        : undefined;
    if (entries === undefined) {
      return { patches, errors: [] };
    }
    if (typeof entries !== "object" || entries === null) {
      return {
        patches,
        errors: [`${ROOT_MANIFEST} patchedDependencies is not an object`],
      };
    }
    const errors: string[] = [];
    for (const [entry, file] of Object.entries(entries)) {
      const at = entry.lastIndexOf("@");
      const patch = typeof file === "string" ? this.files.get(file) : undefined;
      if (at <= 0 || typeof file !== "string" || patch === undefined) {
        errors.push(
          `${ROOT_MANIFEST} patchedDependencies entry ${entry} names no package and patch file the tree holds`,
        );
        continue;
      }
      if (patchEditsOnlyDeclarations(patch)) {
        continue;
      }
      patches.set(entry.slice(0, at), {
        file,
        identity: `${entry}\n${patch}`,
      });
    }
    return { patches, errors };
  }

  owners(): SourceOwnersResult {
    const owners = new Map<string, SourceOwner>();
    const errors: string[] = [];
    for (const registry of ["ADAPTER_REGISTRY", "IMPORT_REGISTRY"]) {
      const entries = this.value(REGISTRY_PATH, registry);
      if (entries?.type !== "map") {
        errors.push(`Cannot statically read ${registry} in ${REGISTRY_PATH}`);
        continue;
      }
      for (const [keyExpression, binding] of entries.entries) {
        const key = this.key(REGISTRY_PATH, keyExpression);
        const imported = this.namedImport(REGISTRY_PATH, binding);
        const version =
          key === undefined || imported === undefined
            ? undefined
            : this.version(imported.module, key);
        if (
          key === undefined ||
          imported === undefined ||
          version === undefined
        ) {
          errors.push(
            `Registry entry ${keyExpression} has no resolvable adapter or parser version`,
          );
          continue;
        }
        owners.set(key, {
          module: imported.module,
          version,
          ...this.outputOf(imported.module),
        });
      }
    }
    const recordOwners = new Map<string, RecordVersionOwner>();
    for (const {
      name,
      file,
      version,
      stampedIn,
    } of this.recordVersions.values()) {
      const identity = JSON.stringify([file, [...stampedIn].toSorted()]);
      if (!Number.isSafeInteger(version) || version < 1) {
        errors.push(
          `Record version ${name} in ${file} is not a positive integer`,
        );
        continue;
      }
      if (recordOwners.has(identity)) {
        errors.push(
          `Record version stream in ${file} stamped by ${[...stampedIn].toSorted().join(", ")} has multiple declarations; keep one version constant for this stream`,
        );
        continue;
      }
      // The declaration's own closure determines the record output; the
      // stamping modules identify which semantic stream owns that version.
      recordOwners.set(identity, {
        module: [...stampedIn].toSorted().join(", "),
        version,
        ...this.outputOf(file),
        name,
        file,
        stampedIn: [...stampedIn].toSorted(),
      });
    }
    for (const item of [...this.importErrors, ...this.schemaErrors]) {
      errors.push(item);
    }
    const registeredSources: RegisteredParserSource[] = [];
    const parserFiles = new Set<string>();
    const registryErrors: string[] = [];
    for (const [registry, file, name] of [
      ["case-law-crawl", REGISTRY_PATH, "ADAPTER_REGISTRY"],
      ["case-law-import", REGISTRY_PATH, "IMPORT_REGISTRY"],
      [
        "legislation",
        LEGISLATION_REGISTRY_PATH,
        "LEGISLATION_ADAPTER_REGISTRY",
      ],
    ] as const) {
      const entries = this.value(file, name);
      if (entries?.type !== "map") {
        registryErrors.push(`Cannot statically read ${name} in ${file}`);
        continue;
      }
      for (const [keyExpression, binding] of entries.entries) {
        const key = this.key(file, keyExpression);
        const imported = this.namedImport(file, binding);
        if (key === undefined || imported === undefined) {
          registryErrors.push(
            `Registry entry ${keyExpression} has no resolvable module in ${file}`,
          );
          continue;
        }
        registeredSources.push({ registry, key, module: imported.module });
        for (const source of this.closure(imported.module)) {
          if (
            source.startsWith(ADAPTER_DIRECTORY) ||
            source.startsWith(LEGISLATION_ADAPTER_DIRECTORY) ||
            PARSER_DIRECTORIES.some((directory) =>
              source.startsWith(directory),
            ) ||
            (source.startsWith(LEGISLATION_DIRECTORY) &&
              source.includes("/parsers/"))
          ) {
            parserFiles.add(source);
          }
        }
      }
    }
    for (const item of this.importErrors) {
      registryErrors.push(item);
    }
    return {
      owners,
      recordOwners,
      registeredSources,
      parserFiles,
      errors,
      registryErrors,
    };
  }

  /**
   * The {@link DERIVED_OUTPUT_VERSIONS} this tree declares, by key. A tree
   * that holds neither the producer nor the version file declares none (a
   * base from before the declaration, or a guard fixture); the repository's
   * own check requires every one in its head.
   */
  derivedOwners(): DerivedOwnersResult {
    const owners = new Map<string, DerivedOutputOwner>();
    const errors: string[] = [];
    // `owners()` reports the import errors its traversals found; these
    // closures can reach files it never read.
    const reported = new Set(this.importErrors);
    for (const { key, producer, version } of DERIVED_OUTPUT_VERSIONS) {
      if (!this.files.has(producer) && !this.files.has(version.file)) {
        continue;
      }
      const value = this.value(version.file, version.name);
      if (
        value?.type !== "number" ||
        !Number.isSafeInteger(value.value) ||
        value.value < 1 ||
        !this.files.has(producer)
      ) {
        errors.push(
          `Derived output ${key} needs its producer ${producer} and a positive integer ${version.name} in ${version.file}`,
        );
        continue;
      }
      owners.set(key, {
        module: producer,
        version: value.value,
        ...this.outputOf(producer, {
          extraRoots: DERIVED_OUTPUT_ROOTS,
          readsSchema: false,
        }),
        name: version.name,
        file: version.file,
      });
    }
    for (const item of [...this.importErrors].filter(
      (error) => !reported.has(error),
    )) {
      errors.push(item);
    }
    return { owners, errors };
  }
}

type DerivedOwnersResult = {
  owners: ReadonlyMap<string, DerivedOutputOwner>;
  errors: readonly string[];
};

export const derivedOutputOwners = (files: SourceTree): DerivedOwnersResult =>
  new StaticTree(files, {
    boundaries: PARSER_OUTPUT_BOUNDARIES,
    packageBoundaries: PARSER_PACKAGE_BOUNDARIES,
  }).derivedOwners();

/** Read the registered output owners without importing live adapters. */
export const sourceOwners = (
  files: SourceTree,
  boundaries: readonly ParserOutputBoundary[] = PARSER_OUTPUT_BOUNDARIES,
  packageBoundaries: readonly ParserPackageBoundary[] = PARSER_PACKAGE_BOUNDARIES,
): SourceOwnersResult =>
  new StaticTree(files, { boundaries, packageBoundaries }).owners();

/**
 * The repository modules each file imports by value (static imports and
 * dynamic ones with a literal specifier; type-only imports are erased), and
 * everything a file reaches through them, itself included. The same walk
 * the version guard runs, without its output boundaries, for checks that
 * need the whole reachable graph (the retention projections' independence).
 */
export const valueImportGraph = (files: SourceTree) => {
  const tree = new StaticTree(files, {
    boundaries: [],
    purpose: "dependency-graph",
  });
  return {
    imports: (file: string): readonly string[] => tree.imports(file),
    closure: (file: string): ReadonlySet<string> => tree.closure(file),
  };
};

// Match the original source rather than transpiled output: local types and
// unused imports can be erased, but deleting them still needs a version decision.
const isReexportOnlyModule = (source: string): boolean => {
  const tokenPattern =
    /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*|[{}*,;]/uy;
  const tokens: string[] = [];
  let offset = 0;
  while (offset < source.length) {
    tokenPattern.lastIndex = offset;
    const token = tokenPattern.exec(source)?.at(0);
    if (token === undefined) {
      return false;
    }
    offset = tokenPattern.lastIndex;
    if (
      /^\s/u.test(token) ||
      token.startsWith("//") ||
      token.startsWith("/*")
    ) {
      continue;
    }
    tokens.push(
      token.startsWith('"') || token.startsWith("'") ? '"specifier"' : token,
    );
  }
  const identifier = "[$_\\p{ID_Start}][$_\\u200c\\u200d\\p{ID_Continue}]*";
  const name = `(?:${identifier}|"specifier")`;
  const binding = `(?:type )?${name}(?: as ${name})?`;
  const bindings = `\\{(?: ${binding}(?: , ${binding})*(?: ,)?)? \\}`;
  const reexport = `export (?:type )?(?:\\*|${bindings}) from "specifier"(?: ;)?`;
  return new RegExp(`^(?:${reexport}(?: |$))*$`, "u").test(tokens.join(" "));
};

const withoutOutputUnchangedMarkers = (source: string): string =>
  source
    .split("\n")
    .filter((line) => !OUTPUT_UNCHANGED.test(line))
    .join("\n");

const NAMED_SPECIFIERS =
  /^((?:import|export)(?: type)? \{)([^}]*)(\} from )/gmu;

// Layout, comments, types and the order of names inside one import never
// change what a parser emits, so a formatting-only edit must not demand a
// version bump. Compare the code the transpiler prints, with named
// specifiers sorted; statement order still counts. Source it cannot parse
// compares verbatim, which still demands the bump.
const printedCode = (file: string, source: string): string => {
  const printer = file.endsWith("x") ? jsxTranspiler : transpiler;
  let printed: string;
  try {
    printed = printer.transformSync(source);
  } catch {
    return source;
  }
  return printed.replace(
    NAMED_SPECIFIERS,
    (_, open: string, names: string, close: string) =>
      `${open}${names
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
        .toSorted()
        .join(", ")}${close}`,
  );
};

const LOCATION_DEPENDENT = /\bimport\.meta\b|\b__dirname\b|\b__filename\b/u;
const SOURCE_MODULE = /\.[cm]?[jt]sx?$/u;

const movedParserSources = (
  baseTree: StaticTree,
  headTree: StaticTree,
): ReadonlySet<string> => {
  const base = baseTree.files;
  const head = headTree.files;
  const addedBySource = new Map<string, string[]>();
  for (const [file, source] of head) {
    if (base.has(file) || !SOURCE_MODULE.test(file)) {
      continue;
    }
    const comparable = withoutOutputUnchangedMarkers(source);
    const paths = addedBySource.get(comparable) ?? [];
    paths.push(file);
    addedBySource.set(comparable, paths);
  }

  const moveDestinations = new Map<string, readonly string[]>();
  for (const [file, source] of base) {
    // Code that reads its own location can change output when moved, so it
    // never qualifies as a verbatim move.
    if (
      head.has(file) ||
      !SOURCE_MODULE.test(file) ||
      LOCATION_DEPENDENT.test(source)
    ) {
      continue;
    }
    const destinations = addedBySource.get(
      withoutOutputUnchangedMarkers(source),
    );
    if (destinations === undefined) {
      continue;
    }
    moveDestinations.set(file, destinations);
  }

  const moved = new Set<string>();
  for (const [file, destinations] of moveDestinations) {
    // The text is identical, so both sides scan the same specifiers; each must
    // resolve to the module its base target moved to (or the same module).
    const specifiers = (file.endsWith("x") ? jsxTranspiler : transpiler)
      .scanImports(base.get(file) ?? "")
      .map(({ path: specifier }) => specifier);
    for (const destination of destinations) {
      const sameBindings = specifiers.every((specifier) => {
        const baseTarget = baseTree.resolve(file, specifier);
        const headTarget = headTree.resolve(destination, specifier);
        if (baseTarget === undefined || headTarget === undefined) {
          return baseTarget === headTarget;
        }
        return (moveDestinations.get(baseTarget) ?? [baseTarget]).includes(
          headTarget,
        );
      });
      if (!sameBindings) {
        continue;
      }
      moved.add(file);
      moved.add(destination);
    }
  }
  return moved;
};

type CheckParserVersionsOptions = {
  base: SourceTree;
  head: SourceTree;
  boundaries?: readonly ParserOutputBoundary[];
  packageBoundaries?: readonly ParserPackageBoundary[];
  /**
   * Whether the head must hold every {@link DERIVED_OUTPUT_VERSIONS} owner:
   * true for the repository's own trees, so a renamed producer or version
   * fails rather than leaving its output unguarded.
   */
  requireDerivedOutputs?: boolean;
};

/** A bare npm specifier: a package name and optional subpath. */
const NPM_SPECIFIER = /^(?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*(?:\/[\w.-]+)*$/u;

const packageBoundaryErrors = (
  boundaries: readonly ParserPackageBoundary[],
): string[] => {
  const seen = new Set<string>();
  return boundaries.flatMap(({ specifier, reason }) => {
    const errors: string[] = [];
    if (!NPM_SPECIFIER.test(specifier)) {
      errors.push(
        `Parser package boundary is not a bare npm specifier: ${specifier}`,
      );
    }
    if (reason.trim().length === 0) {
      errors.push(`Parser package boundary ${specifier} needs a reason`);
    }
    if (seen.has(specifier)) {
      errors.push(`Duplicate parser package boundary: ${specifier}`);
    }
    seen.add(specifier);
    return errors;
  });
};

const boundaryErrors = (
  head: SourceTree,
  boundaries: readonly ParserOutputBoundary[],
): string[] =>
  boundaries.flatMap(({ path: file }) => {
    if (!head.has(file)) {
      return [`Parser output boundary does not exist in head tree: ${file}`];
    }
    if (
      file === PARSER_REGISTRY_OUTPUT ||
      file === "packages/case-law-ingestion-core/src/ingestion-constants.ts" ||
      file.startsWith(PARSER_ENTRY_DIRECTORY) ||
      OUTPUT_SHAPING_ROOTS.some((root) => file.startsWith(root))
    ) {
      return [`Parser output boundary lies in an output-shaping root: ${file}`];
    }
    return [];
  });

const sharedRuleTree = (
  tree: StaticTree,
  owners: SourceOwnersResult["owners"],
) => ({
  files: tree.files,
  comparableSource: (file: string) => tree.comparableSource(file),
  owners,
});

const addedUnchangedMarker =
  (base: SourceTree, head: SourceTree) =>
  /**
   * `keyedOnly`: only a marker naming `key` counts. A derived output's
   * producer shares files with parsers, and a marker written for those
   * parsers says nothing about the derived output.
   */
  (file: string, key?: string, keyedOnly = false): boolean => {
    const baseLines = new Set((base.get(file) ?? "").split("\n"));
    return (head.get(file) ?? "").split("\n").some((line) => {
      if (baseLines.has(line)) {
        return false;
      }
      const marker = OUTPUT_UNCHANGED.exec(line);
      const owner = marker?.at(1);
      return (
        marker !== null &&
        (key === undefined ||
          (owner === undefined ? !keyedOnly : owner === key))
      );
    });
  };

type OwnerComparison = {
  key: string;
  /** How the version is named in an error: the source key or the constant. */
  label: string;
  previous: SourceOwner;
  current: SourceOwner;
  /** `derived`: a {@link DERIVED_OUTPUT_VERSIONS} output, waived only by name. */
  scope: "source" | "record" | "derived";
  /** A record stream's stamping source modules, whose output carries it. */
  stampedIn?: readonly string[];
};

/**
 * The derived outputs a change must answer for, compared as record versions
 * are, and the head's declaration errors. A base that declared one wrongly
 * was refused when it merged, so only the head answers for its declarations.
 */
const derivedOutputComparisons = ({
  baseTree,
  headTree,
  requireDerivedOutputs,
}: {
  baseTree: StaticTree;
  headTree: StaticTree;
  requireDerivedOutputs: boolean;
}): { comparisons: OwnerComparison[]; errors: string[] } => {
  const before = baseTree.derivedOwners();
  const after = headTree.derivedOwners();
  const errors = [...after.errors];
  if (requireDerivedOutputs) {
    for (const { key, producer, version } of DERIVED_OUTPUT_VERSIONS) {
      if (!headTree.files.has(producer) && !headTree.files.has(version.file)) {
        errors.push(
          `Derived output ${key} lost its producer ${producer} and its version file; declare where its output is derived now`,
        );
      }
    }
  }
  const comparisons: OwnerComparison[] = [];
  for (const [key, current] of after.owners) {
    const previous = before.owners.get(key);
    // A producer the base does not declare yet has nothing to compare: its
    // rows record no version, and the replay proof reads them as stale.
    if (previous !== undefined) {
      comparisons.push({
        key,
        label: `${key} (${current.name} in ${current.file})`,
        previous,
        current,
        scope: "derived",
      });
    }
  }
  return { comparisons, errors };
};

/** The record version streams both trees declare, compared by identity. */
const recordOwnerComparisons = (
  before: SourceOwnersResult,
  after: SourceOwnersResult,
): OwnerComparison[] =>
  [...after.recordOwners].flatMap<OwnerComparison>(([identity, current]) => {
    const previous = before.recordOwners.get(identity);
    return previous === undefined
      ? []
      : [
          {
            key: current.name.toLowerCase().replaceAll("_", "-"),
            label: `${current.name} in ${current.file}`,
            previous,
            current,
            scope: "record",
            stampedIn: current.stampedIn,
          },
        ];
  });

type ParserVersionCheck = {
  errors: string[];
  /**
   * Sources whose version stayed while a changed file they reach carries a
   * new unchanged-output marker. Each is a claim the fixture diff must prove.
   */
  unchangedClaims: string[];
  /** Record streams whose marker no source that kept its version can prove. */
  unprovableClaims: string[];
};

export const checkParserVersions = (
  options: CheckParserVersionsOptions,
): string[] => readParserVersionCheck(options).errors;

/** Re-export-only modules the head deleted: their callers moved, not their output. */
const deletedReexportModules = (
  base: SourceTree,
  head: SourceTree,
): ReadonlySet<string> =>
  new Set(
    [...base]
      .filter(
        ([file, source]) => !head.has(file) && isReexportOnlyModule(source),
      )
      .map(([file]) => file),
  );

export const readParserVersionCheck = ({
  base,
  head,
  boundaries = PARSER_OUTPUT_BOUNDARIES,
  packageBoundaries = PARSER_PACKAGE_BOUNDARIES,
  requireDerivedOutputs = false,
}: CheckParserVersionsOptions): ParserVersionCheck => {
  const claims = unchangedClaimLedger();
  const baseTree = new StaticTree(base, { boundaries, packageBoundaries });
  const headTree = new StaticTree(head, { boundaries, packageBoundaries });
  const before = baseTree.owners();
  const after = headTree.owners();
  const derived = derivedOutputComparisons({
    baseTree,
    headTree,
    requireDerivedOutputs,
  });
  const replay = compareReplayDeclarations({
    base,
    head,
    owners: after.owners,
  });
  const hasNewUnchangedMarker = addedUnchangedMarker(base, head);
  const sharedRules = compareSharedTextRules({
    base: sharedRuleTree(baseTree, before.owners),
    head: sharedRuleTree(headTree, after.owners),
    hasNewUnchangedMarker,
  });
  const movedSources = movedParserSources(baseTree, headTree);
  const deletedReexports = deletedReexportModules(base, head);
  const basePatches = baseTree.dependencyPatches();
  const headPatches = headTree.dependencyPatches();

  const errors = [
    ...boundaryErrors(head, boundaries),
    ...packageBoundaryErrors(packageBoundaries),
    ...before.errors,
    ...after.errors,
    ...derived.errors,
    ...replay.errors,
    ...identifierRetypeErrors(base, head, before.owners, after.owners),
    ...sharedRules.errors,
    ...basePatches.errors,
    ...headPatches.errors,
  ];

  const compare = (comparison: OwnerComparison): void => {
    const { key, label, previous, current, scope } = comparison;
    if (current.version < previous.version) {
      errors.push(
        `${label}: parser version ${current.version} must not be lower than base ${previous.version}`,
      );
      return;
    }
    const changed = [
      ...new Set([...previous.parsers, ...current.parsers]),
    ].filter(
      (file) =>
        file !== SHARED_TEXT_RULE_VERSIONS_PATH &&
        baseTree.comparableSource(file) !== headTree.comparableSource(file),
    );
    // A patch changes what every module importing its package reads, so it
    // takes a bump no marker can waive; only a reviewed package boundary
    // keeps a package out of `packages`.
    const changedPatches = [
      ...new Set([...previous.packages, ...current.packages]),
    ]
      .toSorted()
      .flatMap((name) => {
        const was = basePatches.patches.get(name);
        const now = headPatches.patches.get(name);
        return was?.identity === now?.identity
          ? []
          : [`${now?.file ?? was?.file ?? PATCH_DIRECTORY} (patches ${name})`];
      });
    // A declaration parsers read in both trees. Adding or dropping a read
    // edits a parser file, which counts on its own; no marker waives a
    // changed declaration, as none waives a changed patch.
    const changedReads = [...current.schemaReads].flatMap(
      ([identity, read]) => {
        const was = previous.schemaReads.get(identity);
        return was === undefined || was.width === read.width
          ? []
          : [
              `${read.file} (${read.table}.${read.column} width ${String(was.width)} -> ${String(read.width)})`,
            ];
      },
    );
    if (
      (changed.length === 0 &&
        changedPatches.length === 0 &&
        changedReads.length === 0) ||
      current.version > previous.version
    ) {
      return;
    }
    // A marked parser that still imports a workspace package removed from the
    // repository now gets it from the registry; only that package's deleted
    // files are covered by the marker.
    const externalizedRoots = [...current.parsers].flatMap((file) => {
      if (!hasNewUnchangedMarker(file, key, scope === "derived")) {
        return [];
      }
      return (file.endsWith("x") ? jsxTranspiler : transpiler)
        .scanImports(head.get(file) ?? "")
        .flatMap(({ path: specifier }) => {
          const name = specifier.startsWith("@stll/")
            ? specifier.slice("@stll/".length).split("/").at(0)
            : undefined;
          const root = `packages/${name ?? ""}/`;
          return name !== undefined &&
            baseTree.resolve(file, specifier) !== undefined &&
            !head.has(`${root}package.json`)
            ? [root]
            : [];
        });
    });
    const claim = (marked: string) => claims.add({ ...comparison, marked });
    const unexempted = changed.filter((file) => {
      if (scope === "source" && sharedRules.accountsFor(key, file)) {
        return false;
      }
      if (movedSources.has(file) || deletedReexports.has(file)) {
        return false;
      }
      if (
        !head.has(file) &&
        externalizedRoots.some((root) => file.startsWith(root))
      ) {
        for (const marked of current.parsers) {
          if (hasNewUnchangedMarker(marked, key, scope === "derived")) {
            claim(marked);
          }
        }
        return false;
      }
      const movedDestination =
        !head.has(file) && file.startsWith(ADAPTER_DIRECTORY)
          ? `packages/case-law-adapters/src/${file.slice(ADAPTER_DIRECTORY.length)}`
          : undefined;
      if (
        movedDestination !== undefined &&
        current.parsers.has(movedDestination) &&
        (head.get(movedDestination) ?? "").split("\n").some((line) => {
          const marker = OUTPUT_UNCHANGED.exec(line);
          const owner = marker?.at(1);
          return (
            marker !== null &&
            (owner === undefined ? scope !== "derived" : owner === key)
          );
        })
      ) {
        claim(movedDestination);
        return false;
      }
      if (hasNewUnchangedMarker(file, key, scope === "derived")) {
        claim(file);
        return false;
      }
      return true;
    });
    const unexplained = [...unexempted, ...changedPatches, ...changedReads];
    if (unexplained.length > 0) {
      errors.push(
        `${label}: parser version ${current.version} must exceed base ${previous.version}; changed: ${unexplained.join(", ")}`,
      );
    }
  };

  for (const [key, current] of after.owners) {
    const fingerprintError = checkParserFingerprintCompanion({
      key,
      version: current.version,
      base,
      head,
    });
    const previous = before.owners.get(key);
    if (previous === undefined) {
      if (fingerprintError !== null) {
        errors.push(fingerprintError);
      }
      continue;
    }
    // Stored decisions carry a source's parser version; record version
    // streams have no stored-row replay of their own.
    if (
      current.version > previous.version &&
      !replay.declarations.has(`${key}:${current.version}`)
    ) {
      errors.push(
        `${key}: parser version ${current.version} requires a replay declaration in ${replayFile(key)} (add {"source":"${key}","parserVersion":${current.version},"type":"pending-enrolment-wave","wave":"<wave>"} or {"source":"${key}","parserVersion":${current.version},"type":"no-stored-row-effect","reason":"<reason>","explanation":"..."})`,
      );
    }
    if (fingerprintError !== null) {
      errors.push(fingerprintError);
    }
    compare({ key, label: key, previous, current, scope: "source" });
  }
  for (const comparison of [
    ...recordOwnerComparisons(before, after),
    ...derived.comparisons,
  ]) {
    compare(comparison);
  }
  for (const [identity, previous] of before.recordOwners) {
    if (!after.recordOwners.has(identity)) {
      errors.push(
        `Record version ${previous.name} in ${previous.file} disappeared or changed its stamped-in modules; keep the record stream identity stable and bump its version when its output changes`,
      );
    }
  }
  return { errors, ...claims.read(before.owners, after.owners) };
};

type UnchangedClaim = Pick<
  OwnerComparison,
  "scope" | "key" | "label" | "stampedIn"
> & {
  /** The file whose marker waived the change. */
  marked: string;
};

type OwnerVersions = ReadonlyMap<string, SourceOwner>;

/**
 * Every change a marker waived is a claim the fixture diff proves; this keeps
 * them and names the sources that must prove them.
 */
const unchangedClaimLedger = () => {
  const markedFiles = new Set<string>();
  const claimedSources = new Set<string>();
  // A derived output's key names its own fixture stream, so the stream
  // proves its marker directly, with no source to carry it.
  const claimedDerived = new Set<string>();
  // Per record stream with a waived change: the modules stamping it.
  const recordClaims = new Map<string, readonly string[]>();
  return {
    add: ({ scope, key, label, marked, stampedIn }: UnchangedClaim): void => {
      markedFiles.add(marked);
      if (scope === "source") {
        claimedSources.add(key);
      } else if (scope === "derived") {
        claimedDerived.add(key);
      } else {
        scope satisfies "record";
        recordClaims.set(label, stampedIn ?? []);
      }
    },
    read: (before: OwnerVersions, after: OwnerVersions) => {
      // A marker on a file speaks for every source reaching it that kept its
      // version, so each such source must prove it, as must a source whose
      // own marker waived a change.
      const provers = [...after].filter(
        ([key, owner]) => before.get(key)?.version === owner.version,
      );
      // A record stream is proven through the sources whose output carries
      // it: those stamping it that kept their version. With none, nothing
      // can prove its marker.
      const carriers = [...recordClaims].map(([label, stampedIn]) => ({
        label,
        keys: provers
          .filter(([, owner]) => stampedIn.includes(owner.module))
          .map(([key]) => key),
      }));
      const unchangedClaims = [
        ...new Set([
          ...claimedSources,
          ...claimedDerived,
          ...provers
            .filter(([, owner]) =>
              [...owner.parsers].some((file) => markedFiles.has(file)),
            )
            .map(([key]) => key),
          ...carriers.flatMap(({ keys }) => keys),
        ]),
      ].toSorted();
      const unprovableClaims = carriers
        .filter(({ keys }) => keys.length === 0)
        .map(({ label }) => label)
        .toSorted();
      return { unchangedClaims, unprovableClaims };
    },
  };
};

export const REPOSITORY_ROOT = path.resolve(import.meta.dir, "..");
const git = gitIn(REPOSITORY_ROOT);

/** Fetches every blob of a commit in one round trip, so it can be checked out. */
export const prefetchCommit = (ref: string): GitResult => {
  const listing = listCommitBlobs({
    repository: REPOSITORY_ROOT,
    revision: ref,
  });
  if (listing.type === "failed") {
    return listing;
  }
  return fetchMissingObjects(
    listing.blobs.map(({ object }) => object),
    REPOSITORY_ROOT,
  );
};

type ReadGitTreeResult =
  { type: "ok"; files: SourceTree } | { type: "failed"; detail: string };

type ReadGitTreeOptions = {
  repository?: string;
};

// Read immutable git objects in one batch, without checking out either tree.
export const readGitTree = (
  ref: string,
  { repository = REPOSITORY_ROOT }: ReadGitTreeOptions = {},
): ReadGitTreeResult => {
  const listing = listCommitBlobs({
    repository,
    revision: ref,
    paths: ["apps/api/src", "packages", PATCH_DIRECTORY, ROOT_MANIFEST],
  });
  if (listing.type === "failed") {
    return listing;
  }
  const files = new Map<string, string>();
  const sources: { file: string; object: string }[] = [];
  for (const { file, object } of listing.blobs) {
    // Other imports (JSON, wasm, etc.) still enter the dependency graph by
    // object identity; code, package manifests and dependency patches (read
    // to tell declaration-only patches apart) need decoding.
    files.set(file, `git-blob:${object}`);
    if (
      /\.[cm]?[jt]sx?$/u.test(file) ||
      file.endsWith("/package.json") ||
      (file.startsWith(`${PATCH_DIRECTORY}/`) && file.endsWith(".patch")) ||
      file === ROOT_MANIFEST ||
      file === LEGACY_REPLAY_FILE ||
      file.startsWith(`${REPLAY_DIRECTORY}/`) ||
      (file.startsWith(`${PARSER_FINGERPRINT_DIRECTORY}/`) &&
        file.endsWith(".json")) ||
      file === IDENTIFIER_RETYPES_PATH ||
      file === SHARED_TEXT_RULE_VERSIONS_PATH
    ) {
      sources.push({ file, object });
    }
  }
  const read = readBlobs(sources, repository);
  if (read.type === "failed") {
    return read;
  }
  const decoder = new TextDecoder();
  for (const [file, bytes] of read.contents) {
    files.set(file, decoder.decode(bytes));
  }
  return { type: "ok", files };
};

type ComparisonBaseOptions = {
  event: string;
  base: string;
  head: string;
  /** The pull request's own head; identifies GitHub's test merge commit. */
  pullRequestHead?: string;
  runGit?: typeof git;
};

export const comparisonBase = ({
  event,
  base,
  head,
  pullRequestHead = "",
  runGit = git,
}: ComparisonBaseOptions): GitResult => {
  if (event === "merge_group") {
    if (base === "") {
      return {
        type: "failed",
        detail: "merge_group requires its exact base SHA",
      };
    }
    // No merge-base here: the base is the previous queue entry's commit, so
    // this entry must advance every version it affects past the earlier ones.
    return runGit(["rev-parse", "--verify", `${base}^{commit}`]);
  }
  if (event !== "pull_request" && event !== "workflow_dispatch") {
    return {
      type: "failed",
      detail: `Unsupported parser-version event: ${event}`,
    };
  }
  if (event === "pull_request" && base === "") {
    return { type: "failed", detail: "pull_request requires its base SHA" };
  }
  // A pull request is tested on GitHub's test merge commit, whose first parent
  // is the base it merged onto; the event's base SHA can lag behind that, which
  // would attribute later base commits to the pull request. Only a merge whose
  // second parent is the pull request head is that test merge: a branch head
  // can itself be a merge commit.
  if (event === "pull_request" && pullRequestHead !== "") {
    const second = runGit(["rev-parse", "--verify", "--quiet", `${head}^2`]);
    if (
      second.type === "ok" &&
      new TextDecoder().decode(second.output).trim() === pullRequestHead &&
      runGit(["merge-base", "--is-ancestor", base, `${head}^1`]).type === "ok"
    ) {
      return runGit(["rev-parse", "--verify", `${head}^1^{commit}`]);
    }
  }
  if (base !== "") {
    return runGit(["merge-base", base, head]);
  }
  const canonical = canonicalBaseRef(REPOSITORY_ROOT);
  if (canonical.type === "failed") {
    return {
      type: "failed",
      detail: `${canonical.detail} (or set BASE_SHA)`,
    };
  }
  return runGit(["merge-base", canonical.ref, head]);
};

type ParserVersionComparison = {
  /** The resolved base commit. */
  base: string;
  head: string;
  before: SourceTree;
  after: SourceTree;
};

/** The base and head trees the guard compares, from the CI run's event. */
export const readParserVersionComparison = ():
  | { type: "ok"; comparison: ParserVersionComparison }
  | { type: "failed"; detail: string } => {
  const head = process.env["HEAD_SHA"] ?? "HEAD";
  const base = comparisonBase({
    event: process.env["EVENT_NAME"] ?? "workflow_dispatch",
    base: process.env["BASE_SHA"] ?? "",
    head,
    pullRequestHead: process.env["PR_HEAD_SHA"] ?? "",
  });
  if (base.type === "failed") {
    return base;
  }
  const baseRevision = new TextDecoder().decode(base.output).trim();
  const before = readGitTree(baseRevision);
  if (before.type === "failed") {
    return before;
  }
  const after = readGitTree(head);
  if (after.type === "failed") {
    return after;
  }
  return {
    type: "ok",
    comparison: {
      base: baseRevision,
      head,
      before: before.files,
      after: after.files,
    },
  };
};

const main = (): number => {
  const read = readParserVersionComparison();
  if (read.type === "failed") {
    console.error(read.detail);
    return 1;
  }
  const { before, after } = read.comparison;
  // The base this guard compares against, for checks that must agree with it.
  if (Bun.argv.includes("--print-comparison-base")) {
    console.log(read.comparison.base);
    return 0;
  }
  if (Bun.argv.includes("--print-shared-rule-consumers")) {
    const tree = new StaticTree(after, {
      boundaries: PARSER_OUTPUT_BOUNDARIES,
      packageBoundaries: PARSER_PACKAGE_BOUNDARIES,
    });
    const ownership = tree.owners();
    const { consumers, errors } = readSharedTextRuleConsumers(
      sharedRuleTree(tree, ownership.owners),
    );
    if (ownership.errors.length + errors.length > 0) {
      console.error([...ownership.errors, ...errors].join("\n"));
      return 1;
    }
    console.log(JSON.stringify(consumers, null, 2));
    return 0;
  }
  const check = readParserVersionCheck({
    base: before,
    head: after,
    requireDerivedOutputs: true,
  });
  const { errors } = check;
  if (check.unchangedClaims.length > 0) {
    console.log(
      `parser-version-guard: unchanged-output markers for ${check.unchangedClaims.join(", ")} are proven by parser-output-proof`,
    );
  }
  for (const error of errors) {
    console.error(`parser-version-guard: ${error}`);
  }
  if (errors.length === 0) {
    console.log(
      "parser-version-guard: registered parser versions cover the changed source files",
    );
  }
  return errors.length === 0 ? 0 : 1;
};

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(
      `parser-version-guard: static source analysis failed: ${String(error)}`,
    );
    process.exitCode = 1;
  }
}
