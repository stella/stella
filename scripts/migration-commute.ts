// Whether two migrations commute: applying them in either order leaves the
// same schema and rows. Fresh databases apply migrations in stamp order and
// deployed ones in merge order, so a pull request's migration may sort before
// newer base migrations only when it commutes with each of them.
//
// The judgement is conservative by construction. Every write names its target
// in a position read here (the object a DDL statement creates, alters or
// drops, a constraint or rename target, a grant or comment target, a row
// write target, and every identifier-like literal), and any statement this
// reader cannot follow makes the migration opaque, which commutes with
// nothing: a routine or DO body, a call to a function outside
// BUILTIN_FUNCTIONS, an unknown verb or object kind, CASCADE, session or
// default-privilege state, a grant over all objects of a kind, and a row
// write to a table it did not create (existing triggers and referential
// actions write tables the statement never names). Two known migrations
// commute when neither writes an object the other mentions anywhere; objects
// both only read do not order them.

import { FUNCTION_REPLACEMENT_GUARD_FROM_REVISION } from "../apps/api/src/db/function-dependent-index-reindex";
import { parseRequiresHeader } from "../apps/api/src/lib/db/migration-ledger";
import {
  migrationStatementTokens,
  parseMigrationStatements,
  UNIQUE_CONTRACT_MIGRATION_CUTOFF,
} from "./check-migration-safety";

type Token = ReturnType<typeof migrationStatementTokens>[number];

/**
 * Stamps at which a check starts or stops applying to migrations. A migration
 * that sorts before newer base migrations must still sort after every one of
 * them, or a rule would silently skip it.
 */
export const MIGRATION_STAMP_CUTOFFS = [
  UNIQUE_CONTRACT_MIGRATION_CUTOFF,
  FUNCTION_REPLACEMENT_GUARD_FROM_REVISION,
] as const;

type MigrationReach =
  | {
      known: true;
      /** Objects the migration creates, changes or drops. */
      writes: ReadonlySet<string>;
      /** Objects it reads by name (FROM, JOIN, REFERENCES, ON, ...). */
      reads: ReadonlySet<string>;
      /** Every identifier and identifier-like literal it contains. */
      mentions: ReadonlySet<string>;
      requires: readonly string[];
    }
  | { known: false; reason: string };

// Verbs whose statements this reader follows. Anything else is opaque.
const KNOWN_VERBS = new Set([
  "alter",
  "analyze",
  "comment",
  "create",
  "delete",
  "drop",
  "grant",
  "insert",
  "lock",
  // REFRESH MATERIALIZED VIEW reads tables it never names: not listed.
  "reindex",
  "revoke",
  "select",
  "set",
  "truncate",
  "update",
  "vacuum",
  "with",
]);

// Session settings that bound a migration without changing what it touches.
const NEUTRAL_SETTINGS = new Set([
  "idle_in_transaction_session_timeout",
  "lock_timeout",
  "statement_timeout",
]);

// Objects whose CREATE, ALTER or DROP this reader follows. Any other kind
// (functions, triggers, rules, extensions, ...) may run code or change state
// beyond the objects a statement names, so it is opaque.
const DDL_OBJECTS = new Set([
  "collation",
  "domain",
  "index",
  "policy",
  "publication",
  "role",
  "schema",
  "sequence",
  "statistics",
  "table",
  "type",
  "user",
  "view",
]);

// Words between a DDL verb and its object kind (CREATE OR REPLACE VIEW).
const DDL_MODIFIERS = new Set([
  "materialized",
  "or",
  "replace",
  "temp",
  "temporary",
  "unique",
  "unlogged",
]);

// A word after one of these is an object the statement touches.
const OBJECT_KEYWORDS = new Set([
  "analyze",
  "cluster",
  "collation",
  "constraint",
  "domain",
  "from",
  "index",
  "into",
  "join",
  "lock",
  "on",
  "owned",
  "policy",
  "publication",
  "references",
  "reindex",
  "role",
  "schema",
  "sequence",
  "table",
  "to",
  "truncate",
  "type",
  "update",
  "user",
  "using",
  "vacuum",
  "view",
]);

// Words between an object keyword and the object (ON TABLE t, OWNED BY t).
const OBJECT_PREFIXES = new Set([
  "by",
  "collation",
  "column",
  "concurrently",
  "constraint",
  "domain",
  "exists",
  "if",
  "index",
  "materialized",
  "not",
  "only",
  "policy",
  "publication",
  "role",
  "schema",
  "sequence",
  "statistics",
  "table",
  "type",
  "view",
]);

// Words that are never object names here: reading one after an object
// keyword (ON CONFLICT, ON DELETE, USING btree, TO PUBLIC) adds nothing.
const NOT_NAMES = new Set([
  "all",
  "and",
  "as",
  "brin",
  "btree",
  "cascade",
  "check",
  "commit",
  "conflict",
  "current_user",
  "default",
  "delete",
  "do",
  "drop",
  "each",
  "foreign",
  "gin",
  "gist",
  "hash",
  "insert",
  "key",
  "nothing",
  "null",
  "or",
  "primary",
  "public",
  "restrict",
  "row",
  "select",
  "session_user",
  "set",
  "spgist",
  "statement",
  "unique",
  "values",
  "where",
]);

