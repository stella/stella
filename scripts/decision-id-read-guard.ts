import {
  type CallExpression,
  type Expression,
  type Node,
  parseSource,
  type Program,
  templateElementText,
  type TemplateLiteral,
  walk,
} from "../packages/scripts/src/syntax-tree";

/**
 * Reads of a decision by id, outside the conditions that state one
 * (`apps/api/src/lib/case-law/decision-id-read.ts`).
 *
 * A row absorbed into another decision keeps its id, and a read of that id
 * must open the decision the row went into. The conditions take an id only
 * after it is resolved; this refuses the ways past them: a condition stated
 * in the query builder, in a `sql` template or in plain SQL text, and an
 * assertion that calls an id resolved.
 *
 * The published decisions are read by id through the conditions everywhere.
 * The stored rows (`case_law_decisions`) may also be read and written by the
 * modules named below, which act on the row itself.
 */

const API_ROOT = "apps/api/src";
/** Seeds and fixtures of tests, which write the rows they then read. */
const TEST_SUPPORT_ROOT = `${API_ROOT}/tests/`;

/** The resolver and the conditions: what every other module goes through. */
const RESOLVER_MODULES: ReadonlySet<string> = new Set([
  "apps/api/src/lib/case-law/decision-id-read.ts",
  "apps/api/src/lib/case-law/public-subject.ts",
  "apps/api/src/lib/case-law/stored-decision-id-read.ts",
]);

/**
 * Modules that act on a stored row itself: what they read or write by id is
 * that row, absorbed or not, so following it would act on another row. Each
 * entry names one file. Only the stored rows: a published decision is read
 * through the conditions here too.
 */
