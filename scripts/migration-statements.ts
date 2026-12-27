// Splits migration SQL into statements and reads their tokens: comments and
// string, identifier and dollar-quoted contents are masked so keyword scans
// cannot be fooled by them, and executable routine bodies surface as their
// own statements. Pure string work: it reads no files and no process state,
// so the migration checker, the lock census and API tests share one parser.

export type Statement = {
  line: number;
  identifiers: { index: number; name: string }[];
  literals: { index: number; end: number; value: string }[];
  executableIndexHint?: boolean;
  // This statement runs EXECUTE in a DO block whose literals hold an
  // operation the pre-deploy phase refuses.
  executableRefusedOperation?: boolean;
  // Comment, string, and identifier content masked to spaces so keyword scans
  // cannot be fooled by literals.
  text: string;
  // Unmasked text from the first token of the statement. Object-name readers
  // pair this view with masked keyword offsets to exclude comments/literals.
  raw: string;
  // Surfaced from a stored-routine (CREATE FUNCTION/PROCEDURE) body: the body is
  // stored, not executed during the migration, so rules that judge migration
  // time effects must not fire on it. DO blocks execute immediately and are not
  // deferred.
  deferred?: boolean;
  // Start line of the outermost statement whose dollar-quoted body surfaced
  // this one. An acknowledgement above that statement also covers this one.
  enclosingLine?: number;
  // A dollar-quoted DO/routine body contains a loop plus a relation read or
  // write. The body is inspected after comments and literals are masked.
  rowLoop?: boolean;
};

type SingleQuoteScanInput = {
  char: string;
  nextChar: string;
  current: string;
  line: number;
  singleQuoteAllowsBackslashEscapes: boolean;
};

type SingleQuoteScanResult = {
  current: string;
  line: number;
  skipNextCharacter: boolean;
  state: "normal" | "single-quote";
  singleQuoteAllowsBackslashEscapes: boolean;
};

const DO_BLOCK_DOLLAR_QUOTE_PREFIX_PATTERN = /\bDO(?:\s+LANGUAGE\s+\S+)?\s*$/iu;

const ROUTINE_DOLLAR_QUOTE_PREFIX_PATTERN =
  /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b[\s\S]*\b(?:AS|IS)\s*$/iu;

// Migrations at or before this timestamp were already immutable when the
// uniqueness contract rule shipped. New history must sort after this cutoff;
// do not extend it when adding migrations.
export const UNIQUE_CONTRACT_MIGRATION_CUTOFF = "20261027160600";

export const IDENTIFIER_CHARACTER_PATTERN = /[A-Za-z0-9_]/u;

export const IDENTIFIER_WORD_PATTERN = /^[A-Za-z0-9_]+/u;

export const UPDATE_KEYWORD = "UPDATE";

export const RETURNING_KEYWORD = "RETURNING";

// Keywords whose immediately following UPDATE is a clause, not an executable
// statement: row locks (`FOR UPDATE`), trigger timing (`BEFORE`/`AFTER`/
// `INSTEAD OF UPDATE`), FK actions (`ON UPDATE`), and upsert actions (`DO
// UPDATE`). None rewrite table data, so the UPDATE token after them is skipped.
export const UPDATE_CLAUSE_PREFIXES = new Set([
  "FOR",
  "BEFORE",
  "AFTER",
  "OF",
  "ON",
  "DO",
]);

type DepthWord = { word: string; index: number; depth: number };

// Every identifier-like word in a masked statement with its parenthesis depth.
export const wordsWithDepth = (statement: string): DepthWord[] => {
  const words: DepthWord[] = [];
  let depth = 0;

  for (let index = 0; index < statement.length; index++) {
    const char = statement[index] ?? "";

    if (char === "(") {
      depth++;
      continue;
    }

    if (char === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }

    const isWordStart =
      IDENTIFIER_CHARACTER_PATTERN.test(char) &&
      !IDENTIFIER_CHARACTER_PATTERN.test(statement[index - 1] ?? "");
    if (!isWordStart) {
      continue;
    }

    const word = (
      IDENTIFIER_WORD_PATTERN.exec(statement.slice(index))?.[0] ?? ""
    ).toUpperCase();
    words.push({ word, index, depth });
  }

  return words;
};