// Calls that read no relation and keep no state of their own, when
// unqualified or qualified by pg_catalog. A call to any other function,
// sequence functions included, may read or write anything, so it makes the
// statement opaque.
const BUILTIN_FUNCTIONS = new Set([
  "abs",
  "array_agg",
  "array_length",
  "avg",
  "btrim",
  "ceil",
  "char_length",
  "coalesce",
  "concat",
  "count",
  "date_trunc",
  "decode",
  "encode",
  "extract",
  "floor",
  "gen_random_uuid",
  "greatest",
  "jsonb_array_length",
  "jsonb_build_array",
  "jsonb_build_object",
  "jsonb_typeof",
  "least",
  "left",
  "length",
  "lower",
  "max",
  "md5",
  "min",
  "now",
  "nullif",
  "position",
  "regexp_replace",
  "replace",
  "right",
  "round",
  "split_part",
  "string_agg",
  "substring",
  "sum",
  "to_char",
  "to_jsonb",
  "to_timestamp",
  "trim",
  "unnest",
  "upper",
  // pg_catalog reads that see no user rows.
  "cardinality",
  "clock_timestamp",
  "current_setting",
  "jsonb_extract_path_text",
  "jsonb_path_exists",
  "num_nonnulls",
  "octet_length",
  "pg_get_userbyid",
  "string_to_array",
]);

// Words before "(" that open a column list, a type modifier, a value list or
// a clause rather than calling a function. An unlisted one is refused, which
// is only strict.
const NON_CALL_WORDS = new Set([
  "all",
  "and",
  "any",
  "array",
  "as",
  "bit",
  "brin",
  "btree",
  "char",
  "character",
  "check",
  "decimal",
  "default",
  "distinct",
  "else",
  "enum",
  "exists",
  "filter",
  "from",
  "generated",
  "gin",
  "gist",
  "hash",
  "identity",
  "in",
  "include",
  "insert",
  "interval",
  "key",
  "list",
  "not",
  "numeric",
  "on",
  "or",
  "over",
  "range",
  "references",
  "returning",
  "row",
  "select",
  "then",
  "time",
  "timestamp",
  "to",
  "unique",
  "update",
  "using",
  "values",
  "varbit",
  "varchar",
  "when",
  "where",
  "with",
  "within",
]);

// Words whose "(" follows an object name rather than a callee.
const NAME_BEFORE_PAREN = new Set([
  "as",
  "exists",
  "index",
  "into",
  "on",
  "only",
  "references",
  "table",
  "view",
]);

/** The first token of the dotted name ending at `index` (s.t -> s). */
const nameStart = (tokens: readonly Token[], index: number) => {
  let start = index;
  while (
    tokens[start - 1]?.value === "." &&
    tokens[start - 2] !== undefined &&
    tokens[start - 2]?.kind !== "punctuation"
  ) {
    start -= 2;
  }
  return start;
};

// Row writes: verbs and the keyword that precedes each target.
const ROW_WRITES = new Map([
  ["delete", "from"],
  ["insert", "into"],
  ["truncate", "truncate"],
  ["update", "update"],
]);

const BREAKPOINT = "--> statement-breakpoint";

/**
 * The names a literal may hold: the whole value and each dotted segment,
 * quotes dropped, so 'public."my table"' names `my table` and `a.b` names
 * `a.b`, `a` and `b`.
 */
const literalNames = (value: string) => {
  const whole = value.toLowerCase().replaceAll('"', "").trim();
  return [
    ...new Set([whole, ...whole.split(".").map((part) => part.trim())]),
  ].filter((name) => name !== "" && !SHARED_SCHEMAS.has(name));
};

/**
 * A name plus each prefix ending at an underscore: an implicit name such as
 * `t_c_seq` or `t_pkey` then also mentions its table `t`.
 */
const withPrefixes = (name: string) => {
  const forms = [name];
  for (let index = name.indexOf("_"); index > 0;) {
    forms.push(name.slice(0, index));
    index = name.indexOf("_", index + 1);
  }
  return forms;
};

const SHARED_SCHEMAS = new Set(["pg_catalog", "public"]);

const ALTER_ACTIONS = new Set([
  "add",
  "alter",
  "attach",
  "detach",
  "disable",
  "drop",
  "enable",
  "force",
  "inherit",
  "no",
  "owner",
  "rename",
  "replica",
  "reset",
  "set",
  "validate",
]);