export const DECISION_ROW_OWNERS: Readonly<Record<string, string>> = {
  "apps/api/src/handlers/case-law/ingestion/absorption-row-locks.ts":
    "Locks the rows one absorption writes and checks",
  "apps/api/src/handlers/case-law/ingestion/background-replay-runner.ts":
    "Replays the stored source of the rows it claimed",
  "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts":
    "Keeps the replay state of each stored row",
  "apps/api/src/handlers/case-law/ingestion/cz-us-judges-backfill.ts":
    "Writes the judges onto the rows its pages selected",
  "apps/api/src/handlers/case-law/ingestion/eu-completion-runner.ts":
    "Completes the stored rows it claimed",
  "apps/api/src/handlers/case-law/ingestion/eu-completion-store.ts":
    "Keeps the completion state of each stored row",
  "apps/api/src/handlers/case-law/ingestion/pipeline/corpus-mirror.ts":
    "Mirrors the payload of the row just written",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-corpus.ts":
    "Stores the payload pointers of the row just written",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-existing.ts":
    "Reads the row an observation belongs to",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-identity.ts":
    "Settles which row an observed document is",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-ordering.ts":
    "Orders an observation against the row it would write",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-plan.ts":
    "Plans the write of one observed row",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-reviews.ts":
    "Settles the review edges each stored row prints",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row-context.ts":
    "Reads the row an observation is about to write",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row-update.ts":
    "Writes an observation onto its own row",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row.ts":
    "Writes an observation onto its own row",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-stored-derivations.ts":
    "Writes what is derived from a row's own text",
  "apps/api/src/handlers/case-law/ingestion/pipeline/document-canary.ts":
    "Checks the stored document of the row under test",
  "apps/api/src/handlers/case-law/ingestion/pipeline/failure-evidence-persistence.ts":
    "Keeps the failures recorded for each stored row",
  "apps/api/src/handlers/case-law/ingestion/pipeline/held-decision-attachment.ts":
    "Attaches a held document to the row it was published for",
  "apps/api/src/handlers/case-law/ingestion/pipeline/settled-decision-writer.ts":
    "Writes a settled observation onto its own row",
  "apps/api/src/handlers/case-law/ingestion/pipeline/stored-judgment.ts":
    "Rebuilds a judgment's observation from its own row",
  "apps/api/src/handlers/case-law/ingestion/reconciliation-engine.ts":
    "Reconciles a publisher's list with the rows stored for it",
  "apps/api/src/handlers/case-law/ingestion/removal-reconciliation.ts":
    "Settles the removal a publisher asked for each row",
  "apps/api/src/handlers/case-law/ingestion/replay.ts":
    "Parses the stored source of each row again",
  "apps/api/src/handlers/case-law/ingestion/shared-text-rule-replay.ts":
    "Stamps the rows a text rule was run over",
  "apps/api/src/handlers/case-law/ingestion/supplement-absorption-retry.ts":
    "Finishes the absorption of the named row",
  "apps/api/src/handlers/case-law/ingestion/supplement-absorption.ts":
    "Absorbs the named row, and so reads it before and after",
  "apps/api/src/handlers/case-law/ingestion/supplement-erasure.ts":
    "Erases a supplement held by the named row",
  "apps/api/src/handlers/case-law/ingestion/supplement-holder-discovery.ts":
    "Finds the row a supplement is held by",
  "apps/api/src/handlers/case-law/polarity/reviews.ts":
    "Ties a label to the text of the row that prints the citation",
  "apps/api/src/handlers/case-law/polarity/text-revision.ts":
    "Compares a row's own text with the revision that was read",
  "apps/api/src/handlers/case-law/decision-body-restoration-read.ts":
    "Compares one stored row's payload with its stored copies",
  "apps/api/src/handlers/case-law/decision-removal.ts":
    "Removes the named row and leaves its tombstone",
  "apps/api/src/handlers/case-law/decisions/citation-stats.ts":
    "Recounts the citation projection kept per stored row",
  "apps/api/src/handlers/case-law/decisions/slug-backfill.ts":
    "Assigns the address kept per stored row",
  "apps/api/src/handlers/case-law/erasure.ts":
    "Redacts the named row, whose copies follow it",
  "apps/api/src/handlers/case-law/judges/decision-judges.ts":
    "Keeps the judges read from one stored row's text",
  "apps/api/src/handlers/case-law/provisions/citation-count-repair.ts":
    "Recounts the provision citations kept per stored row",
  "apps/api/src/handlers/case-law/publisher-removal.ts":
    "Removes the rows one publisher supplied",
  "apps/api/src/handlers/case-law/withdraw-document.ts":
    "Withdraws the named row's own text",
  "apps/api/src/lib/case-law/analysis-store-core.ts":
    "Keeps the analysis stored on the row it was computed from",
  "apps/api/src/lib/case-law/citation-authority.ts":
    "Recounts the citation figures kept per stored row",
  "apps/api/src/lib/case-law/citation-resolution.ts":
    "Resolves the citations each stored row prints",
  "apps/api/src/lib/case-law/corpus-ast-census.ts":
    "Reads back the stored payload of the rows its pages selected",
  "apps/api/src/lib/case-law/decision-resolution-write.ts":
    "Compares the named rows before and after a resolution write",
  "apps/api/src/lib/case-law/held-attachment-erasure.ts":
    "Erases the attachments held for the rows being erased",
  "apps/api/src/lib/case-law/held-decision-attachment-census.ts":
    "Matches a held attachment to the row it was published for",
  "apps/api/src/lib/case-law/held-decision-candidate-query.ts":
    "Matches a stored row to the row kept for its identity",
  "apps/api/src/lib/case-law/sitemap-touch-fold.ts":
    "Marks the sitemap shards of the rows a write touched",
  "apps/api/src/lib/case-law/stored-listing-identities.ts":
    "Finds the row a listed document is stored as",
  "apps/api/src/lib/db/aggregate-lock.ts":
    "Locks the rows a write names, in one order",
  "apps/api/src/lib/db/transitions.ts":
    "Writes the state columns kept per stored row",
  "apps/api/src/lib/legal-search/case-law-corpus-upload-intents.ts":
    "Uploads the stored payload of each row",
  "apps/api/src/lib/legal-search/case-law-ranking-signal-drain.ts":
    "Drains the ranking changes queued per stored row",
  "apps/api/src/lib/legal-search/case-law-raw-layout.ts":
    "Moves the raw document stored for each row",
  "apps/api/src/lib/legal-search/case-law-raw-sweeps.ts":
    "Sweeps the raw documents stored for the rows",
  "apps/api/src/lib/legal-search/case-law-search-index.ts":
    "Locks the row an index entry is written for",
  "apps/api/src/lib/legal-search/corpus-index-projection-bootstrap.ts":
    "Seeds the index projection kept per stored row",
  "apps/api/src/lib/legal-search/corpus-index-projection-desired-state.ts":
    "Advances the index projection kept per stored row",
  "apps/api/src/lib/legal-search/corpus-index-projection-erasure-evidence.ts":
    "Proves a stored row left the index",
  "apps/api/src/lib/legal-search/corpus-index-projection-materials.ts":
    "Reads the stored payload an index entry is built from",
  "apps/api/src/lib/legal-search/corpus-index-projection-ranking-signals.ts":
    "Reads the ranking figures an index entry carries",
  "apps/api/src/lib/legal-search/corpus-projectability-write.ts":
    "Keeps whether each stored row may be indexed",
  "apps/api/src/lib/legal-search/cz-isir-attachment-raw-store.ts":
    "Keeps the raw attachments of one stored row",
  "apps/api/src/lib/legal-search/deferred-document-source-ownership.ts":
    "Claims the source of the row whose document is fetched",
  "apps/api/src/lib/legal-search/deferred-document-state.ts":
    "Queues the document fetch of the row a reader was shown",
  "apps/api/src/lib/legal-search/sk-document-backfill.ts":
    "Fetches and stores the document of each stored row",
  "apps/api/src/lib/legal-search/sk-emptied-document-repair.ts":
    "Fetches again the documents stored empty",
  "apps/api/src/lib/legal-search/withdrawal-hold-store.ts":
    "Holds the withdrawal a publisher asked for one row",
  "apps/api/src/lib/scheduler/tasks/case-law-redaction-tombstone-backfill.ts":
    "Writes the tombstones of the redacted rows",
  "apps/api/src/scripts/backfill-corpus-storage.ts":
    "Copies the payload of the rows its pages selected",
  "apps/api/src/scripts/citation-probe-read.ts":
    "Reads the stored payload of the rows under measurement",
  "apps/api/src/scripts/complete-sk-us-raw-plan.ts":
    "Writes the completed raw document onto its own row",
  "apps/api/src/scripts/complete-sk-us-raw.ts":
    "Completes the raw document stored for each row",
  "apps/api/src/scripts/corpus-column-trim.ts":
    "Empties the text columns of the rows its pages selected",
  "apps/api/src/scripts/decision-analysis.db.ts":
    "Reads the rows an analysis is stored on",
  "apps/api/src/scripts/eu-ecj-formex-refresh.ts":
    "Refreshes the source document of each stored row",
  "apps/api/src/scripts/normalize-case-numbers-sql.ts":
    "Rewrites the case number of the rows its pages selected",
  "apps/api/src/scripts/repair-court-identity-plan.ts":
    "Writes the court onto the rows the plan names",
  "apps/api/src/scripts/repair-cz-ns-court-plan.ts":
    "Writes the court onto the rows the plan names",
  "apps/api/src/scripts/repair-decision-dates-plan.ts":
    "Writes the date onto the rows the plan names",
  "apps/api/src/scripts/repair-publisher-absent-text.ts":
    "Empties the rows that stored a publisher's notice as text",
  "apps/api/src/scripts/replay-case-law-source.ts":
    "Parses the stored source of the named rows again",
};