// True when an INSERT copies rows out of another relation: a SELECT with a
// FROM at the INSERT's own parenthesis depth. A seed row written as
// `INSERT ... SELECT 'x' WHERE NOT EXISTS (SELECT 1 FROM ...)` keeps its FROM
// one level deeper and is not a backfill.
export const isInsertFromQuery = (statement: string): boolean => {
  const words = wordsWithDepth(statement);

  for (let index = 0; index < words.length; index++) {
    const insert = words[index];
    if (
      insert?.word !== "INSERT" ||
      words[index + 1]?.word !== "INTO" ||
      words[index + 1]?.depth !== insert.depth
    ) {
      continue;
    }

    let sawSelect = false;

    for (let next = index + 2; next < words.length; next++) {
      const candidate = words[next];
      if (!candidate || candidate.depth < insert.depth) {
        break;
      }
      if (candidate.depth !== insert.depth) {
        continue;
      }
      if (candidate.word === "ON" || candidate.word === RETURNING_KEYWORD) {
        break;
      }
      if (candidate.word === "SELECT") {
        sawSelect = true;
        continue;
      }
      if (candidate.word === "FROM" && sawSelect) {
        return true;
      }
    }
  }

  return false;
};

const CREATE_TABLE_PATTERN =
  /\bCREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE\b/iu;