/** Reads the object list after `start` (a, b; s.t) into names. */
const readObjects = (
  tokens: readonly Token[],
  start: number,
  names: Set<string>,
) => {
  let cursor = start;
  while (
    tokens[cursor]?.kind === "word" &&
    OBJECT_PREFIXES.has(tokens[cursor]?.value ?? "")
  ) {
    cursor++;
  }
  const read: string[] = [];
  for (;;) {
    const first = tokens[cursor];
    if (first === undefined || first.kind === "punctuation") {
      break;
    }
    const parts = [first];
    cursor++;
    for (
      let part = tokens[cursor + 1];
      tokens[cursor]?.value === "." &&
      part !== undefined &&
      part.kind !== "punctuation";
      part = tokens[cursor + 1]
    ) {
      parts.push(part);
      cursor += 2;
    }
    for (const [position, part] of parts.entries()) {
      const name = part.value.toLowerCase();
      // A quoted name ("user") is always a name; a bare word is one unless
      // it is SQL. The public and catalog schemas qualify, never conflict.
      const isName =
        SHARED_SCHEMAS.has(name) && position < parts.length - 1
          ? false
          : part.kind === "identifier" ||
            (!NOT_NAMES.has(name) &&
              !OBJECT_KEYWORDS.has(name) &&
              !OBJECT_PREFIXES.has(name) &&
              !BUILTIN_FUNCTIONS.has(name));
      if (isName) {
        names.add(name);
        read.push(name);
      }
    }
    const after = tokens[cursor + 1];
    if (
      tokens[cursor]?.value !== "," ||
      // ALTER TABLE t DROP CONSTRAINT c, ADD ... starts the next action.
      (after?.kind === "word" && ALTER_ACTIONS.has(after.value))
    ) {
      break;
    }
    cursor++;
  }
  return read;
};

// Verbs whose every named object is written.
const WRITE_VERBS = new Set(["reindex", "truncate"]);

// ALTER TABLE ... DROP <these> removes only the named part; any other DROP
// (a column, with or without COLUMN, or an identity and its sequence) also
// drops what depends on it by catalog.
const NARROW_TABLE_DROPS = new Set([
  "constraint",
  "default",
  "expression",
  "not",
]);

// PostgreSQL truncates longer names, and an implicit name truncated at the
// limit no longer starts with its table's name.
const NAME_LIMIT = 63;

// The longest suffix of an implicit name (t_c_check) plus its two separators.
const IMPLICIT_NAME_EXTRA = "_check".length + 1;

// The `expr_` an expression index column adds to its implicit name.
const EXPRESSION_NAME_WIDTH = "expr_".length;

const byteLength = (value: string) => new TextEncoder().encode(value).length;

// Words that give a column or table constraint an implicit name, or a
// sequence (serial, identity) one.
const IMPLICIT_NAMING = new Set([
  "bigserial",
  "check",
  "exclude",
  "foreign",
  "identity",
  "primary",
  "references",
  "serial",
  "serial2",
  "serial4",
  "serial8",
  "smallserial",
  "unique",
]);

// Words that open a table constraint rather than a column.
const TABLE_CONSTRAINTS = new Set([
  "check",
  "exclude",
  "foreign",
  "primary",
  "unique",
]);

// Words before the column an ALTER TABLE action names.
const ACTION_WORDS = new Set(["add", "alter", "column", "exists", "if", "not"]);

/** The index after the parenthesized group opening at `open`. */
const groupEnd = (tokens: readonly Token[], open: number) => {
  let depth = 0;
  for (let cursor = open; cursor < tokens.length; cursor++) {
    const value = tokens[cursor]?.value;
    depth += value === "(" ? 1 : 0;
    depth -= value === ")" ? 1 : 0;
    if (depth === 0) {
      return cursor + 1;
    }
  }
  return tokens.length;
};

/** Bytes of the names in `tokens`, each with a separator. */
const namesWidth = (tokens: readonly Token[]) =>
  tokens
    .filter(({ kind }) => kind !== "punctuation")
    .reduce((width, { value }) => width + byteLength(value) + 1, 0);

/**
 * Bytes an implicit name adds to its table's for one column definition,
 * table constraint or ALTER TABLE action, or 0 when it builds none.
 */
const itemWidth = (item: readonly Token[]) => {
  let first = 0;
  while (ACTION_WORDS.has(item[first]?.value ?? "")) {
    first++;
  }
  const head = item[first]?.value ?? "";
  if (head === "like") {
    // LIKE ... INCLUDING copies indexes under names built here.
    return NAME_LIMIT;
  }
  if (
    (head === "constraint" && item[first]?.kind === "word") ||
    !item.some(({ value }) => IMPLICIT_NAMING.has(value))
  ) {
    return 0;
  }
  if (!TABLE_CONSTRAINTS.has(head)) {
    // A column: t_c_seq, t_c_key, t_c_fkey, t_c_check.
    return byteLength(head) + 1;
  }
  // A table constraint: its column list, or every name its check reads.
  const open = item.findIndex(({ value }) => value === "(");
  return open === -1
    ? NAME_LIMIT
    : namesWidth(item.slice(open + 1, groupEnd(item, open) - 1));
};

/** Splits `tokens` at commas outside parentheses. */
const splitItems = (tokens: readonly Token[]) => {
  const items: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    depth += token.value === "(" ? 1 : 0;
    depth -= token.value === ")" ? 1 : 0;
    if (token.value === "," && depth === 0) {
      items.push([]);
    } else {
      items.at(-1)?.push(token);
    }
  }
  return items;
};