/**
 * Modules holding ids a read of the corpus returned (`publishedRowIds`): the
 * rows a search, an identity lookup or a citation list found, as against an
 * id a caller named.
 */
export const PUBLISHED_ROW_ID_HOLDERS = [
  "apps/api/src/handlers/case-law/decisions/citation-digest.ts",
  "apps/api/src/handlers/case-law/decisions/citation-passages.ts",
  "apps/api/src/handlers/case-law/decisions/lookup-by-identity.ts",
  "apps/api/src/handlers/case-law/decisions/search.ts",
  "apps/api/src/lib/case-law/corpus-ast-census.ts",
  "apps/api/src/lib/case-law/corpus-slice-census.ts",
  "apps/api/src/lib/case-law/decision-versioned-payload.ts",
  "apps/api/src/lib/case-law/provision-filter.ts",
  "apps/api/src/lib/case-law/research-answer-runner.ts",
  "apps/api/src/lib/legal-search/case-law-search-index.ts",
  "apps/api/src/lib/legal-search/corpus-index-provider.ts",
  "apps/api/src/scripts/polarity-system-one-compare.ts",
] as const;

export const DECISION_ID_READ_KIND = {
  /** `eq(publishedCaseLawDecisions.id, id)` and its kin. */
  COMPARISON: "comparison",
  /** The same condition as SQL text: a template, a string or `sql.raw`. */
  SQL: "sql",
  /** The relational reader on a decision table. */
  RELATIONAL: "relational",
  /** A condition for a column handed a value wrapped in `sql`. */
  WRAPPED_VALUE: "wrapped-value",
  /** `publishedRowIds` outside the modules that hold such ids. */
  ROW_ID_MINT: "row-id-mint",
  /** The table's columns taken off it, so a read no longer names it. */
  DESTRUCTURED: "destructured",
  /** A table under another name, for a module that does not import it. */
  EXPORTED_ALIAS: "exported-alias",
  /** An assertion or a type predicate that calls an id resolved. */
  ASSERTED_ID: "asserted-id",
} as const;
type DecisionIdReadKind =
  (typeof DECISION_ID_READ_KIND)[keyof typeof DECISION_ID_READ_KIND];

/** The stored rows, or a view of those a reader may be shown. */
type DecisionRows = "published" | "stored";

export type DecisionIdRead = {
  file: string;
  kind: DecisionIdReadKind;
  line: number;
  rows: DecisionRows;
  text: string;
};

const DECISION_TABLES: ReadonlyMap<string, DecisionRows> = new Map([
  ["caseLawDecisions", "stored"],
  ["publishedCaseLawDecisions", "published"],
  ["unredactedCaseLawDecisions", "published"],
]);
const ROWS = ["published", "stored"] as const satisfies DecisionRows[];
const SQL_TABLE: Readonly<Record<DecisionRows, string>> = {
  published: String.raw`case_law_(?:published|unredacted)_decisions`,
  stored: "case_law_decisions",
};
const RESOLVED_ID_TYPE = "ResolvedDecisionId";

/** A text's interpolations, as the characters it is matched by. */
const TABLE: Readonly<Record<DecisionRows, string>> = {
  published: "\u0001",
  stored: "\u0002",
};
const TABLE_ID: Readonly<Record<DecisionRows, string>> = {
  published: "\u0003",
  stored: "\u0004",
};
const COLUMN = "\u0005";
const VALUE = "\u0006";

