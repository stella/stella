// Whether two migrations commute: applying them in either order leaves the
// same schema and rows. Fresh databases apply migrations in stamp order and
// deployed ones in merge order, so a pull request's migration may sort before
// newer base migrations only when it commutes with each of them.
//
// The reader follows an allow-list of statement shapes it models clause by
// clause: timeout settings, CREATE TABLE, CREATE INDEX, ALTER TABLE adding
// columns and constraints or changing defaults, NOT NULL, row security and
// names, policies, grants and revokes, comments, enum types, and rows written
// into a table the same migration created. Any other statement, clause or
// word makes the migration opaque, and an opaque migration commutes with
// nothing. Expressions that run while migrating (column defaults and checks
// on existing tables, index expressions, inserted values) may call only pure
// builtins; expressions that are only stored (policies, defaults set for
// later rows) may name anything, which counts as a mention.
//
// Each known migration writes the objects its statements create or change
// and mentions every name and name-like literal it contains. Two known
// migrations commute when neither writes a name the other mentions.

import { FUNCTION_REPLACEMENT_GUARD_FROM_REVISION } from "../apps/api/src/db/function-replacement-guard";
import { parseRequiresHeader } from "../apps/api/src/lib/db/migration-ledger";
import {
  parseMigrationStatements,
  UNIQUE_CONTRACT_MIGRATION_CUTOFF,
} from "./migration-statements";
import { sourceLineNumber } from "./source-line-number.ts";

type Statement = ReturnType<typeof parseMigrationStatements>[number];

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
      /** Objects the migration creates or changes. */
      writes: ReadonlySet<string>;
      /** Every name and name-like literal it contains, with prefixes. */
      mentions: ReadonlySet<string>;
      requires: readonly string[];
    }
  | { known: false; reason: string };

// Session settings that bound a migration without changing what it touches.
const NEUTRAL_SETTINGS = new Set([
  "idle_in_transaction_session_timeout",
  "lock_timeout",
  "statement_timeout",
]);

// Calls that read no relation and keep no state of their own, when
// unqualified or qualified by pg_catalog.
const BUILTIN_FUNCTIONS = new Set([
  "abs",
  "array_agg",
  "array_length",
  "avg",
  "btrim",
  "cardinality",
  "ceil",
  "char_length",
  "clock_timestamp",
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
  "jsonb_extract_path_text",
  "jsonb_path_exists",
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
  "num_nonnulls",
  "octet_length",
  "position",
  "regexp_replace",
  "replace",
  "right",
  "round",
  "split_part",
  "string_agg",
  "string_to_array",
  "substring",
  "sum",
  "to_char",
  "to_jsonb",
  "to_timestamp",
  "trim",
  "unnest",
  "upper",
]);

// Words before "(" that open a list, a clause or a type modifier rather than
// calling a function.
const NON_CALL_WORDS = new Set([
  "all",
  "and",
  "any",
  "array",
  "as",
  "between",
  "bit",
  "char",
  "character",
  "decimal",
  "distinct",
  "else",
  "exists",
  "filter",
  "from",
  "in",
  "interval",
  "is",
  "like",
  "not",
  "numeric",
  "on",
  "or",
  "over",
  "row",
  "some",
  "then",
  "time",
  "timestamp",
  "varbit",
  "varchar",
  "when",
  "where",
  "within",
]);

// Operators whose builtin meaning is pure. No migration defines operators.
const STANDARD_OPERATORS = new Set([
  "!=",
  "!~",
  "!~*",
  "#>",
  "#>>",
  "%",
  "&&",
  "*",
  "+",
  "-",
  "->",
  "->>",
  "/",
  "::",
  "<",
  "<=",
  "<>",
  "<@",
  "=",
  ">",
  ">=",
  "?",
  "?&",
  "?|",
  "@>",
  "@@",
  "^",
  "||",
  "~",
  "~*",
]);

// Words that start a query, which may read through views, row security or
// functions that no statement here names.
const QUERY_WORDS = new Set([
  "delete",
  "insert",
  "into",
  "merge",
  "select",
  "update",
  "values",
  "with",
]);

// The public and catalog schemas qualify names and never order migrations,
// so a write to one is refused.
const SHARED_SCHEMAS = new Set(["pg_catalog", "public"]);

// PostgreSQL cuts longer names, and two names cut at the limit may collide.
const NAME_LIMIT = 63;

// The longest suffix of an implicit name (t_c_check) plus its separators.
const IMPLICIT_NAME_EXTRA = "_check".length + 1;

// A name no SQL identifier spells, written by every constraint drop.
const CONSTRAINT_DROP = "\u0000constraint drop";

// The `expr999_` each expression column adds to an index's implicit name.
const EXPRESSION_NAME_WIDTH = "expr999_".length;

const SERIAL_TYPES = new Set([
  "bigserial",
  "serial",
  "serial2",
  "serial4",
  "serial8",
  "smallserial",
]);