/** The index just past the possibly qualified name starting at `start`. */
const nameEnd = (tokens: readonly Token[], start: number) => {
  let cursor = start;
  while (tokens[cursor + 1]?.value === ".") {
    cursor += 2;
  }
  return cursor + 1;
};

/**
 * The longest implicit name the statement may build, in bytes: its table's
 * name plus the columns of each unnamed constraint, serial or identity
 * column and unnamed index, plus a suffix. Names over the limit are cut, so
 * two may collide whichever migration runs first.
 */
const implicitNameBound = (tokens: readonly Token[]) => {
  const verb = tokens[0]?.value ?? "";
  let at = 1;
  while (DDL_MODIFIERS.has(tokens[at]?.value ?? "")) {
    at++;
  }
  const kind = tokens[at]?.value ?? "";
  const skip = (from: number) => {
    let cursor = from;
    while (
      /^(?:concurrently|exists|if|not|only)$/u.test(tokens[cursor]?.value ?? "")
    ) {
      cursor++;
    }
    return cursor;
  };
  if (verb === "create" && kind === "index") {
    const named = tokens[skip(at + 1)]?.value !== "on";
    const on = tokens.findIndex(({ value }) => value === "on");
    if (named || on === -1) {
      return 0;
    }
    const table = skip(on + 1);
    const after = nameEnd(tokens, table);
    // USING <method> may stand between the table and its column list.
    const open = tokens.findIndex(
      ({ value }, index) => index >= after && value === "(",
    );
    // An expression column is named `expr`, so every index counts it too.
    return (
      byteLength(tokens[after - 1]?.value ?? "") +
      (open === -1
        ? NAME_LIMIT
        : namesWidth(tokens.slice(open + 1, groupEnd(tokens, open) - 1))) +
      EXPRESSION_NAME_WIDTH +
      IMPLICIT_NAME_EXTRA
    );
  }
  if ((verb !== "create" && verb !== "alter") || kind !== "table") {
    return 0;
  }
  const table = skip(at + 1);
  const after = nameEnd(tokens, table);
  const tableWidth = byteLength(tokens[after - 1]?.value ?? "");
  const body =
    verb === "create" && tokens[after]?.value === "("
      ? tokens.slice(after + 1, groupEnd(tokens, after) - 1)
      : tokens.slice(after);
  const widest = Math.max(0, ...splitItems(body).map(itemWidth));
  return widest === 0 ? 0 : tableWidth + widest + IMPLICIT_NAME_EXTRA;
};

type Touched = { reads: Set<string>; writes: Set<string> };

/** Why a CREATE, ALTER or DROP head is opaque, after writing its object. */
const ddlHeadRefusal = (
  tokens: readonly Token[],
  verb: string,
  writes: Set<string>,
): string | null => {
  let at = 1;
  while (DDL_MODIFIERS.has(tokens[at]?.value ?? "")) {
    at++;
  }
  const kind = tokens[at]?.value ?? "";
  if (!DDL_OBJECTS.has(kind)) {
    return `${verb.toUpperCase()} ${kind.toUpperCase()}`;
  }
  if (verb === "drop") {
    // A dropped object's dependents (views over it, constraints on its
    // index, objects a role owns) fail or go by catalog, not by name.
    return `DROP ${kind.toUpperCase()}`;
  }
  // The object the statement writes is always a name, so a shared one is
  // always seen. CREATE INDEX may leave it out; its implicit name then starts
  // with the table's, which the index is written as.
  if (readObjects(tokens, at + 1, writes).length > 0) {
    return null;
  }
  const on = tokens.findIndex(({ value }) => value === "on");
  const unnamedIndex =
    verb === "create" &&
    kind === "index" &&
    on !== -1 &&
    readObjects(tokens, on + 1, writes).length > 0;
  return unnamedIndex
    ? null
    : `${verb.toUpperCase()} ${kind.toUpperCase()} without a name read here`;
};

/** Whether the token at `index` calls a function this reader cannot see. */
const isOpaqueCall = (
  tokens: readonly Token[],
  text: string,
  index: number,
) => {
  const token = tokens[index];
  const next = tokens[index + 1];
  if (
    token === undefined ||
    token.kind === "punctuation" ||
    next?.value !== "(" ||
    // Operators are no tokens: x = (SELECT ...) calls nothing.
    text.slice(token.index + token.value.length, next.index).trim() !== "" ||
    (token.kind === "word" && NON_CALL_WORDS.has(token.value))
  ) {
    return false;
  }
  const start = nameStart(tokens, index);
  const qualifier = start < index ? tokens[start]?.value : undefined;
  // A builtin name in another schema (app.now()) is that schema's function.
  if (
    BUILTIN_FUNCTIONS.has(token.value) &&
    (qualifier === undefined || qualifier === "pg_catalog")
  ) {
    return false;
  }
  // ON names a table only in CREATE INDEX ... ON t (...); after JOIN or in a
  // policy it starts an expression. The keyword must be a bare word right
  // before the name: operators are no tokens, so `view + f(` hides one.
  const keyword = tokens[start - 1];
  const first = tokens[start];
  const adjacent =
    keyword?.kind === "word" &&
    first !== undefined &&
    text.slice(keyword.index + keyword.value.length, first.index).trim() === "";
  const createsIndex =
    tokens[0]?.value === "create" &&
    tokens.slice(1, 3).some(({ value }) => value === "index");
  const before = keyword?.value ?? "";
  return !(
    adjacent &&
    NAME_BEFORE_PAREN.has(before) &&
    (before !== "on" || createsIndex)
  );
};