/** Comparisons that pick rows by the id they are given. */
const ADDRESSING_COMPARISONS: ReadonlySet<string> = new Set([
  "arrayContained",
  "arrayContains",
  "arrayOverlaps",
  "between",
  "eq",
  "ilike",
  "inArray",
  "like",
]);
const COLUMN_CONDITIONS: ReadonlySet<string> = new Set([
  "absorbedRowLookup",
  "publishedDecisionAt",
  "publishedDecisionWithin",
  "publishedDecisionWithinArray",
]);

const unwrap = (node: Node): Node => {
  let value = node;
  while (
    value.type === "ParenthesizedExpression" ||
    value.type === "TSAsExpression" ||
    value.type === "TSSatisfiesExpression" ||
    value.type === "TSNonNullExpression" ||
    value.type === "TSTypeAssertion"
  ) {
    value = value.expression;
  }
  return value;
};

const memberName = (node: Node): string | undefined => {
  if (node.type !== "MemberExpression") {
    return undefined;
  }
  if (!node.computed) {
    return node.property.type === "Identifier" ? node.property.name : undefined;
  }
  const key = unwrap(node.property);
  return key.type === "Literal" && typeof key.value === "string"
    ? key.value
    : undefined;
};

type SourceNames = {
  /** Every local name a decision table is reached by, and which rows it holds. */
  tables: Map<string, DecisionRows>;
  /** Local names of schema tables and aliases, whose members are columns. */
  relations: Set<string>;
  /** Names the file also binds to something else: their members are values. */
  values: Set<string>;
  /** The imported name of each local one. */
  imported: Map<string, string>;
  /** SQL names the file's statements give the rows of each kind. */
  sqlAliases: Readonly<Record<DecisionRows, Set<string>>>;
  /** What each `const` name is declared as, for the SQL text it may hold. */
  constants: Map<string, Node[]>;
  /** The texts already read from `constants`. */
  constantTexts: Map<string, string | undefined>;
  /** Local type names that stand for, or hold, a resolved id. */
  resolvedTypes: Set<string>;
};

/** The rows a name of a decision table holds; undefined for any other node. */
const namedTable = (
  node: Node,
  { tables }: SourceNames,
): DecisionRows | undefined => {
  const value = unwrap(node);
  if (value.type === "Identifier") {
    return tables.get(value.name);
  }
  // `schema.caseLawDecisions`, never the relational `query.caseLawDecisions`.
  return value.type === "MemberExpression" &&
    memberName(unwrap(value.object)) !== "query"
    ? DECISION_TABLES.get(memberName(value) ?? "")
    : undefined;
};

const calleeName = (
  { callee }: CallExpression,
  { imported }: SourceNames,
): string | undefined => {
  const value = unwrap(callee);
  return value.type === "Identifier"
    ? (imported.get(value.name) ?? value.name)
    : memberName(value);
};

/** `caseLawDecisions` itself or `alias(caseLawDecisions, "d")`. */
const tableOf = (node: Node, names: SourceNames): DecisionRows | undefined => {
  const value = unwrap(node);
  if (value.type === "CallExpression" && calleeName(value, names) === "alias") {
    const [table, name] = value.arguments;
    const rows = table === undefined ? undefined : namedTable(table, names);
    if (
      rows !== undefined &&
      name?.type === "Literal" &&
      typeof name.value === "string"
    ) {
      names.sqlAliases[rows].add(name.value);
    }
    return rows;
  }
  return namedTable(value, names);
};

const tableIdOf = (
  node: Node,
  names: SourceNames,
): DecisionRows | undefined => {
  const value = unwrap(node);
  return value.type === "MemberExpression" && memberName(value) === "id"
    ? tableOf(value.object, names)
    : undefined;
};

/** A column of a table this file names, which no caller's id can be. */
const isColumn = (node: Node, names: SourceNames): boolean => {
  const value = unwrap(node);
  if (value.type === "ConditionalExpression") {
    return (
      isColumn(value.consequent, names) && isColumn(value.alternate, names)
    );
  }
  const owner =
    value.type === "MemberExpression" ? unwrap(value.object) : undefined;
  return (
    owner?.type === "Identifier" &&
    names.relations.has(owner.name) &&
    !names.values.has(owner.name)
  );
};

const isSqlName = (node: Node, { imported }: SourceNames): boolean => {
  const value = unwrap(node);
  return (
    value.type === "Identifier" &&
    (imported.get(value.name) ?? value.name) === "sql"
  );
};

/** The method of `sql.raw(…)` and its kin, else undefined. */
const sqlMethod = (
  value: CallExpression,
  names: SourceNames,
): string | undefined => {
  const callee = unwrap(value.callee);
  return callee.type === "MemberExpression" && isSqlName(callee.object, names)
    ? memberName(callee)
    : undefined;
};

/** Text spliced into a statement as it stands, never bound as a parameter. */
const splicedTextOf = (
  node: Node,
  names: SourceNames,
  read: Set<Node>,
): string | undefined => {
  const value = unwrap(node);
  if (value.type === "CallExpression") {
    const method = sqlMethod(value, names);
    const [argument] = value.arguments;
    return (method === "raw" || method === "identifier") &&
      argument !== undefined
      ? (sqlTextOf(argument, names, read) ?? VALUE)
      : undefined;
  }
  return value.type === "Identifier"
    ? constantTextOf(value.name, "spliced", names)
    : undefined;
};

