import { panic } from "better-result";

import type {
  CorpusIndexHit,
  CorpusIndexQueryDsl,
} from "@/api/lib/legal-search/corpus-index-client";

/**
 * Whether a stored document matches an engine query, for a fake engine that
 * answers a scan by evaluating its filter rather than by recognizing its
 * text: a query built wrong then answers wrong, as the engine would.
 *
 * Covers what the case-law scans send: `bool` (`filter`, `must`, `must_not`,
 * `should` with `minimum_should_match`) and `query_string` over
 * `field:"value"`, `field:value` and bare values (the passage `text`), with
 * AND, OR, NOT, parentheses, and juxtaposition read as AND (the scans'
 * `default_operator`). Anything else panics, so a query the fake cannot read
 * fails the test instead of matching by accident.
 */
export const matchesCorpusQuery = (
  query: string | CorpusIndexQueryDsl,
  document: CorpusIndexHit,
): boolean =>
  typeof query === "string"
    ? matchesQueryString(query, document)
    : matchesDsl(query.query, document);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clausesOf = (value: unknown): readonly unknown[] => {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
};

const BOOL_KEYS = new Set([
  "filter",
  "must",
  "must_not",
  "should",
  "minimum_should_match",
]);

const matchesBool = (
  bool: Readonly<Record<string, unknown>>,
  document: CorpusIndexHit,
): boolean => {
  for (const key of Object.keys(bool)) {
    if (!BOOL_KEYS.has(key)) {
      return panic(`The fake engine reads no bool member ${key}`);
    }
  }
  const required = [...clausesOf(bool["filter"]), ...clausesOf(bool["must"])];
  const should = clausesOf(bool["should"]);
  const minimum = bool["minimum_should_match"] ?? (required.length > 0 ? 0 : 1);
  if (typeof minimum !== "number") {
    return panic("The fake engine reads a numeric minimum_should_match only");
  }
  return (
    required.every((clause) => matchesDsl(clause, document)) &&
    clausesOf(bool["must_not"]).every(
      (clause) => !matchesDsl(clause, document),
    ) &&
    (should.length === 0 ||
      should.filter((clause) => matchesDsl(clause, document)).length >= minimum)
  );
};

const matchesDsl = (node: unknown, document: CorpusIndexHit): boolean => {
  if (!isRecord(node)) {
    return panic("A query clause is an object");
  }
  const bool = node["bool"];
  if (isRecord(bool)) {
    return matchesBool(bool, document);
  }
  const queryString = node["query_string"];
  if (isRecord(queryString) && typeof queryString["query"] === "string") {
    return matchesQueryString(queryString["query"], document);
  }
  return panic(`The fake engine reads no clause ${JSON.stringify(node)}`);
};

type QueryToken =
  | { type: "open" | "close" | "and" | "or" | "not" }
  | { type: "leaf"; field: string | null; value: string };

const OPERATORS = { AND: "and", OR: "or", NOT: "not" } as const;

const isOperator = (word: string): word is keyof typeof OPERATORS =>
  Object.hasOwn(OPERATORS, word);

/** A quoted value from `start` (its opening quote): the value and where it ends. */
const readQuoted = (
  text: string,
  start: number,
): { value: string; end: number } => {
  let value = "";
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      value += text.charAt(index + 1);
      index += 1;
    } else if (char === '"') {
      return { value, end: index + 1 };
    } else {
      value += char;
    }
  }
  return panic(`An unclosed quote in ${text}`);
};

const BARE = /^[^\s()":]+/u;
const FIELD = /^([A-Za-z0-9_.]+):/u;

const tokenize = (text: string): QueryToken[] => {
  const tokens: QueryToken[] = [];
  let index = 0;
  while (index < text.length) {
    const rest = text.slice(index);
    const space = /^\s+/u.exec(rest);
    if (space !== null) {
      index += space[0].length;
      continue;
    }
    if (rest.startsWith("(") || rest.startsWith(")")) {
      tokens.push({ type: rest.startsWith("(") ? "open" : "close" });
      index += 1;
      continue;
    }
    const field = FIELD.exec(rest);
    const fieldName = field?.[1] ?? null;
    const valueAt = index + (field?.[0].length ?? 0);
    if (text.charAt(valueAt) === '"') {
      const { value, end } = readQuoted(text, valueAt);
      tokens.push({ type: "leaf", field: fieldName, value });
      index = end;
      continue;
    }
    const bare = BARE.exec(text.slice(valueAt));
    if (bare === null) {
      return panic(`The fake engine cannot read ${rest}`);
    }
    const word = bare[0];
    tokens.push(
      fieldName === null && isOperator(word)
        ? { type: OPERATORS[word] }
        : { type: "leaf", field: fieldName, value: word },
    );
    index = valueAt + word.length;
  }
  return tokens;
};

const WORD_SPLIT = /[^\p{L}\p{N}_]+/u;

const valueMatches = (stored: unknown, value: string): boolean => {
  if (Array.isArray(stored)) {
    return stored.some((element) => valueMatches(element, value));
  }
  if (typeof stored === "boolean" || typeof stored === "number") {
    return String(stored) === value;
  }
  if (typeof stored !== "string") {
    return false;
  }
  return (
    stored === value ||
    stored.toLowerCase().split(WORD_SPLIT).includes(value.toLowerCase())
  );
};

/** A recursive-descent reading: OR binds loosest, then AND, then NOT. */
const matchesQueryString = (
  text: string,
  document: CorpusIndexHit,
): boolean => {
  const tokens = tokenize(text);
  let at = 0;
  const peek = () => tokens.at(at);
  const primary = (): boolean => {
    const token = tokens.at(at);
    at += 1;
    if (token?.type === "open") {
      const inner = disjunction();
      if (tokens.at(at)?.type !== "close") {
        return panic(`An unclosed group in ${text}`);
      }
      at += 1;
      return inner;
    }
    if (token?.type === "leaf") {
      return valueMatches(document[token.field ?? "text"], token.value);
    }
    return panic(`The fake engine expected a term in ${text}`);
  };
  const unary = (): boolean => {
    if (peek()?.type === "not") {
      at += 1;
      return !unary();
    }
    return primary();
  };
  const conjunction = (): boolean => {
    let matched = unary();
    for (
      let next = peek();
      next !== undefined && next.type !== "or" && next.type !== "close";
      next = peek()
    ) {
      if (next.type === "and") {
        at += 1;
      }
      // Both sides are read whatever the left gave, so the cursor advances.
      const right = unary();
      matched = matched && right;
    }
    return matched;
  };
  const disjunction = (): boolean => {
    let matched = conjunction();
    while (peek()?.type === "or") {
      at += 1;
      const right = conjunction();
      matched = matched || right;
    }
    return matched;
  };
  const matched = disjunction();
  if (at !== tokens.length) {
    return panic(`The fake engine left part of ${text} unread`);
  }
  return matched;
};