/**
 * The objects listed after `start` as schema-qualified names, `public`
 * filled in, so a table created in one schema never stands for a same-named
 * table in another.
 */
const qualifiedObjects = (tokens: readonly Token[], start: number) => {
  let cursor = start;
  while (
    tokens[cursor]?.kind === "word" &&
    OBJECT_PREFIXES.has(tokens[cursor]?.value ?? "")
  ) {
    cursor++;
  }
  const objects: string[] = [];
  for (;;) {
    const parts: string[] = [];
    for (
      let part = tokens[cursor];
      part !== undefined && part.kind !== "punctuation";
      part = tokens[cursor]
    ) {
      // Words arrive lowercased; a quoted name keeps its case, as PostgreSQL
      // does, so "User" never stands for user.
      parts.push(part.value);
      cursor++;
      if (tokens[cursor]?.value !== ".") {
        break;
      }
      cursor++;
    }
    if (parts.length === 0) {
      return objects;
    }
    objects.push((parts.length === 1 ? ["public", ...parts] : parts).join("."));
    if (tokens[cursor]?.value !== ",") {
      return objects;
    }
    cursor++;
  }
};

/** The first target of the row write whose verb is at `index`, or -1. */
const rowWriteTarget = (tokens: readonly Token[], index: number) => {
  const verb = tokens[index]?.value ?? "";
  const keyword = ROW_WRITES.get(verb);
  if (keyword === verb) {
    return index + 1;
  }
  return tokens[index + 1]?.value === keyword ? index + 2 : -1;
};

/**
 * Why the row write at `index` is opaque: a target the migration did not
 * create may fire triggers or referential actions the statement never names.
 */
const rowWriteRefusal = (
  tokens: readonly Token[],
  index: number,
  writes: Set<string>,
  created: ReadonlySet<string>,
): string | null => {
  const at = rowWriteTarget(tokens, index);
  if (at > 0) {
    readObjects(tokens, at, writes);
  }
  const targets = at > 0 ? qualifiedObjects(tokens, at) : [];
  const foreign = targets.filter((target) => !created.has(target));
  return targets.length > 0 && foreign.length === 0
    ? null
    : `a row write to ${foreign.join(", ") || "an unread target"}, which may fire triggers or referential actions`;
};

/** Whether the object after keyword `keyword` is written, not only read. */
const writesObjectAfter = (verb: string, keyword: string) =>
  WRITE_VERBS.has(verb) ||
  keyword === "into" ||
  (keyword === "constraint" && (verb === "create" || verb === "alter")) ||
  (keyword === "to" && verb === "alter") ||
  (keyword === "on" &&
    (verb === "grant" || verb === "revoke" || verb === "comment"));

type StructuralCheck = (
  tokens: readonly Token[],
  index: number,
) => string | null;

const altersTable = (tokens: readonly Token[]) =>
  tokens[0]?.value === "alter" && tokens[1]?.value === "table";

// DROP CONSTRAINT c, or ALTER [COLUMN] c DROP DEFAULT / EXPRESSION / NOT
// NULL; a bare DROP <word> elsewhere drops a column named like a keyword.
const droppedColumn: StructuralCheck = (tokens, index) => {
  const next = tokens[index + 1];
  const ofColumn =
    tokens[index - 2]?.value === "alter" ||
    (tokens[index - 2]?.value === "column" &&
      tokens[index - 3]?.value === "alter");
  const narrow =
    next?.kind === "word" &&
    NARROW_TABLE_DROPS.has(next.value) &&
    (next.value === "constraint" || ofColumn);
  return altersTable(tokens) && tokens[index]?.value === "drop" && !narrow
    ? "ALTER TABLE ... DROP COLUMN"
    : null;
};

// A new column type must fit every view, rule and index that reads it.
const retypedColumn: StructuralCheck = (tokens, index) =>
  altersTable(tokens) && tokens[index]?.value === "type"
    ? "ALTER TABLE ... ALTER COLUMN ... TYPE"
    : null;

// SELECT ... INTO creates a table the reader does not name.
const selectInto: StructuralCheck = (tokens, index) =>
  tokens[index]?.value === "into" &&
  (tokens[0]?.value === "select" || tokens[0]?.value === "with")
    ? "SELECT ... INTO"
    : null;