/**
 * The text a file's `const` of this name holds. A name declared more than
 * once reads as all its texts, and one declared from itself as none.
 */
const constantTextOf = (
  name: string,
  use: "spliced" | "text",
  names: SourceNames,
): string | undefined => {
  const { constants, constantTexts } = names;
  const key = `${use} ${name}`;
  if (constantTexts.has(key)) {
    return constantTexts.get(key);
  }
  constantTexts.set(key, undefined);
  const read = use === "spliced" ? splicedTextOf : sqlTextOf;
  const texts = (constants.get(name) ?? [])
    .map((constant) => read(constant, names, new Set()))
    .filter((text) => text !== undefined);
  const text = texts.length === 0 ? undefined : texts.join(" ");
  constantTexts.set(key, text);
  return text;
};

type TemplateTextOptions = {
  names: SourceNames;
  /** Whether an interpolated string is text of the statement or a parameter. */
  strings: "parameters" | "text";
  read: Set<Node>;
};

/** A template's text with each interpolation as the character of its kind. */
const templateText = (
  template: TemplateLiteral,
  options: TemplateTextOptions,
): string => {
  options.read.add(template);
  return template.quasis
    .map((element, index) => {
      const expression = template.expressions[index];
      return expression === undefined
        ? templateElementText(element)
        : `${templateElementText(element)}${interpolationOf(expression, options)}`;
    })
    .join("");
};

const interpolationOf = (
  expression: Expression,
  { names, strings, read }: TemplateTextOptions,
): string => {
  const id = tableIdOf(expression, names);
  if (id !== undefined) {
    return TABLE_ID[id];
  }
  const table = tableOf(expression, names);
  if (table !== undefined) {
    return TABLE[table];
  }
  if (isColumn(expression, names)) {
    return COLUMN;
  }
  return (
    (strings === "text"
      ? sqlTextOf(expression, names, read)
      : splicedTextOf(expression, names, read)) ?? VALUE
  );
};

/**
 * The SQL text an expression spells: a `sql` template, a string, strings put
 * together, or a `const` holding one. `read` takes the parts it is made of,
 * so a part is not also inspected alone. Undefined where it spells none.
 */
const sqlTextOf = (
  node: Node,
  names: SourceNames,
  read: Set<Node>,
): string | undefined => {
  const value = unwrap(node);
  if (value.type === "Literal") {
    read.add(value);
    return typeof value.value === "string" ? value.value : undefined;
  }
  if (value.type === "TemplateLiteral") {
    return templateText(value, { names, strings: "text", read });
  }
  if (value.type === "TaggedTemplateExpression") {
    read.add(value);
    return templateText(value.quasi, {
      names,
      // `String.raw` returns its text; every other tag binds its values.
      strings: memberName(unwrap(value.tag)) === "raw" ? "text" : "parameters",
      read,
    });
  }
  if (value.type === "BinaryExpression" && value.operator === "+") {
    const left = sqlTextOf(value.left, names, read);
    const right = sqlTextOf(value.right, names, read);
    if (left === undefined && right === undefined) {
      return undefined;
    }
    read.add(value);
    return `${left ?? VALUE}${right ?? VALUE}`;
  }
  if (value.type === "CallExpression") {
    const callee = unwrap(value.callee);
    if (
      callee.type === "MemberExpression" &&
      memberName(callee) === "join" &&
      unwrap(callee.object).type === "ArrayExpression"
    ) {
      return joinedTextOf(value, names, read);
    }
    return splicedTextOf(value, names, read);
  }
  return value.type === "Identifier"
    ? constantTextOf(value.name, "text", names)
    : undefined;
};

/** `["SELECT …", "WHERE …"].join(" ")`. */
const joinedTextOf = (
  { callee, arguments: [separator] }: CallExpression,
  names: SourceNames,
  read: Set<Node>,
): string | undefined => {
  const member = unwrap(callee);
  const parts =
    member.type === "MemberExpression" ? unwrap(member.object) : undefined;
  if (parts?.type !== "ArrayExpression") {
    return undefined;
  }
  const between =
    separator === undefined ? "," : sqlTextOf(separator, names, read);
  const texts = parts.elements.map((element) =>
    element === null || element.type === "SpreadElement"
      ? undefined
      : sqlTextOf(element, names, read),
  );
  return texts.every((text) => text === undefined)
    ? undefined
    : texts.map((text) => text ?? VALUE).join(between ?? VALUE);
};

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const WRITTEN_VALUE = new RegExp(String.raw`\$\d+|'${UUID}'`, "giu");
/** `unnest($1) AS wanted(id)`: rows made of the values, under a name. */
const VALUE_ROWS = new RegExp(
  String.raw`\b(?:unnest\s*\(|VALUES\b)[^;]*?${VALUE}[^;]*?\)\s*(?:WITH\s+ORDINALITY\s+)?(?:AS\s+)?([a-z_]\w*)\s*\(`,
  "giu",
);