const TABLE_AS_QUERY_PATTERN =
  /\bAS\s*(?:\(\s*)?(?:SELECT|WITH|TABLE|VALUES|EXECUTE)\b/iu;

// `CREATE TABLE name AS <query>`: the AS query comes before any column list
// parenthesis. A plain `CREATE TABLE name (...)` has its first `(` first.
export const isCreateTableAsQuery = (statement: string): boolean => {
  const create = CREATE_TABLE_PATTERN.exec(statement);
  if (!create) {
    return false;
  }

  const rest = statement.slice(create.index + create[0].length);
  const asQuery = TABLE_AS_QUERY_PATTERN.exec(rest);
  if (!asQuery) {
    return false;
  }

  const firstParenthesis = rest.indexOf("(");
  return firstParenthesis === -1 || asQuery.index < firstParenthesis;
};

const DML_VERBS = ["INSERT", "UPDATE", "DELETE", "MERGE"] as const;

type DmlVerb = (typeof DML_VERBS)[number];

// The keyword between a DML verb and its target relation; UPDATE takes none.
const DML_TARGET_KEYWORDS = {
  INSERT: "into",
  UPDATE: undefined,
  DELETE: "from",
  MERGE: "into",
} as const satisfies Record<DmlVerb, string | undefined>;

const DML_VERB_BY_TOKEN = new Map<string, DmlVerb>(
  DML_VERBS.map((verb) => [verb.toLowerCase(), verb]),
);

type DmlTarget = { verb: DmlVerb; schema: string; table: string };

// The relations a statement writes rows of when the migration runs, read from
// the token stream: comments and string literals are masked there and quoted
// identifiers are tokens of their own, so no keyword or name inside a comment
// or literal counts, and a comment between tokens (`INSERT /* x */ INTO`) is
// plain whitespace. Targets keep their schema: registered tables live in
// public, while a row update is one in any schema. A stored-routine body
// executes nothing at migration
// time, and an UPDATE after a clause keyword (`FOR UPDATE`, `DO UPDATE`) is
// not a statement of its own.
export const executedDmlTargets = (statement: Statement): DmlTarget[] => {
  if (statement.deferred) {
    return [];
  }

  const tokens = indexTokens(statement);
  const targets: DmlTarget[] = [];

  for (const [position, token] of tokens.entries()) {
    const verb =
      token.kind === "word" ? DML_VERB_BY_TOKEN.get(token.value) : undefined;
    if (verb === undefined) {
      continue;
    }

    const previous = tokens[position - 1];
    if (
      verb === UPDATE_KEYWORD &&
      previous?.kind === "word" &&
      UPDATE_CLAUSE_PREFIXES.has(previous.value.toUpperCase())
    ) {
      continue;
    }

    // A privilege or a trigger event names UPDATE before ON, OF, OR, a column
    // list or the next privilege (`GRANT SELECT, UPDATE ON t`, `UPDATE OR
    // INSERT ON t`, `UPDATE (c)`); a statement names its relation next.
    const following = tokens[position + 1];
    if (
      verb === UPDATE_KEYWORD &&
      (following?.kind === "punctuation" ||
        isIndexKeyword(following, "on") ||
        isIndexKeyword(following, "of") ||
        isIndexKeyword(following, "or"))
    ) {
      continue;
    }

    let next = position + 1;
    const keyword = DML_TARGET_KEYWORDS[verb];
    if (keyword !== undefined) {
      if (!isIndexKeyword(tokens[next], keyword)) {
        continue;
      }
      next++;
    }
    if (isIndexKeyword(tokens[next], "only")) {
      next++;
    }

    const relation = readIndexRelation(tokens, next)?.relation;
    if (relation === undefined) {
      continue;
    }

    targets.push({
      verb,
      schema: relation.schema.toLowerCase(),
      table: relation.name.toLowerCase(),
    });
  }

  return targets;
};

export const isPreDeployUpdate = (statement: Statement): boolean =>
  executedDmlTargets(statement).some(({ verb }) => verb === "UPDATE");

// Every form that copies or materialises existing rows; WITH NO DATA creates
// the relation empty.
export const isPreDeployValidateConstraint = (text: string): boolean =>
  /\bALTER\s+TABLE\b[\s\S]*\bVALIDATE\s+CONSTRAINT\b/iu.test(text);

export const isPreDeployRowCopy = (text: string): boolean =>
  isInsertFromQuery(text) ||
  /\bMERGE\s+INTO\b/iu.test(text) ||
  /\bREFRESH\s+MATERIALIZED\s+VIEW\b/iu.test(text) ||
  ((isCreateTableAsQuery(text) ||
    /\bCREATE\s+MATERIALIZED\s+VIEW\b/iu.test(text)) &&
    !/\bWITH\s+NO\s+DATA\b/iu.test(text));

// SQL `SELECT ... INTO t` creates and fills table t. Inside a PL/pgSQL body
// the same words assign a variable, so callers apply it to top-level
// statements and EXECUTE command strings only.
export const isSelectIntoTable = (text: string): boolean =>
  /^\s*(?:WITH\b[\s\S]*?)?\bSELECT\b[\s\S]*?\bINTO\b/iu.test(text);

// A command string a DO block runs through EXECUTE, judged by the same
// detectors as a plain statement. format() placeholders (`%I`, `%1$s`) stand
// in for names, so they are read as one.
const isRefusedPreDeployCommand = (command: string): boolean =>
  parseStatements(command.replace(/%(?:\d+\$)?-?\d*[ILs]/gu, "x")).some(
    (statement) =>
      isPreDeployUpdate(statement) ||
      isPreDeployRowCopy(statement.text) ||
      isSelectIntoTable(statement.text) ||
      isPreDeployValidateConstraint(statement.text),
  );

export const isWhitespaceOnly = (value: string): boolean =>
  value.trim().length === 0;

const appendMasked = (value: string): string => (value === "\n" ? "\n" : " ");

const maskText = (value: string): string => value.replace(/[^\n]/gu, " ");

const countNewlines = (value: string): number =>
  value.match(/\n/gu)?.length ?? 0;

const isIdentifierCharacter = (value: string): boolean =>
  /[A-Za-z0-9_$]/u.test(value);

const hasEscapeStringPrefix = (source: string, quoteIndex: number): boolean => {
  const prefix = source[quoteIndex - 1] ?? "";
  const beforePrefix = source[quoteIndex - 2] ?? "";

  return (
    (prefix === "E" || prefix === "e") && !isIdentifierCharacter(beforePrefix)
  );
};

const readDollarQuoteTag = (source: string, index: number): string | null => {
  const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u.exec(source.slice(index));

  return match?.[0] ?? null;
};

const shouldScanDollarQuoteBody = (statementPrefix: string): boolean =>
  DO_BLOCK_DOLLAR_QUOTE_PREFIX_PATTERN.test(statementPrefix) ||
  ROUTINE_DOLLAR_QUOTE_PREFIX_PATTERN.test(statementPrefix);

const consumeSingleQuotedCharacter = ({
  char,
  nextChar,
  current,
  line,
  singleQuoteAllowsBackslashEscapes,
}: SingleQuoteScanInput): SingleQuoteScanResult => {
  let nextCurrent = current;
  let nextLine = line;
  let skipNextCharacter = false;
  let nextState: "normal" | "single-quote" = "single-quote";
  let nextAllowsBackslashEscapes = singleQuoteAllowsBackslashEscapes;

  if (char === "\n") {
    nextLine++;
  }

  nextCurrent += appendMasked(char);

  if (singleQuoteAllowsBackslashEscapes && char === "\\" && nextChar) {
    if (nextChar === "\n") {
      nextLine++;
    }

    nextCurrent += appendMasked(nextChar);
    skipNextCharacter = true;

    return {
      current: nextCurrent,
      line: nextLine,
      skipNextCharacter,
      state: nextState,
      singleQuoteAllowsBackslashEscapes: nextAllowsBackslashEscapes,
    };
  }

  if (char === "'" && nextChar === "'") {
    nextCurrent += " ";
    skipNextCharacter = true;

    return {
      current: nextCurrent,
      line: nextLine,
      skipNextCharacter,
      state: nextState,
      singleQuoteAllowsBackslashEscapes: nextAllowsBackslashEscapes,
    };
  }

  if (char === "'") {
    nextAllowsBackslashEscapes = false;
    nextState = "normal";
  }

  return {
    current: nextCurrent,
    line: nextLine,
    skipNextCharacter,
    state: nextState,
    singleQuoteAllowsBackslashEscapes: nextAllowsBackslashEscapes,
  };
};

// PostgreSQL E strings support escaped characters and numeric byte/codepoint forms.
const decodeEscapeString = (value: string): string =>
  value.replace(
    /\\(U[0-9a-fA-F]{8}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{1,2}|[0-7]{1,3}|[\s\S])/gu,
    (_match, escape: string) => {
      if (/^[Uux]/u.test(escape)) {
        return String.fromCodePoint(Number.parseInt(escape.slice(1), 16));
      }
      if (/^[0-7]/u.test(escape)) {
        return String.fromCodePoint(Number.parseInt(escape, 8));
      }
      switch (escape) {
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        case "b":
          return "\b";
        case "f":
          return "\f";
        default:
          return escape;
      }
    },
  );

const decodeSingleQuotedLiteral = (value: string, escaped: boolean): string => {
  const unquoted = value.replace(/''/gu, "'");
  return escaped ? decodeEscapeString(unquoted) : unquoted;
};

type QuotedBodyOptions = {
  prefix: string;
  body: string;
  startLine: number;
  enclosingLine: number;
};

export const INDEX_BUILD_HINT_PATTERN =
  /\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX|REINDEX|ALTER\s+TABLE[\s\S]*?\bADD\b[\s\S]*?\b(?:PRIMARY\s+KEY|UNIQUE|EXCLUDE))\b/iu;