// Words that end a column's type and start one of its constraints.
const COLUMN_CONSTRAINT_WORDS = new Set([
  "check",
  "collate",
  "constraint",
  "default",
  "generated",
  "not",
  "null",
  "primary",
  "references",
  "unique",
]);

const PRIVILEGES = new Set([
  "all",
  "delete",
  "execute",
  "insert",
  "references",
  "select",
  "trigger",
  "truncate",
  "update",
  "usage",
]);

const BREAKPOINT = "--> statement-breakpoint";

const byteLength = (value: string) => new TextEncoder().encode(value).length;

/**
 * A name plus each prefix ending at an underscore, and the name without
 * leading underscores: an implicit name such as `t_c_seq` or `t_pkey`, or a
 * table's array type `_t`, then also mentions `t`.
 */
const withPrefixes = (name: string) => {
  const forms = new Set<string>();
  // The name with each count of its leading underscores dropped, and each
  // of those cut before every later underscore.
  for (let start = 0; start === 0 || name.charAt(start - 1) === "_"; start++) {
    const form = name.slice(start);
    forms.add(form);
    for (
      let index = form.indexOf("_", 1);
      index > 0;
      index = form.indexOf("_", index + 1)
    ) {
      forms.add(form.slice(0, index));
    }
  }
  forms.delete("");
  return [...forms];
};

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

type Lexeme = {
  kind:
    "word" | "identifier" | "literal" | "number" | "operator" | "punctuation";
  /** Lowercased for words and identifiers; the literal's value. */
  value: string;
  /** A quoted identifier's own spelling, a word's lowercased one. */
  exact: string;
};