/** One spelling for an identifier, a parameter and a written-out id. */
const normalizedSql = (text: string): string => {
  const plain = text
    .replaceAll(/"(\w+)"/gu, "$1")
    .replaceAll(WRITTEN_VALUE, () => VALUE);
  const valueRows = [...plain.matchAll(VALUE_ROWS)].flatMap(([, name]) =>
    name === undefined ? [] : [name],
  );
  return valueRows.length === 0
    ? plain
    : plain.replaceAll(
        new RegExp(String.raw`\b(?:${valueRows.join("|")})\.\w+`, "giu"),
        () => VALUE,
      );
};

const SCHEMA_MODULE = /(?:^|\/)db\/schema(?:\/|$)/u;
const SQL_KEYWORD =
  /^(?:add|alter|as|cross|do|drop|for|from|full|group|having|inner|is|join|left|limit|natural|offset|on|order|outer|returning|right|select|set|tablesample|to|union|using|values|where|window)$/iu;

const collectSqlAliases = (text: string, names: SourceNames): void => {
  for (const rows of ROWS) {
    const named = new RegExp(
      String.raw`\b(?:FROM|JOIN|UPDATE|INTO|,)\s*(?:ONLY\s+)?(?:\w+\.)?(?:${SQL_TABLE[rows]}\b|${TABLE[rows]})\s+(?:AS\s+)?([a-z_]\w*)`,
      "giu",
    );
    for (const [, name] of text.matchAll(named)) {
      if (name !== undefined && !SQL_KEYWORD.test(name)) {
        names.sqlAliases[rows].add(name);
      }
    }
  }
};

const collectImports = (program: Program, names: SourceNames): void => {
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier") {
        continue;
      }
      const name =
        specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value;
      names.imported.set(specifier.local.name, name);
      const rows = DECISION_TABLES.get(name);
      if (rows !== undefined) {
        names.tables.set(specifier.local.name, rows);
      }
      if (SCHEMA_MODULE.test(statement.source.value)) {
        names.relations.add(specifier.local.name);
      }
      if (name === RESOLVED_ID_TYPE) {
        names.resolvedTypes.add(specifier.local.name);
      }
    }
  }
};

const namesResolvedId = (
  node: Node,
  { resolvedTypes }: SourceNames,
): boolean => {
  let found = false;
  walk(node, (child) => {
    found ||= child.type === "Identifier" && resolvedTypes.has(child.name);
    return found ? "skip-children" : undefined;
  });
  return found;
};

/** The names one walk adds; a name declared from a later one takes another. */
const collectDeclarations = (program: Program, names: SourceNames): void => {
  walk(program, (node) => {
    if (node.type === "VariableDeclarator") {
      if (node.id.type !== "Identifier" || node.init === null) {
        return;
      }
      const rows = tableOf(node.init, names);
      if (rows !== undefined) {
        names.tables.set(node.id.name, rows);
        names.relations.add(node.id.name);
        return;
      }
      const init = unwrap(node.init);
      if (
        (init.type === "CallExpression" &&
          calleeName(init, names) === "alias") ||
        (init.type === "Identifier" && names.relations.has(init.name))
      ) {
        names.relations.add(node.id.name);
      }
      return;
    }
    if (
      node.type === "TSTypeAliasDeclaration" &&
      namesResolvedId(node.typeAnnotation, names)
    ) {
      names.resolvedTypes.add(node.id.name);
      return;
    }
    // A parameter declared as a table: `(decisions: typeof caseLawDecisions)`.
    if (
      node.type === "Identifier" &&
      node.typeAnnotation !== null &&
      node.typeAnnotation !== undefined
    ) {
      const { typeAnnotation } = node.typeAnnotation;
      const rows =
        typeAnnotation.type === "TSTypeQuery" &&
        typeAnnotation.exprName.type === "Identifier"
          ? names.tables.get(typeAnnotation.exprName.name)
          : undefined;
      if (rows !== undefined) {
        names.tables.set(node.name, rows);
        names.relations.add(node.name);
      }
    }
  });
};

/** The names a binding pattern declares. */
const boundNames = (pattern: Node): string[] => {
  if (pattern.type === "Identifier") {
    return [pattern.name];
  }
  if (pattern.type === "AssignmentPattern") {
    return boundNames(pattern.left);
  }
  if (pattern.type === "RestElement") {
    return boundNames(pattern.argument);
  }
  if (pattern.type === "ArrayPattern") {
    return pattern.elements.flatMap((element) =>
      element === null ? [] : boundNames(element),
    );
  }
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.flatMap((property) =>
      boundNames(
        property.type === "Property" ? property.value : property.argument,
      ),
    );
  }
  return [];
};