// This deliberately recognizes only loops whose masked body also contains a
// relation read or write. Numeric/control loops remain valid DDL helpers, while
// cursor loops and batch-looking DML cannot hide a data backfill in a DO block
// or stored function.
const ROW_LOOP_PATTERN = /\bLOOP\b/iu;

const TRIGGER_ROUTINE_PREFIX_PATTERN = /\bRETURNS\s+trigger\b/iu;

const RELATION_ACCESS_PATTERN =
  /\b(?:FROM|JOIN|UPDATE|INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO)\b/iu;

// These unpack a value the routine already holds; they read no relation.
const VALUE_SOURCE_PATTERN =
  /\bFROM\s+(?:pg_catalog\.)?(?:unnest|generate_series|jsonb?_array_elements(?:_text)?)\s*(?=\()/giu;

/** The index just past the parenthesis that closes the one at `open`, if any. */
const closingParenthesisEnd = (
  sql: string,
  open: number,
): number | undefined => {
  let depth = 0;
  for (let index = open; index < sql.length; index += 1) {
    if (sql[index] === "(") {
      depth += 1;
    } else if (sql[index] === ")") {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return undefined;
};

// Only a call that ends its FROM list, bare or under a plain alias, is known to
// bring in no relation; anything else after it stays refused.
// LOOP is also a valid alias, so it ends a list only where no list goes on.
const ENDS_FROM_LIST_PATTERN =
  /^\s*(?:(?:AS\s+)?(?!(?:AS|LOOP)\b)\w+\s+)?(?:\)|;|$|(?:WHERE|GROUP\s+BY|ORDER\s+BY|LIMIT)\b|LOOP\b(?!\s*[,(]))/iu;

const accessesRelation = (sql: string): boolean => {
  const withoutValueSources = sql.replace(
    VALUE_SOURCE_PATTERN,
    (source, offset: number) => {
      const end = closingParenthesisEnd(sql, offset + source.length);
      return end !== undefined && ENDS_FROM_LIST_PATTERN.test(sql.slice(end))
        ? " "
        : source;
    },
  );
  return (
    RELATION_ACCESS_PATTERN.test(withoutValueSources) ||
    // `TABLE documents` is a query without FROM.
    (withoutValueSources !== sql && /\bTABLE\b/iu.test(sql))
  );
};

const surfaceQuotedBody = ({
  prefix,
  body,
  startLine,
  enclosingLine,
}: QuotedBodyOptions): Statement[] => {
  if (!shouldScanDollarQuoteBody(prefix)) {
    return [];
  }
  // DO executes now; routine definitions are deferred, including nested bodies.
  const deferred = !DO_BLOCK_DOLLAR_QUOTE_PREFIX_PATTERN.test(prefix);
  const bodyStatements = parseStatements(body);
  const maskedBody = bodyStatements.map(({ text }) => text).join("\n");
  // A trigger routine cannot be called; it runs only when its trigger fires on
  // a write, and pre-deploy writes are refused on their own. Its loops are
  // per-write work, not a migration step over existing rows.
  const rowLoop =
    !(deferred && TRIGGER_ROUTINE_PREFIX_PATTERN.test(prefix)) &&
    ROW_LOOP_PATTERN.test(maskedBody) &&
    accessesRelation(maskedBody);
  const literalFragments = bodyStatements.flatMap(({ literals }) =>
    literals.map(({ value }) => value),
  );
  const executableIndexHint = INDEX_BUILD_HINT_PATTERN.test(
    literalFragments.join(" "),
  );
  // An executed body that runs EXECUTE: every literal in it may become the
  // command, alone, assembled with `||`, or through a variable assigned
  // earlier in the body, so each one and all of them in order are judged.
  const executableRefusedOperation =
    !deferred &&
    /\bEXECUTE\b/iu.test(maskedBody) &&
    [...literalFragments, literalFragments.join(" x ")].some(
      isRefusedPreDeployCommand,
    );
  return bodyStatements.map((statement, index) => {
    statement.line += startLine - 1;
    statement.enclosingLine = enclosingLine;
    if (executableIndexHint) {
      statement.executableIndexHint = true;
    }
    if (deferred) {
      statement.deferred = true;
    }
    if (rowLoop && index === 0) {
      statement.rowLoop = true;
    }
    if (executableRefusedOperation && /\bEXECUTE\b/iu.test(statement.text)) {
      statement.executableRefusedOperation = true;
    }
    return statement;
  });
};

/**
 * One step inside a block comment, which nests: an opener or a closer is
 * two characters, anything else one; each masks to spaces, newlines kept.
 */
const blockCommentStep = (
  char: string,
  nextChar: string,
  depth: number,
): { depth: number; text: string; width: 1 | 2 } => {
  if (char === "/" && nextChar === "*") {
    return { depth: depth + 1, text: "  ", width: 2 };
  }
  if (char === "*" && nextChar === "/") {
    return { depth: depth - 1, text: "  ", width: 2 };
  }
  return { depth, text: appendMasked(char), width: 1 };
};

const parseStatements = (source: string): Statement[] => {
  const statements: Statement[] = [];
  const appendQuotedBody = (options: QuotedBodyOptions) => {
    for (const statement of surfaceQuotedBody(options)) {
      statements.push(statement);
    }
  };
  let current = "";
  let identifiers: Statement["identifiers"] = [];
  let literals: Statement["literals"] = [];
  let literalStart = 0;
  let literalSourceStart = 0;
  let literalEscaped = false;
  let literalLine = 1;
  let identifierStart = 0;
  let identifierSourceStart = 0;
  let currentLine = 1;
  let currentStart = 0;
  let line = 1;
  let blockCommentDepth = 0;
  let singleQuoteAllowsBackslashEscapes = false;
  let state:
    | "normal"
    | "line-comment"
    | "block-comment"
    | "single-quote"
    | "double-quote" = "normal";

  const pushCurrent = (endIndex: number) => {
    if (isWhitespaceOnly(current)) {
      current = "";
      currentLine = line;
      return;
    }

    statements.push({
      line: currentLine,
      text: current,
      raw: source.slice(currentStart, endIndex),
      identifiers,
      literals,
    });
    current = "";
    identifiers = [];
    literals = [];
    currentLine = line;
  };

  for (let index = 0; index < source.length; index++) {
    const char = source[index] ?? "";
    const nextChar = source[index + 1] ?? "";

    if (state === "line-comment") {
      if (char === "\n") {
        line++;
        current += "\n";
        state = "normal";
        continue;
      }

      current += " ";
      continue;
    }

    if (state === "block-comment") {
      const step = blockCommentStep(char, nextChar, blockCommentDepth);
      blockCommentDepth = step.depth;
      current += step.text;
      index += step.width - 1;
      if (char === "\n") {
        line++;
      }
      if (blockCommentDepth === 0) {
        state = "normal";
      }
      continue;
    }

    if (state === "single-quote") {
      const result = consumeSingleQuotedCharacter({
        char,
        nextChar,
        current,
        line,
        singleQuoteAllowsBackslashEscapes,
      });

      current = result.current;
      if (result.skipNextCharacter) {
        index++;
      }

      line = result.line;
      state = result.state;
      if (state === "normal") {
        const value = decodeSingleQuotedLiteral(
          source.slice(literalSourceStart, index),
          literalEscaped,
        );
        literals.push({ index: literalStart, end: current.length, value });
        appendQuotedBody({
          prefix: current.slice(0, literalStart).replace(/E$/iu, ""),
          body: value,
          startLine: literalLine,
          enclosingLine: currentLine,
        });
      }
      singleQuoteAllowsBackslashEscapes =
        result.singleQuoteAllowsBackslashEscapes;
      continue;
    }

    if (state === "double-quote") {
      if (char === "\n") {
        line++;
      }

      current += appendMasked(char);

      if (char === '"' && nextChar === '"') {
        current += " ";
        index++;
        continue;
      }

      if (char === '"') {
        identifiers.push({
          index: identifierStart,
          name: source.slice(identifierSourceStart, index).replace(/""/gu, '"'),
        });
        state = "normal";
      }

      continue;
    }

    if (char === "-" && nextChar === "-") {
      current += "  ";
      index++;
      state = "line-comment";
      continue;
    }

    if (char === "/" && nextChar === "*") {
      current += "  ";
      blockCommentDepth = 1;
      index++;
      state = "block-comment";
      continue;
    }

    if (isWhitespaceOnly(current) && !/\s/u.test(char)) {
      currentLine = line;
      currentStart = index;
    }

    if (char === "'") {
      literalStart = current.length;
      literalSourceStart = index + 1;
      literalLine = line;
      literalEscaped = hasEscapeStringPrefix(source, index);
      current += " ";
      singleQuoteAllowsBackslashEscapes = literalEscaped;
      state = "single-quote";
      continue;
    }

    if (char === '"') {
      identifierStart = current.length;
      identifierSourceStart = index + 1;
      current += " ";
      state = "double-quote";
      continue;
    }

    const dollarTag = readDollarQuoteTag(source, index);
    if (dollarTag) {
      const bodyStartIndex = index + dollarTag.length;
      const closingIndex = source.indexOf(dollarTag, bodyStartIndex);

      if (closingIndex === -1) {
        current += maskText(source.slice(index));
        break;
      }

      const dollarQuote = source.slice(index, closingIndex + dollarTag.length);

      appendQuotedBody({
        prefix: current,
        body: source.slice(bodyStartIndex, closingIndex),
        startLine: line + countNewlines(dollarTag),
        enclosingLine: currentLine,
      });

      literals.push({
        index: current.length,
        end: current.length + dollarQuote.length,
        value: source.slice(bodyStartIndex, closingIndex),
      });
      current += maskText(dollarQuote);
      line += countNewlines(dollarQuote);
      index += dollarQuote.length - 1;
      continue;
    }

    if (char === ";") {
      pushCurrent(index);
      continue;
    }

    if (char === "\n") {
      line++;
    }

    current += char;
  }

  pushCurrent(source.length);

  return statements;
};

// Keep quoted identifiers alongside the masked keyword view. Token offsets come
// from the same scanner, so comments and string contents cannot supply names.
export type IndexToken = {
  kind: "word" | "identifier" | "punctuation";
  value: string;
  index: number;
};

const indexTokens = (statement: Statement): IndexToken[] => {
  const tokens: IndexToken[] = statement.identifiers.map(({ index, name }) => ({
    kind: "identifier",
    value: name,
    index,
  }));
  for (const match of statement.text.matchAll(
    /[A-Za-z_][A-Za-z0-9_$]*|[(),.]/gu,
  )) {
    tokens.push({
      kind: /^[(),.]$/u.test(match[0]) ? "punctuation" : "word",
      value: match[0].toLowerCase(),
      index: match.index,
    });
  }
  return tokens.toSorted((left, right) => left.index - right.index);
};

export const isIndexKeyword = (
  token: IndexToken | undefined,
  value: string,
): boolean => token?.kind === "word" && token.value === value;

const readIndexRelation = (tokens: IndexToken[], start: number) => {
  const first = tokens[start];
  if (!first || first.kind === "punctuation") {
    return undefined;
  }
  const second = tokens[start + 2];
  const qualified = tokens[start + 1]?.value === ".";
  if (qualified && (!second || second.kind === "punctuation")) {
    return undefined;
  }
  const schema = qualified ? first.value : "public";
  const name = qualified ? second?.value : first.value;
  if (name === undefined) {
    return undefined;
  }
  return {
    relation: { schema, name, key: JSON.stringify([schema, name]), qualified },
    next: start + (qualified ? 3 : 1),
  };
};

// Commas inside expressions or index options do not delimit ALTER actions.
const splitAlterActions = (tokens: IndexToken[]): IndexToken[][] => {
  const actions: IndexToken[][] = [];
  let action: IndexToken[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.value === "(") {
      depth++;
    }
    if (token.value === ")") {
      depth--;
    }
    if (token.value === "," && depth === 0) {
      actions.push(action);
      action = [];
      continue;
    }
    action.push(token);
  }
  actions.push(action);
  return actions;
};

export {
  parseStatements as parseMigrationStatements,
  indexTokens as migrationStatementTokens,
  readIndexRelation as readMigrationRelation,
  splitAlterActions as splitMigrationAlterActions,
};