// SET SCHEMA moves indexes, sequences and array types by catalog, and a
// role or database setting changes every later session's defaults.
const movedOrSet: StructuralCheck = (tokens, index) => {
  const word = tokens[index]?.value ?? "";
  if (word === "set" && tokens[index + 1]?.value === "schema") {
    return "SET SCHEMA";
  }
  const kind = tokens[1]?.value ?? "";
  return (word === "set" || word === "reset") &&
    tokens[0]?.value === "alter" &&
    /^(?:database|role|user)$/u.test(kind)
    ? `ALTER ${kind.toUpperCase()} ... ${word.toUpperCase()}`
    : null;
};

// A partition or an inheritance child changes a parent it only names.
const partitionOrChild: StructuralCheck = (tokens, index) => {
  const word = tokens[index]?.value ?? "";
  const next = tokens[index + 1]?.value ?? "";
  const partition =
    word === "partition" &&
    (next === "of" ||
      /^(?:attach|detach)$/u.test(tokens[index - 1]?.value ?? ""));
  return partition || /^(?:inherit|inherits)$/u.test(word)
    ? `${word.toUpperCase()} ${next.toUpperCase()}`
    : null;
};

const STRUCTURAL_CHECKS: readonly StructuralCheck[] = [
  droppedColumn,
  retypedColumn,
  selectInto,
  movedOrSet,
  partitionOrChild,
];

/**
 * Why the word at `index` changes objects by catalog rather than by name.
 */
const structuralRefusal = (
  tokens: readonly Token[],
  index: number,
): string | null => {
  if (tokens[index]?.kind !== "word") {
    return null;
  }
  for (const check of STRUCTURAL_CHECKS) {
    const refusal = check(tokens, index);
    if (refusal !== null) {
      return refusal;
    }
  }
  return null;
};

/** Why the token at `index` makes its statement opaque, or null. */
const tokenRefusal = (
  { tokens, text }: { tokens: readonly Token[]; text: string },
  index: number,
  touched: Touched,
  created: ReadonlySet<string>,
): string | null => {
  const verb = tokens[0]?.value ?? "";
  const token = tokens[index];
  const previous = tokens[index - 1]?.value ?? "";
  const next = tokens[index + 1]?.value ?? "";
  const grants = verb === "grant" || verb === "revoke";
  if (token?.kind !== "word") {
    return isOpaqueCall(tokens, text, index)
      ? `a call to ${token?.value ?? ""}()`
      : null;
  }
  // ON DELETE CASCADE and ON UPDATE CASCADE name a referential action; a
  // quoted object named "update" before CASCADE is no such action.
  const referentialAction =
    tokens[index - 1]?.kind === "word" &&
    /^(?:delete|update)$/u.test(previous) &&
    tokens[index - 2]?.value === "on";
  if (token.value === "cascade" && !referentialAction) {
    // DROP ... CASCADE and TRUNCATE ... CASCADE reach dependents by catalog,
    // not by name.
    return `${verb.toUpperCase()} ... CASCADE`;
  }
  if (
    grants &&
    token.value === "all" &&
    /^(?:tables|sequences|functions|routines|procedures)$/u.test(next)
  ) {
    return `${verb.toUpperCase()} ON ALL ${next.toUpperCase()}`;
  }
  if (isOpaqueCall(tokens, text, index)) {
    return `a call to ${token.value}()`;
  }
  const structural = structuralRefusal(tokens, index);
  if (structural !== null) {
    return structural;
  }
  // ON DELETE, FOR UPDATE, DO UPDATE and INSTEAD OF INSERT write nothing.
  const writesRows =
    ROW_WRITES.has(token.value) &&
    !grants &&
    !/^(?:after|before|do|for|instead|key|of|on|or|,)$/u.test(previous);
  return writesRows
    ? rowWriteRefusal(tokens, index, touched.writes, created)
    : null;
};

/** Reads the object after the keyword at `index` into reads or writes. */
const readKeywordObject = (
  tokens: readonly Token[],
  index: number,
  touched: Touched,
  created: Set<string>,
): string | null => {
  const verb = tokens[0]?.value ?? "";
  const token = tokens[index];
  const previous = tokens[index - 1]?.value ?? "";
  if (
    token === undefined ||
    token.kind === "punctuation" ||
    !OBJECT_KEYWORDS.has(token.value) ||
    (token.value === "update" && /^(?:on|for|do|key)$/u.test(previous))
  ) {
    return null;
  }
  // A policy changes which rows its table shows.
  const written =
    writesObjectAfter(verb, token.value) ||
    (token.value === "on" && tokens[1]?.value === "policy");
  const read = readObjects(
    tokens,
    index + 1,
    written ? touched.writes : touched.reads,
  );
  // A written name spelled like SQL (RENAME TO count) is one this reader
  // skips, so it cannot say what the statement writes.
  if (written && read.length === 0 && tokens[index + 1]?.kind === "word") {
    return `${token.value.toUpperCase()} ${(tokens[index + 1]?.value ?? "").toUpperCase()}, a written name this reader does not read`;
  }
  // CREATE TABLE IF NOT EXISTS may find the table already there, with its
  // triggers and references, and a temporary table is no table in public,
  // so neither creates anything the reader can rely on.
  const temporary = tokens
    .slice(1, index)
    .some(({ value }) => value === "temp" || value === "temporary");
  if (
    verb === "create" &&
    token.value === "table" &&
    index <= 3 &&
    !temporary &&
    tokens[index + 1]?.value !== "if"
  ) {
    for (const name of qualifiedObjects(tokens, index + 1)) {
      created.add(name);
    }
  }
  return null;
};