/** Names bound to a value somewhere in the file, whatever else they name. */
const collectValues = (program: Program, names: SourceNames): void => {
  walk(program, (node) => {
    if (node.type === "VariableDeclarator") {
      if (node.id.type === "Identifier" && node.init !== null) {
        names.constants.set(node.id.name, [
          ...(names.constants.get(node.id.name) ?? []),
          node.init,
        ]);
        const init = unwrap(node.init);
        const isRelation =
          tableOf(init, names) !== undefined ||
          (init.type === "CallExpression" &&
            calleeName(init, names) === "alias") ||
          (init.type === "Identifier" && names.relations.has(init.name));
        if (isRelation) {
          return;
        }
      }
      for (const name of boundNames(node.id)) {
        names.values.add(name);
      }
      return;
    }
    if (
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" ||
      node.type === "FunctionDeclaration"
    ) {
      for (const parameter of node.params) {
        if (
          parameter.type === "Identifier" &&
          parameter.typeAnnotation?.typeAnnotation.type === "TSTypeQuery" &&
          names.tables.has(parameter.name)
        ) {
          continue;
        }
        for (const name of boundNames(parameter)) {
          names.values.add(name);
        }
      }
    }
  });
};

const namesOf = (program: Program): SourceNames => {
  const names: SourceNames = {
    tables: new Map(),
    relations: new Set(),
    values: new Set(),
    imported: new Map(),
    sqlAliases: { published: new Set(), stored: new Set() },
    constants: new Map(),
    constantTexts: new Map(),
    resolvedTypes: new Set(),
  };
  collectImports(program, names);
  const count = () =>
    names.tables.size + names.relations.size + names.resolvedTypes.size;
  let known: number;
  do {
    known = count();
    collectDeclarations(program, names);
  } while (count() > known);
  collectValues(program, names);
  walk(program, (node) => {
    if (node.type === "CallExpression") {
      // An alias written in place, for its SQL name.
      tableOf(node, names);
    }
  });
  for (const { text } of sqlTextsIn(program, names)) {
    collectSqlAliases(text, names);
  }
  return names;
};

type SqlText = { node: Node; text: string };

/** Every stretch of text a source spells, each read once and as a whole. */
const sqlTextsIn = (program: Program, names: SourceNames): SqlText[] => {
  const read = new Set<Node>();
  const texts: SqlText[] = [];
  walk(program, (node) => {
    if (
      read.has(node) ||
      (node.type !== "Literal" &&
        node.type !== "TemplateLiteral" &&
        node.type !== "TaggedTemplateExpression" &&
        node.type !== "BinaryExpression" &&
        node.type !== "CallExpression")
    ) {
      return;
    }
    const text = sqlTextOf(node, names, read);
    if (text !== undefined) {
      texts.push({ node, text: normalizedSql(text) });
    }
  });
  return texts;
};

/** The id of `rows` as a text spells it: interpolated, aliased or bare. */
const sqlIdOf = (
  text: string,
  rows: DecisionRows,
  { sqlAliases }: SourceNames,
): string => {
  const owners = [...sqlAliases[rows], SQL_TABLE[rows]].join("|");
  const aliased = String.raw`(?:\b(?:${owners})|${TABLE[rows]})\.id\b`;
  // A bare `id` is the decision's only where the text reads the table.
  const namesTable = new RegExp(
    String.raw`\b(?:FROM|JOIN|UPDATE)\s+(?:ONLY\s+)?(?:\w+\.)?(?:${SQL_TABLE[rows]}\b|${TABLE[rows]})`,
    "iu",
  ).test(text);
  return namesTable
    ? String.raw`(?:${TABLE_ID[rows]}|${aliased}|(?<![\w.])id\b)`
    : String.raw`(?:${TABLE_ID[rows]}|${aliased})`;
};

/** Which rows a text picks by an id handed to it, if any. */
const rowsReadBySql = (
  text: string,
  names: SourceNames,
): DecisionRows | undefined => {
  const cast = String.raw`(?:\s*::\s*\w+)?`;
  const operator = String.raw`(?:=|IN\b|IS\s+NOT\s+DISTINCT\s+FROM\b)`;
  const list = String.raw`(?:\s*(?:ANY|ARRAY|\(|\[|SELECT\s+unnest|CAST))*`;
  // `${alias}.id` is a column of the statement, whatever table it names.
  const value = String.raw`'?${VALUE}(?!\.\w)`;
  return ROWS.find((rows) => {
    const id = sqlIdOf(text, rows, names);
    return new RegExp(
      String.raw`${id}${cast}\)?\s*${operator}${list}\s*${value}|${VALUE}'?${cast}\s*=\s*\(?${id}`,
      "iu",
    ).test(text);
  });
};

type InspectedSource = { file: string; source: string };

/** A source that names none of these states no read and asserts no id. */
const NAMES_A_DECISION =
  /case_?law_?(?:published_?|unredacted_?)?decisions|ResolvedDecisionId|publishedRowIds|publishedDecision|absorbedRowLookup/iu;