const LEXEME =
  /\s+|[A-Za-z_][A-Za-z0-9_$]*|[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?|\.[0-9]+(?:[eE][+-]?[0-9]+)?|[(),;[\].]|[+\-*/<>=~!@#%^&|?:]+|./gu;

/** The statement's lexemes, or why one is outside what this reader reads. */
const lex = (statement: Statement): Lexeme[] | string => {
  const placed: { index: number; lexeme: Lexeme }[] = [];
  for (const { index, name } of statement.identifiers) {
    placed.push({
      index,
      lexeme: { kind: "identifier", value: name.toLowerCase(), exact: name },
    });
  }
  for (const { index, value } of statement.literals) {
    placed.push({ index, lexeme: { kind: "literal", value, exact: value } });
  }
  for (const match of statement.text.matchAll(LEXEME)) {
    const [text] = match;
    if (/^\s+$/u.test(text)) {
      continue;
    }
    const lexeme = lexemeOf(text);
    if (lexeme === null) {
      return `the character ${text}`;
    }
    placed.push({ index: match.index, lexeme });
  }
  return placed
    .toSorted((left, right) => left.index - right.index)
    .map(({ lexeme }) => lexeme);
};

const lexemeOf = (text: string): Lexeme | null => {
  if (/^[A-Za-z_]/u.test(text)) {
    const value = text.toLowerCase();
    return { kind: "word", value, exact: value };
  }
  if (/^[0-9.]/u.test(text) && text !== ".") {
    return { kind: "number", value: text, exact: text };
  }
  if (/^[(),;[\].]$/u.test(text)) {
    return { kind: "punctuation", value: text, exact: text };
  }
  if (/^[+\-*/<>=~!@#%^&|?:]+$/u.test(text)) {
    return { kind: "operator", value: text, exact: text };
  }
  return null;
};

/** How a lexeme changes the parenthesis and bracket depth. */
const nesting = ({ kind, value }: Lexeme) => {
  if (kind !== "punctuation") {
    return 0;
  }
  if (value === "(" || value === "[") {
    return 1;
  }
  return value === ")" || value === "]" ? -1 : 0;
};

type Name = {
  /** The object's own name, lowercased. */
  last: string;
  /** Schema-qualified and exact, `public` filled in. */
  key: string;
};

type Context = "executed" | "stored";

/** Reads one statement's lexemes into a migration's writes and mentions. */
class StatementReader {
  private at = 0;
  refusal: string | null = null;
  private readonly implicitNames: number[] = [];
  private readonly lexemes: readonly Lexeme[];
  private readonly migration: MigrationState;
  // A stored expression here would call or query beyond pure builtins when
  // it runs, so rows written into its table later run more than they name.
  private storedImpure = false;
  // The table the statement defines or changes, if any.
  private subject: Name | undefined;

  constructor(lexemes: readonly Lexeme[], migration: MigrationState) {
    this.lexemes = lexemes;
    this.migration = migration;
  }

  private peek(offset = 0) {
    return this.lexemes[this.at + offset];
  }

  private isWord(value: string, offset = 0) {
    const lexeme = this.peek(offset);
    return lexeme?.kind === "word" && lexeme.value === value;
  }

  private isPunctuation(value: string, offset = 0) {
    const lexeme = this.peek(offset);
    return lexeme?.kind === "punctuation" && lexeme.value === value;
  }

  private acceptWord(...values: string[]) {
    const lexeme = this.peek();
    if (lexeme?.kind === "word" && values.includes(lexeme.value)) {
      this.at++;
      return true;
    }
    return false;
  }

  private expectWord(...values: string[]) {
    if (!this.acceptWord(...values)) {
      this.unexpected();
    }
  }

  private expectPunctuation(value: string) {
    if (this.isPunctuation(value)) {
      this.at++;
    } else {
      this.unexpected();
    }
  }

  private acceptIfExists() {
    if (this.acceptWord("if")) {
      this.acceptWord("not");
      this.expectWord("exists");
      return true;
    }
    return false;
  }

  fail(reason: string) {
    this.refusal ??= reason;
    this.at = this.lexemes.length;
  }

  private unexpected() {
    const lexeme = this.peek();
    this.fail(
      lexeme === undefined
        ? "a statement that ends early"
        : `${lexeme.exact.toUpperCase()} where this reader expects another clause`,
    );
  }

  private done() {
    return this.at >= this.lexemes.length;
  }

  /** A possibly qualified name; every part is mentioned. */
  private name(): Name {
    const parts: Lexeme[] = [];
    for (;;) {
      const lexeme = this.peek();
      if (lexeme?.kind !== "word" && lexeme?.kind !== "identifier") {
        this.unexpected();
        return { last: "", key: "" };
      }
      parts.push(lexeme);
      this.migration.mention(lexeme.value);
      this.at++;
      if (!this.isPunctuation(".")) {
        break;
      }
      this.at++;
    }
    const spelled = parts.map((part) => part.exact);
    return {
      last: parts.at(-1)?.value ?? "",
      key: (spelled.length === 1 ? ["public", ...spelled] : spelled).join("."),
    };
  }

  private names() {
    const read = [this.name()];
    while (this.isPunctuation(",")) {
      this.at++;
      read.push(this.name());
    }
    return read;
  }

  private write(name: Name) {
    if (SHARED_SCHEMAS.has(name.last)) {
      this.fail(`a write to the shared schema ${name.last}`);
      return;
    }
    this.migration.writes.add(name.last);
  }

  /** A parenthesized name list; the bytes its names add to an implicit name. */
  private columnList() {
    this.expectPunctuation("(");
    let width = 0;
    for (const name of this.names()) {
      width += byteLength(name.last) + 1;
    }
    this.expectPunctuation(")");
    return width;
  }

  /** Records an implicit name built from `table` plus `width` bytes. */
  private implicitName(table: Name, width: number) {
    this.implicitNames.push(
      byteLength(table.last) + width + IMPLICIT_NAME_EXTRA,
    );
  }

  /** Why a call at the cursor is one this context may not make, or null. */
  private callRefusal(context: Context, previous: Lexeme | undefined) {
    const callee = this.peek();
    if (callee === undefined || context === "stored") {
      return null;
    }
    const typeModifier =
      previous?.value === "::" ||
      (previous?.kind === "word" && previous.value === "as");
    if (
      typeModifier ||
      (callee.kind === "word" && NON_CALL_WORDS.has(callee.value))
    ) {
      return null;
    }
    const qualifier = this.isPunctuation(".", -1)
      ? this.peek(-2)?.value
      : undefined;
    return BUILTIN_FUNCTIONS.has(callee.value) &&
      callee.kind === "word" &&
      (qualifier === undefined || qualifier === "pg_catalog")
      ? null
      : `a call to ${callee.exact}()`;
  }

  /** Why the lexeme at the cursor may not stand in `context`, or null. */
  private expressionRefusal(context: Context, previous: Lexeme | undefined) {
    const lexeme = this.peek();
    if (lexeme === undefined) {
      return null;
    }
    if (lexeme.kind === "punctuation" && lexeme.value === ";") {
      return "a second statement";
    }
    if (lexeme.kind === "operator") {
      return context === "stored" || STANDARD_OPERATORS.has(lexeme.value)
        ? null
        : `the operator ${lexeme.value}`;
    }
    if (lexeme.kind !== "word" && lexeme.kind !== "identifier") {
      return null;
    }
    if (
      lexeme.kind === "word" &&
      context === "executed" &&
      QUERY_WORDS.has(lexeme.value)
    ) {
      return `${lexeme.value.toUpperCase()} in an expression run while migrating`;
    }
    return this.isPunctuation("(", 1)
      ? this.callRefusal(context, previous)
      : null;
  }

  /**
   * An expression up to a comma or closing parenthesis at its own depth, or
   * a word `stop` accepts there. Returns the longest name it holds in bytes.
   */
  private expression(
    context: Context,
    stop: (lexeme: Lexeme) => boolean = () => false,
  ) {
    let depth = 0;
    let longest = 0;
    let previous: Lexeme | undefined;
    for (let lexeme = this.peek(); lexeme !== undefined; lexeme = this.peek()) {
      if (
        lexeme.kind === "punctuation" &&
        depth === 0 &&
        (lexeme.value === "," || lexeme.value === ")")
      ) {
        break;
      }
      if (depth === 0 && lexeme.kind === "word" && stop(lexeme)) {
        break;
      }
      const refusal = this.expressionRefusal(context, previous);
      if (refusal !== null) {
        this.fail(refusal);
        return longest;
      }
      if (
        context === "stored" &&
        this.expressionRefusal("executed", previous) !== null
      ) {
        this.storedImpure = true;
      }
      depth += nesting(lexeme);
      this.migration.mentionLexeme(lexeme);
      if (lexeme.kind === "word" || lexeme.kind === "identifier") {
        longest = Math.max(longest, byteLength(lexeme.value));
      }
      previous = lexeme;
      this.at++;
    }
    return longest;
  }

  /** `( expression )` in `context`. */
  private group(context: Context) {
    this.expectPunctuation("(");
    const longest = this.expression(context);
    this.expectPunctuation(")");
    return longest;
  }

  /** One `(value, ...)` row of an INSERT, each value run while migrating. */
  private valuesRow() {
    this.expectPunctuation("(");
    do {
      if (this.isPunctuation(",")) {
        this.at++;
      }
      this.expression("executed");
    } while (this.isPunctuation(",") && this.refusal === null);
    this.expectPunctuation(")");
  }

  read() {
    const verb = this.peek();
    if (verb?.kind !== "word") {
      this.unexpected();
      return;
    }
    this.at++;
    const readers: Record<string, () => void> = {
      alter: () => this.alter(),
      comment: () => this.comment(),
      create: () => this.create(),
      drop: () => this.dropPolicy(),
      grant: () => this.grant("grant"),
      insert: () => this.insert(),
      reset: () => this.setting("reset"),
      revoke: () => this.grant("revoke"),
      set: () => this.setting("set"),
    };
    const reader = Object.hasOwn(readers, verb.value)
      ? readers[verb.value]
      : undefined;
    if (reader === undefined) {
      this.fail(`a statement starting with ${verb.value.toUpperCase()}`);
      return;
    }
    reader();
    if (!this.done()) {
      this.unexpected();
    }
    if (this.storedImpure && this.subject !== undefined) {
      this.migration.created.delete(this.subject.key);
    }
    if (this.implicitNames.some((bytes) => bytes >= NAME_LIMIT)) {
      this.fail("an implicit name that may reach the identifier length limit");
    }
  }

  private setting(verb: "reset" | "set") {
    if (verb === "set") {
      this.acceptWord("local", "session");
    }
    const setting = this.peek();
    if (setting?.kind !== "word" || !NEUTRAL_SETTINGS.has(setting.value)) {
      this.fail(
        `${verb.toUpperCase()} ${(setting?.exact ?? "").toUpperCase()}`,
      );
      return;
    }
    this.at++;
    if (verb === "reset") {
      return;
    }
    if (this.peek()?.value === "=" || this.isWord("to")) {
      this.at++;
    } else {
      this.unexpected();
    }
    const value = this.peek();
    if (
      value?.kind === "literal" ||
      value?.kind === "number" ||
      value?.kind === "word"
    ) {
      this.at++;
    } else {
      this.unexpected();
    }
  }

  private create() {
    if (this.acceptWord("unique")) {
      this.expectWord("index");
      this.createIndex();
      return;
    }
    const kind = this.peek()?.value ?? "";
    const readers: Record<string, () => void> = {
      index: () => this.createIndex(),
      policy: () => this.policy("create"),
      table: () => this.createTable(),
      type: () => this.createType(),
      unlogged: () => {
        this.expectWord("table");
        this.createTable();
      },
    };
    const reader = Object.hasOwn(readers, kind) ? readers[kind] : undefined;
    if (reader === undefined) {
      this.fail(`CREATE ${kind.toUpperCase()}`);
      return;
    }
    this.at++;
    reader();
  }

  private createTable() {
    // CREATE TABLE IF NOT EXISTS may find the table already there, with its
    // triggers and references, so it creates nothing the reader relies on.
    const mayExist = this.acceptIfExists();
    const table = this.name();
    this.subject = table;
    this.write(table);
    if (!mayExist) {
      this.migration.created.add(table.key);
    }
    this.expectPunctuation("(");
    do {
      if (this.isPunctuation(",")) {
        this.at++;
      }
      this.tableItem(table, "stored");
    } while (this.isPunctuation(",") && this.refusal === null);
    this.expectPunctuation(")");
  }

  private tableItem(table: Name, context: Context) {
    const head = this.peek();
    const constraint =
      head?.kind === "word" &&
      /^(?:check|constraint|exclude|foreign|like|primary|unique)$/u.test(
        head.value,
      );
    if (constraint) {
      this.tableConstraint(table, context);
    } else {
      this.column(table, context);
    }
  }

  /** A column definition; `context` says whether its expressions run now. */
  private column(table: Name, context: Context) {
    const column = this.name();
    const width = byteLength(column.last) + 1;
    this.columnType(table, width);
    let named = false;
    while (!this.done() && this.refusal === null) {
      if (this.acceptWord("constraint")) {
        this.write(this.name());
        named = true;
        continue;
      }
      if (!this.columnConstraint({ table, width, context, named })) {
        return;
      }
      named = false;
    }
  }

  /** A column's type, up to its first constraint, comma or parenthesis. */
  private columnType(table: Name, width: number) {
    let depth = 0;
    for (let lexeme = this.peek(); lexeme !== undefined; lexeme = this.peek()) {
      if (depth === 0) {
        const ends =
          (lexeme.kind === "punctuation" &&
            (lexeme.value === "," || lexeme.value === ")")) ||
          (lexeme.kind === "word" && COLUMN_CONSTRAINT_WORDS.has(lexeme.value));
        if (ends) {
          return;
        }
      }
      if (lexeme.kind === "literal" || lexeme.kind === "operator") {
        this.unexpected();
        return;
      }
      if (lexeme.kind === "word" && SERIAL_TYPES.has(lexeme.value)) {
        this.implicitName(table, width);
      }
      depth += nesting(lexeme);
      this.migration.mentionLexeme(lexeme);
      this.at++;
    }
  }

  /** One column constraint; false when the cursor holds none. */
  private columnConstraint({
    table,
    width,
    context,
    named,
  }: {
    table: Name;
    width: number;
    context: Context;
    named: boolean;
  }) {
    const implicit = () => {
      if (!named) {
        this.implicitName(table, width);
      }
    };
    if (this.acceptWord("not")) {
      this.expectWord("null");
    } else if (this.acceptWord("null")) {
      // Nullable is the default.
    } else if (this.acceptWord("default")) {
      this.expression(context, (lexeme) =>
        COLUMN_CONSTRAINT_WORDS.has(lexeme.value),
      );
    } else if (this.acceptWord("check")) {
      this.group(context);
      implicit();
    } else if (this.acceptWord("references")) {
      this.references();
      implicit();
    } else if (this.acceptWord("primary")) {
      this.expectWord("key");
      implicit();
    } else if (this.acceptWord("unique")) {
      this.nullsDistinct();
      implicit();
    } else if (this.acceptWord("generated")) {
      this.generated(context, implicit);
    } else if (this.acceptWord("collate")) {
      this.name();
    } else {
      return false;
    }
    return true;
  }

  private generated(context: Context, implicit: () => void) {
    if (!this.acceptWord("always")) {
      this.expectWord("by");
      this.expectWord("default");
    }
    this.expectWord("as");
    if (this.acceptWord("identity")) {
      implicit();
      if (this.isPunctuation("(")) {
        this.group("executed");
      }
      return;
    }
    this.group(context);
    this.expectWord("stored");
  }

  private nullsDistinct() {
    if (this.acceptWord("nulls")) {
      this.acceptWord("not");
      this.expectWord("distinct");
    }
  }

  /** REFERENCES t [(cols)] [MATCH ...] [ON DELETE / UPDATE ...] [DEFERRABLE ...]. */
  private references() {
    this.name();
    if (this.isPunctuation("(")) {
      this.columnList();
    }
    if (this.acceptWord("match")) {
      this.expectWord("full", "simple");
    }
    while (this.acceptWord("on")) {
      this.expectWord("delete", "update");
      this.referentialAction();
    }
    this.deferrable();
  }

  private referentialAction() {
    if (this.acceptWord("no")) {
      this.expectWord("action");
    } else if (this.acceptWord("set")) {
      this.expectWord("null", "default");
      if (this.isPunctuation("(")) {
        this.columnList();
      }
    } else {
      this.expectWord("cascade", "restrict");
    }
  }

  private deferrable() {
    for (;;) {
      if (this.isWord("not") && this.isWord("deferrable", 1)) {
        this.at += 2;
      } else if (this.acceptWord("deferrable")) {
        // Deferrable checks run at commit, as the statements before.
      } else if (this.acceptWord("initially")) {
        this.expectWord("deferred", "immediate");
      } else {
        return;
      }
    }
  }

  /** A table constraint, named or not. */
  private tableConstraint(table: Name, context: Context) {
    let named = false;
    if (this.acceptWord("constraint")) {
      this.write(this.name());
      named = true;
    }
    const kind = this.peek()?.value ?? "";
    this.at++;
    let width = 0;
    if (kind === "primary" || kind === "unique") {
      if (kind === "primary") {
        this.expectWord("key");
      } else {
        this.nullsDistinct();
      }
      if (this.acceptWord("using")) {
        // ADD CONSTRAINT c UNIQUE USING INDEX i renames i to c.
        this.expectWord("index");
        this.write(this.name());
      } else {
        width = this.columnList();
        if (this.acceptWord("include")) {
          this.columnList();
        }
      }
    } else if (kind === "foreign") {
      this.expectWord("key");
      width = this.columnList();
      this.expectWord("references");
      this.references();
    } else if (kind === "check") {
      width = this.group(context) + 1;
      if (this.acceptWord("no")) {
        this.expectWord("inherit");
      }
    } else {
      this.fail(`a ${kind.toUpperCase()} table item`);
      return;
    }
    this.deferrable();
    if (this.isWord("not") && this.isWord("valid", 1)) {
      this.at += 2;
    }
    if (!named) {
      this.implicitName(table, width);
    }
  }

  private createIndex() {
    this.acceptWord("concurrently");
    this.acceptIfExists();
    const named = !this.isWord("on");
    if (named) {
      this.write(this.name());
    }
    this.expectWord("on");
    this.acceptWord("only");
    const table = this.name();
    if (this.acceptWord("using")) {
      this.name();
    }
    this.expectPunctuation("(");
    let width = 0;
    do {
      if (this.isPunctuation(",")) {
        this.at++;
      }
      // A parenthesised expression or a call is named exprN, a column by
      // its own name.
      const expression = this.isPunctuation("(") || this.isPunctuation("(", 1);
      width +=
        this.expression("executed") +
        1 +
        (expression ? EXPRESSION_NAME_WIDTH : 0);
    } while (this.isPunctuation(",") && this.refusal === null);
    this.expectPunctuation(")");
    this.indexTail();
    if (!named) {
      // An unnamed index takes a name from its table and columns.
      this.write(table);
      this.implicitName(table, width);
    }
  }

  private indexTail() {
    if (this.acceptWord("include")) {
      this.columnList();
    }
    this.nullsDistinct();
    if (this.acceptWord("with")) {
      this.group("executed");
    }
    if (this.acceptWord("where")) {
      this.expression("executed");
    }
  }

  private alter() {
    const kind = this.peek()?.value ?? "";
    const readers: Record<string, () => void> = {
      policy: () => this.policy("alter"),
      table: () => this.alterTable(),
      type: () => this.alterType(),
    };
    const reader = Object.hasOwn(readers, kind) ? readers[kind] : undefined;
    if (reader === undefined) {
      this.fail(`ALTER ${kind.toUpperCase()}`);
      return;
    }
    this.at++;
    reader();
  }

  private alterTable() {
    this.acceptIfExists();
    this.acceptWord("only");
    const table = this.name();
    this.subject = table;
    this.write(table);
    if (this.acceptWord("rename")) {
      this.rename();
      return;
    }
    do {
      if (this.isPunctuation(",")) {
        this.at++;
      }
      this.alterAction(table);
    } while (this.isPunctuation(",") && this.refusal === null);
  }

  /** RENAME [COLUMN] a TO b, RENAME CONSTRAINT a TO b or RENAME TO b. */
  private rename() {
    if (this.acceptWord("to")) {
      this.write(this.name());
      return;
    }
    const constraint = this.acceptWord("constraint");
    if (!constraint) {
      this.acceptWord("column");
    }
    const from = this.name();
    this.expectWord("to");
    const to = this.name();
    if (constraint) {
      // A constraint's index is renamed with it.
      this.write(from);
      this.write(to);
    }
  }

  private alterAction(table: Name) {
    const action = this.peek()?.value ?? "";
    this.at++;
    if (action === "add") {
      const head = this.peek();
      const constraint =
        head?.kind === "word" &&
        /^(?:check|constraint|exclude|foreign|primary|unique)$/u.test(
          head.value,
        );
      if (constraint) {
        this.tableConstraint(table, "executed");
        return;
      }
      this.acceptWord("column");
      this.acceptIfExists();
      this.column(table, "executed");
    } else if (action === "drop") {
      // Only a constraint: a column takes its indexes and constraints by
      // catalog, which no statement here names.
      this.expectWord("constraint");
      this.acceptIfExists();
      this.write(this.name());
      // A key's dependents, such as foreign keys on other tables, go by
      // catalog: any two constraint drops keep their order.
      this.migration.writes.add(CONSTRAINT_DROP);
      if (this.acceptWord("cascade")) {
        this.fail("DROP CONSTRAINT ... CASCADE");
      }
      this.acceptWord("restrict");
    } else if (action === "alter") {
      this.alterColumn();
    } else if (
      action === "enable" ||
      action === "disable" ||
      action === "force"
    ) {
      this.rowSecurity(table);
    } else if (action === "no") {
      this.expectWord("force");
      this.rowSecurity(table);
    } else {
      this.fail(`ALTER TABLE ... ${action.toUpperCase()}`);
    }
  }

  /** Row security makes later row writes into the table run its policies. */
  private rowSecurity(table: Name) {
    this.expectWord("row");
    this.expectWord("level");
    this.expectWord("security");
    this.migration.created.delete(table.key);
  }

  /** ALTER [COLUMN] c SET / DROP DEFAULT or NOT NULL. */
  private alterColumn() {
    this.acceptWord("column");
    this.name();
    const verb = this.peek()?.value ?? "";
    this.expectWord("set", "drop");
    if (this.acceptWord("default")) {
      if (verb === "set") {
        // Only later rows take it.
        this.expression("stored");
      }
      return;
    }
    if (this.acceptWord("not")) {
      this.expectWord("null");
      return;
    }
    this.fail(
      `ALTER COLUMN ... ${verb.toUpperCase()} ${(this.peek()?.exact ?? "").toUpperCase()}`,
    );
  }

  /** CREATE, ALTER or DROP POLICY p ON t ...: a policy changes its table. */
  private policy(verb: "alter" | "create" | "drop") {
    if (verb === "drop") {
      this.acceptIfExists();
    }
    this.name();
    this.expectWord("on");
    const table = this.name();
    this.write(table);
    // Its expressions run for rows written into the table later.
    this.migration.created.delete(table.key);
    if (verb === "drop") {
      if (this.acceptWord("cascade")) {
        this.fail("DROP POLICY ... CASCADE");
      }
      this.acceptWord("restrict");
      return;
    }
    if (verb === "alter" && this.acceptWord("rename")) {
      this.expectWord("to");
      this.name();
      return;
    }
    this.policyClauses(verb);
  }

  private policyClauses(verb: "alter" | "create") {
    if (verb === "create" && this.acceptWord("as")) {
      this.expectWord("permissive", "restrictive");
    }
    if (verb === "create" && this.acceptWord("for")) {
      this.expectWord("all", "select", "insert", "update", "delete");
    }
    if (this.acceptWord("to")) {
      this.names();
    }
    // Policy expressions run when rows are read or written later.
    if (this.acceptWord("using")) {
      this.group("stored");
    }
    if (this.acceptWord("with")) {
      this.expectWord("check");
      this.group("stored");
    }
  }

  private dropPolicy() {
    if (this.acceptWord("policy")) {
      this.policy("drop");
      return;
    }
    // A dropped object's dependents fail or go by catalog, not by name.
    this.fail(`DROP ${(this.peek()?.exact ?? "").toUpperCase()}`);
  }

  private grant(verb: "grant" | "revoke") {
    if (verb === "revoke" && this.acceptWord("grant", "admin")) {
      this.expectWord("option");
      this.expectWord("for");
    }
    let depth = 0;
    let on = false;
    for (const lexeme of this.lexemes.slice(this.at)) {
      depth += lexeme.value === "(" ? 1 : 0;
      depth -= lexeme.value === ")" ? 1 : 0;
      on ||= depth === 0 && lexeme.kind === "word" && lexeme.value === "on";
    }
    if (on) {
      this.privileges(verb);
      return;
    }
    // A role membership changes what the migrating role may do with any
    // object, named or not.
    this.fail("a role membership");
  }

  private privileges(verb: "grant" | "revoke") {
    do {
      if (this.isPunctuation(",")) {
        this.at++;
      }
      const privilege = this.peek()?.value ?? "";
      if (!PRIVILEGES.has(privilege)) {
        this.fail(`the privilege ${privilege.toUpperCase()}`);
        return;
      }
      this.at++;
      if (privilege === "all") {
        this.acceptWord("privileges");
      }
      if (this.isPunctuation("(")) {
        this.columnList();
      }
    } while (this.isPunctuation(","));
    this.expectWord("on");
    this.grantTargets();
    this.expectWord(verb === "grant" ? "to" : "from");
    this.names();
    this.grantTail(verb);
  }

  private grantTargets() {
    if (this.isWord("all")) {
      this.fail("a grant over all objects of a kind");
      return;
    }
    const routine = this.acceptWord("function", "procedure", "routine");
    if (!routine) {
      this.acceptWord("table", "sequence", "schema", "type");
    }
    do {
      if (this.isPunctuation(",")) {
        this.at++;
      }
      this.write(this.name());
      if (routine && this.isPunctuation("(")) {
        this.group("stored");
      }
    } while (this.isPunctuation(",") && this.refusal === null);
  }

  private grantTail(verb: "grant" | "revoke") {
    if (verb === "grant" && this.acceptWord("with")) {
      this.expectWord("grant", "admin");
      this.expectWord("option");
    }
    if (this.acceptWord("granted")) {
      this.expectWord("by");
      this.name();
    }
    if (verb === "revoke") {
      if (this.acceptWord("cascade")) {
        this.fail("REVOKE ... CASCADE");
      }
      this.acceptWord("restrict");
    }
  }

  /** COMMENT ON <kind> object IS 'text': the comment changes its object. */
  private comment() {
    this.expectWord("on");
    const kind = this.peek()?.value ?? "";
    this.at++;
    if (kind === "constraint" || kind === "policy") {
      this.write(this.name());
      this.expectWord("on");
      this.write(this.name());
    } else if (kind === "column") {
      const parts = this.qualifiedParts();
      // t.c or s.t.c: the table is the part before the column.
      const table = parts.at(-2);
      if (table === undefined) {
        this.unexpected();
        return;
      }
      this.write({ last: table, key: table });
    } else if (/^(?:index|sequence|table|type|view)$/u.test(kind)) {
      this.write(this.name());
    } else {
      this.fail(`COMMENT ON ${kind.toUpperCase()}`);
      return;
    }
    this.expectWord("is");
    const text = this.peek();
    if (text?.kind === "literal" || this.isWord("null")) {
      this.at++;
    } else {
      this.unexpected();
    }
  }

  private qualifiedParts() {
    const parts: string[] = [];
    for (;;) {
      const lexeme = this.peek();
      if (lexeme?.kind !== "word" && lexeme?.kind !== "identifier") {
        return parts;
      }
      parts.push(lexeme.value);
      this.migration.mention(lexeme.value);
      this.at++;
      if (!this.isPunctuation(".")) {
        return parts;
      }
      this.at++;
    }
  }

  /** CREATE TYPE t AS ENUM ('a', ...): the labels are written with it. */
  private createType() {
    this.write(this.name());
    this.expectWord("as");
    this.expectWord("enum");
    this.expectPunctuation("(");
    do {
      if (this.isPunctuation(",")) {
        this.at++;
      }
      this.label(true);
    } while (this.isPunctuation(",") && this.refusal === null);
    this.expectPunctuation(")");
  }

  /** ALTER TYPE t ADD VALUE [IF NOT EXISTS] 'x' [BEFORE | AFTER 'y']. */
  private alterType() {
    this.write(this.name());
    this.expectWord("add");
    this.expectWord("value");
    this.acceptIfExists();
    this.label(true);
    if (this.acceptWord("before", "after")) {
      this.label(false);
    }
  }

  private label(written: boolean) {
    const lexeme = this.peek();
    if (lexeme?.kind !== "literal") {
      this.unexpected();
      return;
    }
    this.at++;
    for (const name of literalNames(lexeme.value)) {
      this.migration.mention(name);
      if (written) {
        this.migration.writes.add(name);
      }
    }
  }

  /**
   * INSERT INTO t [(cols)] VALUES (...) [ON CONFLICT DO NOTHING] into a
   * table this migration created: an existing table's triggers and
   * referential actions write tables no statement names, and a query may
   * read through views, row security or functions.
   */
  private insert() {
    this.expectWord("into");
    const table = this.name();
    if (!this.migration.created.has(table.key)) {
      this.fail(
        `a row write to ${table.key}, which may fire triggers or referential actions`,
      );
      return;
    }
    this.write(table);
    if (this.isPunctuation("(")) {
      this.columnList();
    }
    if (this.acceptWord("values")) {
      do {
        if (this.isPunctuation(",")) {
          this.at++;
        }
        this.valuesRow();
      } while (this.isPunctuation(",") && this.refusal === null);
    } else {
      this.unexpected();
      return;
    }
    if (this.acceptWord("on")) {
      this.expectWord("conflict");
      this.expectWord("do");
      this.expectWord("nothing");
    }
  }
}

type MigrationState = {
  writes: Set<string>;
  mentions: Set<string>;
  /** Tables this migration created, schema-qualified and exact. */
  created: Set<string>;
  mention: (name: string) => void;
  mentionLexeme: (lexeme: Lexeme) => void;
};

const migrationState = (): MigrationState => {
  const mentions = new Set<string>();
  const mention = (name: string) => {
    for (const form of withPrefixes(name)) {
      mentions.add(form);
    }
  };
  return {
    writes: new Set(),
    mentions,
    created: new Set(),
    mention,
    mentionLexeme: (lexeme) => {
      if (lexeme.kind === "word" || lexeme.kind === "identifier") {
        mention(lexeme.value);
      } else if (lexeme.kind === "literal") {
        for (const name of literalNames(lexeme.value)) {
          mention(name);
        }
      }
    },
  };
};

/** What one migration's SQL touches, or why it cannot be judged. */
export const migrationReach = (sql: string): MigrationReach => {
  const state = migrationState();
  // The migrator splits on the breakpoint marker wherever it stands, even in
  // a comment or a string, so each part is parsed on its own.
  let partLine = 0;
  for (const part of sql.split(BREAKPOINT)) {
    const offset = partLine;
    partLine += sourceLineNumber(part, part.length) - 1;
    for (const statement of parseMigrationStatements(part)) {
      const line = statement.line + offset;
      if (statement.enclosingLine !== undefined) {
        return {
          known: false,
          reason: `the routine or DO body at line ${statement.enclosingLine + offset}`,
        };
      }
      const lexemes = lex(statement);
      if (typeof lexemes === "string") {
        return { known: false, reason: `${lexemes} at line ${line}` };
      }
      if (lexemes.length === 0) {
        continue;
      }
      const reader = new StatementReader(lexemes, state);
      reader.read();
      const tooLong = lexemes.find(
        ({ kind, value }) =>
          (kind === "word" || kind === "identifier") &&
          byteLength(value) >= NAME_LIMIT,
      );
      if (tooLong !== undefined) {
        reader.fail(`the name ${tooLong.exact} at the identifier length limit`);
      }
      if (reader.refusal !== null) {
        return { known: false, reason: `${reader.refusal} at line ${line}` };
      }
    }
  }
  for (const name of state.writes) {
    state.mention(name);
  }
  return {
    known: true,
    writes: state.writes,
    mentions: state.mentions,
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
          // The branch's newest migration when the stamp is at or before
          // it, else the cutoff that alone holds it back.
          newestBaseDirectory:
            newestAtStart !== undefined &&
            stamp <= (stampOf(newestAtStart) ?? "")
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