/** Why one statement is opaque, or null after adding the objects it names. */
const statementReach = (
  tokens: readonly Token[],
  text: string,
  touched: Touched,
  created: Set<string>,
): string | null => {
  const verb = tokens.at(0)?.value ?? "";
  if (!KNOWN_VERBS.has(verb)) {
    return `a statement starting with ${verb.toUpperCase() || "nothing"}`;
  }
  if (verb === "set") {
    const setting =
      tokens.at(1)?.value === "local" ? tokens.at(2) : tokens.at(1);
    return NEUTRAL_SETTINGS.has(setting?.value ?? "")
      ? null
      : `SET ${(setting?.value ?? "").toUpperCase()}`;
  }
  const head =
    verb === "create" || verb === "alter" || verb === "drop"
      ? ddlHeadRefusal(tokens, verb, touched.writes)
      : null;
  if (head !== null) {
    return head;
  }
  if (
    (verb === "grant" || verb === "revoke") &&
    !tokens.some(({ value }) => value === "on")
  ) {
    // A role membership grant changes both roles.
    readObjects(tokens, 1, touched.writes);
    const grantee = tokens.findIndex(({ value }) =>
      /^(?:to|from)$/u.test(value),
    );
    if (grantee !== -1) {
      readObjects(tokens, grantee + 1, touched.writes);
    }
  }
  for (const index of tokens.keys()) {
    const refusal = tokenRefusal({ tokens, text }, index, touched, created);
    if (refusal !== null) {
      return refusal;
    }
    const unread = readKeywordObject(tokens, index, touched, created);
    if (unread !== null) {
      return unread;
    }
  }
  // The shared schemas never order two migrations, so one that writes them
  // (a grant on public, a renamed "public") is one this reader cannot judge.
  const shared = [...touched.writes].find((name) => SHARED_SCHEMAS.has(name));
  if (shared !== undefined) {
    return `a write to the shared schema ${shared}`;
  }
  // A grant, revoke or comment always changes something; one whose target
  // this reader did not take as written is one it does not follow.
  const changesObject =
    verb === "grant" || verb === "revoke" || verb === "comment";
  return changesObject && touched.writes.size === 0
    ? `${verb.toUpperCase()} on an object kind this reader does not follow`
    : null;
};

/** What one migration's SQL touches, or why it cannot be judged. */
export const migrationReach = (sql: string): MigrationReach => {
  const reads = new Set<string>();
  const writes = new Set<string>();
  const mentions = new Set<string>();
  const created = new Set<string>();
  // The migrator splits on the breakpoint marker wherever it stands, even in
  // a comment or a string, so each part is parsed on its own.
  let partLine = 0;
  const statements = sql.split(BREAKPOINT).flatMap((part) => {
    const offset = partLine;
    partLine += part.split("\n").length - 1;
    return parseMigrationStatements(part).map((statement) => ({
      statement,
      line: statement.line + offset,
      enclosingLine:
        statement.enclosingLine === undefined
          ? undefined
          : statement.enclosingLine + offset,
    }));
  });
  for (const { statement, line, enclosingLine } of statements) {
    if (enclosingLine !== undefined) {
      return {
        known: false,
        reason: `the routine or DO body at line ${enclosingLine}`,
      };
    }
    const tokens = migrationStatementTokens(statement);
    if (tokens.length === 0) {
      continue;
    }
    // Each statement's writes start empty, so a statement that writes
    // nothing shows even when an earlier one wrote the same object.
    const statementWrites = new Set<string>();
    const opaque = statementReach(
      tokens,
      statement.text,
      { reads, writes: statementWrites },
      created,
    );
    if (opaque !== null) {
      return { known: false, reason: `${opaque} at line ${line}` };
    }
    for (const name of statementWrites) {
      writes.add(name);
    }
    if (
      implicitNameBound(tokens) >= NAME_LIMIT ||
      tokens.some(({ value }) => byteLength(value) >= NAME_LIMIT)
    ) {
      return {
        known: false,
        reason: `names that may reach the identifier length limit at line ${line}`,
      };
    }
    for (const token of tokens) {
      if (token.kind !== "punctuation") {
        for (const form of withPrefixes(token.value.toLowerCase())) {
          mentions.add(form);
        }
      }
    }
    // A literal writes when it defines a label (CREATE or ALTER TYPE);
    // elsewhere ('s'::regclass, a label a CHECK compares with) it is read, so
    // a migration adding that label still orders it.
    const definesLabels =
      (tokens[0]?.value === "create" || tokens[0]?.value === "alter") &&
      tokens[1]?.value === "type";
    for (const literal of statement.literals) {
      for (const name of literalNames(literal.value)) {
        (definesLabels ? writes : reads).add(name);
      }
    }
  }
  for (const name of [...reads, ...writes]) {
    for (const form of withPrefixes(name)) {
      mentions.add(form);
    }
  }
  return {
    known: true,
    writes,
    reads,
    mentions,
    requires: parseRequiresHeader(sql).dependencies,
  };
};