/** Every read by id one source states on a decision table. */
export const decisionIdReads = ({
  file,
  source,
}: InspectedSource): DecisionIdRead[] => {
  if (!NAMES_A_DECISION.test(source)) {
    return [];
  }
  const { program, locate } = parseSource(file, source);
  const names = namesOf(program);
  const reads: DecisionIdRead[] = [];
  const add = (node: Node, kind: DecisionIdReadKind, rows: DecisionRows) =>
    reads.push({
      file,
      kind,
      line: locate(node.start).line,
      rows,
      text: source.slice(node.start, node.end).replaceAll(/\s+/gu, " "),
    });
  for (const { node, text } of sqlTextsIn(program, names)) {
    const rows = rowsReadBySql(text, names);
    if (rows !== undefined) {
      add(node, DECISION_ID_READ_KIND.SQL, rows);
    }
  }
  walk(program, (node, ancestors) => {
    if (
      (node.type === "TSAsExpression" ||
        node.type === "TSTypeAssertion" ||
        node.type === "TSTypePredicate") &&
      node.typeAnnotation !== null &&
      namesResolvedId(node.typeAnnotation, names)
    ) {
      add(node, DECISION_ID_READ_KIND.ASSERTED_ID, "published");
      return;
    }
    if (node.type === "VariableDeclarator") {
      const rows = node.init === null ? undefined : tableOf(node.init, names);
      if (rows === undefined) {
        return;
      }
      if (node.id.type === "ObjectPattern") {
        add(node, DECISION_ID_READ_KIND.DESTRUCTURED, rows);
      }
      if (ancestors.at(-2)?.type === "ExportNamedDeclaration") {
        add(node, DECISION_ID_READ_KIND.EXPORTED_ALIAS, rows);
      }
      return;
    }
    if (node.type === "MemberExpression") {
      const rows = DECISION_TABLES.get(memberName(node) ?? "");
      if (rows !== undefined && memberName(unwrap(node.object)) === "query") {
        add(node, DECISION_ID_READ_KIND.RELATIONAL, rows);
      }
      return;
    }
    if (node.type !== "CallExpression") {
      return;
    }
    const name = calleeName(node, names);
    if (name === undefined) {
      return;
    }
    if (ADDRESSING_COMPARISONS.has(name)) {
      const rows = rowsComparedBy(node, names);
      if (rows !== undefined) {
        add(node, DECISION_ID_READ_KIND.COMPARISON, rows);
      }
    }
    if (
      COLUMN_CONDITIONS.has(name) &&
      node.arguments.some((argument) => isWrappedSql(argument, names))
    ) {
      add(node, DECISION_ID_READ_KIND.WRAPPED_VALUE, "published");
    }
    if (name === "publishedRowIds") {
      add(node, DECISION_ID_READ_KIND.ROW_ID_MINT, "published");
    }
  });
  return reads;
};

/** The rows a comparison picks by an id, unless it only joins two columns. */
const rowsComparedBy = (
  { arguments: operands }: CallExpression,
  names: SourceNames,
): DecisionRows | undefined => {
  const ids = operands.map((operand) => idOperandOf(operand, names));
  const joinsColumns = operands.every(
    (operand, index) => ids[index] !== undefined || isColumn(operand, names),
  );
  return joinsColumns
    ? undefined
    : ROWS.find((rows) => ids.some((id) => id === rows));
};

/** A decision table's id, as a column or as a template that is only that id. */
const idOperandOf = (
  node: Node,
  names: SourceNames,
): DecisionRows | undefined => {
  const column = tableIdOf(node, names);
  if (column !== undefined) {
    return column;
  }
  const spelled = sqlTextOf(node, names, new Set());
  if (spelled === undefined) {
    return undefined;
  }
  const text = normalizedSql(spelled);
  return ROWS.find((rows) =>
    new RegExp(
      String.raw`^\s*(?:${TABLE_ID[rows]}|(?:${[...names.sqlAliases[rows], SQL_TABLE[rows]].join("|")})\.id)\s*(?:::\s*\w+\s*)?$`,
      "iu",
    ).test(text),
  );
};

/** A `sql` template or a call on `sql`, as against a column or a subquery. */
const isWrappedSql = (node: Node, names: SourceNames): boolean => {
  const value = unwrap(node);
  return value.type === "TaggedTemplateExpression"
    ? isSqlName(value.tag, names)
    : value.type === "CallExpression" && sqlMethod(value, names) !== undefined;
};

const actsOnStoredRows = (file: string): boolean =>
  Object.hasOwn(DECISION_ROW_OWNERS, file);

const holdsPublishedRowIds = (file: string): boolean =>
  PUBLISHED_ROW_ID_HOLDERS.some((holder) => holder === file);

/** What a source may not state. */
export const refusedDecisionIdReads = (
  source: InspectedSource,
): DecisionIdRead[] =>
  RESOLVER_MODULES.has(source.file)
    ? []
    : decisionIdReads(source).filter(({ kind, rows }) =>
        kind === DECISION_ID_READ_KIND.ROW_ID_MINT
          ? !holdsPublishedRowIds(source.file)
          : rows === "published" || !actsOnStoredRows(source.file),
      );

/** The files the check covers: what ships of the API. */
export const decisionIdReadFiles = (repositoryRoot: string): string[] =>
  [...new Bun.Glob(`${API_ROOT}/**/*.{ts,tsx}`).scanSync(repositoryRoot)]
    .filter(
      (file) =>
        !/\.(?:test|fixture)\.tsx?$/u.test(file) &&
        !file.startsWith(TEST_SUPPORT_ROOT),
    )
    .toSorted();