/**
 * Null when `earlier` (sorting first) and `later` commute, else why not.
 * `laterName` is the later migration's folder, which `earlier` must not
 * require: a requirement on a migration it sorts before is an order.
 */
export const commuteRefusal = ({
  earlier,
  later,
  laterName,
}: {
  earlier: MigrationReach;
  later: MigrationReach;
  laterName: string;
}): string | null => {
  if (!earlier.known) {
    return `it holds ${earlier.reason}`;
  }
  if (!later.known) {
    return `${laterName} holds ${later.reason}`;
  }
  if (earlier.requires.includes(laterName)) {
    return `it requires ${laterName}`;
  }
  const shared = new Set([
    ...[...earlier.writes].filter((name) => later.mentions.has(name)),
    ...[...later.writes].filter((name) => earlier.mentions.has(name)),
  ]);
  return shared.size === 0
    ? null
    : `one writes what the other names: ${[...shared].toSorted().slice(0, 5).join(", ")}`;
};

const stampOf = (directory: string) =>
  /(?:^|\/)([0-9]{14})_[^/]+$/u.exec(directory)?.[1];

const folderOf = (directory: string) => directory.split("/").at(-1) ?? "";

type MigrationOrderViolation =
  | {
      type: "stale-timestamp";
      directory: string;
      newestBaseDirectory: string;
    }
  | {
      type: "order-dependent";
      directory: string;
      newerBaseDirectory: string;
      reason: string;
    };

/**
 * An added migration must sort after every migration its branch started
 * from and after every stamp cutoff. It may sort before base migrations
 * merged since then only when it commutes with each of them and introduces
 * no online step: startup and the online index check treat the newest folder
 * name as the deploying migration.
 */
export const findMigrationOrderViolations = ({
  addedDirectories,
  mergeBaseDirectories,
  baseDirectories,
  readAddedSql,
  readBaseSql,
  introducesOnlineStep,
}: {
  addedDirectories: readonly string[];
  mergeBaseDirectories: readonly string[];
  baseDirectories: readonly string[];
  readAddedSql: (directory: string) => string;
  readBaseSql: (directory: string) => string;
  introducesOnlineStep: (directory: string) => boolean;
}): MigrationOrderViolation[] => {
  // Stamps are fixed-width digits, so string order is numeric order.
  let newestAtStart: string | undefined;
  for (const directory of mergeBaseDirectories) {
    const stamp = stampOf(directory);
    if (stamp !== undefined && stamp > (stampOf(newestAtStart ?? "") ?? "")) {
      newestAtStart = directory;
    }
  }
  const floor = [stampOf(newestAtStart ?? "") ?? "", ...MIGRATION_STAMP_CUTOFFS]
    .toSorted()
    .at(-1);
  const reaches = new Map<string, MigrationReach>();
  const baseReach = (directory: string) => {
    const known =
      reaches.get(directory) ?? migrationReach(readBaseSql(directory));
    reaches.set(directory, known);
    return known;
  };
  return addedDirectories.flatMap((directory): MigrationOrderViolation[] => {
    const stamp = stampOf(directory);
    if (stamp === undefined) {
      return [];
    }
    if (floor !== undefined && stamp <= floor) {
      return [
        {
          type: "stale-timestamp",
          directory,
          newestBaseDirectory:
            newestAtStart !== undefined && stampOf(newestAtStart) === floor
              ? newestAtStart
              : `the stamp cutoff ${floor}`,
        },
      ];
    }
    const newer = baseDirectories.filter(
      (base) => (stampOf(base) ?? "") >= stamp,
    );
    if (newer.length === 0) {
      return [];
    }
    if (introducesOnlineStep(folderOf(directory))) {
      return newer.slice(0, 1).map((newerBaseDirectory) => ({
        type: "order-dependent",
        directory,
        newerBaseDirectory,
        reason: "it introduces an online step",
      }));
    }
    const reach = migrationReach(readAddedSql(directory));
    return newer.flatMap((newerBaseDirectory): MigrationOrderViolation[] => {
      // Deployed databases ran that online step before this migration;
      // fresh ones would run this migration first.
      const reason = introducesOnlineStep(folderOf(newerBaseDirectory))
        ? `${folderOf(newerBaseDirectory)} introduces an online step`
        : commuteRefusal({
            earlier: reach,
            later: baseReach(newerBaseDirectory),
            laterName: folderOf(newerBaseDirectory),
          });
      return reason === null
        ? []
        : [{ type: "order-dependent", directory, newerBaseDirectory, reason }];
    });
  });
};
