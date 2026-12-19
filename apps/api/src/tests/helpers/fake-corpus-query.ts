import { panic } from "better-result";

import { stripDiacritics } from "@stll/text-normalize";

import type {
  CorpusIndexAggregateInput,
  CorpusIndexAggregations,
  CorpusIndexHit,
  CorpusIndexQueryDsl,
} from "@/api/lib/legal-search/corpus-index-client";
import type { CorpusIndexConfig } from "@/api/lib/legal-search/corpus-index-config";

/**
 * A fake engine's reading of queries and aggregations over stored documents,
 * under one index's doc mapping: it evaluates a scan's filter rather than
 * recognizing its text, so a query built wrong answers wrong, as the engine
 * would.
 *
 * Covers what the case-law reads send: `bool` (`filter`, `must`, `must_not`,
 * `should` with `minimum_should_match`) and `query_string` over
 * `field:"value"`, `field:value`, `field: IN [...]` and bare values (the
 * index's default search fields), with AND, OR, NOT and parentheses.
 * Juxtaposition is the clause's `default_operator`: AND for a query string
 * sent bare (the scored transport and the aggregations send it so), OR for a
 * `query_string` clause that names none, the engine's own default. A field
 * is read as its mapping says: a raw field holds whole values, a tokenized
 * one words (lower-cased and folded, a quoted value a phrase), a bool or a
 * number its value; a field the mapping lacks or does not index panics, as
 * the engine refuses it. Aggregations are `cardinality` and `terms` (with
 * nested aggregations), computed over the matching documents. Anything else
 * panics, so a read the fake cannot answer fails the test instead of
 * matching by accident.
 */
export const fakeCorpusQueryEngine = (
  indexConfig: Pick<CorpusIndexConfig, "doc_mapping" | "search_settings">,
) => {
  const mappings = new Map(
    indexConfig.doc_mapping.field_mappings.map((mapping) => [
      mapping.name,
      mapping,
    ]),
  );
  const defaultFields = indexConfig.search_settings.default_search_fields;

  const fieldHolds = (
    field: string,
    document: CorpusIndexHit,
    value: Leaf,
  ): boolean => {
    const mapping =
      mappings.get(field) ?? panic(`The index maps no field ${field}`);
    if (!mapping.indexed) {
      return panic(`The index does not index ${field}`);
    }
    const stored: unknown = document[field];
    const values = Array.isArray(stored) ? stored : [stored];
    return values.some((held) => {
      switch (mapping.type) {
        case "text":
        case "array<text>":
          if (typeof held !== "string") {
            return false;
          }
          // Unnamed, the engine's own tokenizer, which splits words too.
          return mapping.tokenizer === "raw"
            ? held === value.text
            : holdsWords(held, value);
        case "bool":
        case "u64":
        case "i64":
        case "f64":
          return (
            (typeof held === "boolean" || typeof held === "number") &&
            String(held) === value.text
          );
        case "datetime":
          return panic(`The fake engine reads no datetime field ${field}`);
        default:
          mapping.type satisfies never;
          return panic("Unhandled field type");
      }
    });
  };

  const leafMatches = (leaf: LeafToken, document: CorpusIndexHit): boolean =>
    (leaf.field === null ? defaultFields : [leaf.field]).some((field) =>
      leaf.values.some((value) => fieldHolds(field, document, value)),
    );

  const matchesQueryString = (
    text: string,
    defaultOperator: DefaultOperator,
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
        return leafMatches(token, document);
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
    // Juxtaposed terms join by the default operator, at its precedence: AND
    // binds before OR.
    const joins = (operator: "and" | "or") => {
      const next = peek();
      if (next?.type === operator) {
        at += 1;
        return true;
      }
      return (
        defaultOperator === operator.toUpperCase() &&
        next !== undefined &&
        next.type !== "and" &&
        next.type !== "or" &&
        next.type !== "close"
      );
    };
    const conjunction = (): boolean => {
      let matched = unary();
      while (joins("and")) {
        // Both sides are read whatever the left gave, so the cursor advances.
        const right = unary();
        matched = matched && right;
      }
      return matched;
    };
    const disjunction = (): boolean => {
      let matched = conjunction();
      while (joins("or")) {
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
    const minimum =
      bool["minimum_should_match"] ?? (required.length > 0 ? 0 : 1);
    if (typeof minimum !== "number") {
      return panic("The fake engine reads a numeric minimum_should_match only");
    }
    return (
      required.every((clause) => matchesDsl(clause, document)) &&
      clausesOf(bool["must_not"]).every(
        (clause) => !matchesDsl(clause, document),
      ) &&
      (should.length === 0 ||
        should.filter((clause) => matchesDsl(clause, document)).length >=
          minimum)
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
      return matchesQueryString(
        queryString["query"],
        defaultOperatorOf(queryString["default_operator"]),
        document,
      );
    }
    return panic(`The fake engine reads no clause ${JSON.stringify(node)}`);
  };

  const matches = (
    query: string | CorpusIndexQueryDsl,
    document: CorpusIndexHit,
  ): boolean =>
    typeof query === "string"
      ? matchesQueryString(query, "AND", document)
      : matchesDsl(query.query, document);

  const aggregateOver = (
    aggs: Readonly<Record<string, unknown>>,
    documents: readonly CorpusIndexHit[],
  ): CorpusIndexAggregations =>
    Object.fromEntries(
      Object.entries(aggs).map(([name, spec]) => [
        name,
        aggregationOf(spec, documents),
      ]),
    );

  const aggregationOf = (
    spec: unknown,
    documents: readonly CorpusIndexHit[],
  ): Readonly<Record<string, unknown>> => {
    if (!isRecord(spec)) {
      return panic("An aggregation is an object");
    }
    const { cardinality, terms, aggs: nested, ...rest } = spec;
    if (Object.keys(rest).length > 0) {
      return panic(
        `The fake engine reads no aggregation ${JSON.stringify(spec)}`,
      );
    }
    if (isRecord(cardinality) && terms === undefined && nested === undefined) {
      const field = fieldOf(cardinality);
      return {
        value: new Set(
          documents.flatMap((document) => valuesOf(document, field)),
        ).size,
      };
    }
    if (isRecord(terms) && cardinality === undefined) {
      return termsOf({
        terms,
        nested: nested === undefined ? {} : recordOf(nested),
        documents,
      });
    }
    return panic(
      `The fake engine reads no aggregation ${JSON.stringify(spec)}`,
    );
  };

  const termsOf = ({
    terms,
    nested,
    documents,
  }: {
    terms: Readonly<Record<string, unknown>>;
    nested: Readonly<Record<string, unknown>>;
    documents: readonly CorpusIndexHit[];
  }) => {
    const field = fieldOf(terms);
    const size = terms["size"] ?? DEFAULT_TERMS_SIZE;
    if (typeof size !== "number") {
      return panic("A terms aggregation's size is a number");
    }
    const byKey = new Map<string, CorpusIndexHit[]>();
    for (const document of documents) {
      for (const key of new Set(valuesOf(document, field))) {
        byKey.set(key, [...(byKey.get(key) ?? []), document]);
      }
    }
    const ordered = [...byKey].toSorted(bucketOrder(terms["order"]));
    const shown = ordered.slice(0, size);
    return {
      buckets: shown.map(([key, held]) => ({
        key,
        doc_count: held.length,
        ...aggregateOver(nested, held),
      })),
      sum_other_doc_count: ordered
        .slice(size)
        .reduce((sum, [, held]) => sum + held.length, 0),
      doc_count_error_upper_bound: 0,
    };
  };

  /** One aggregation read, over the documents its query and filter match. */
  const aggregate = (
    {
      query,
      filter,
      aggs,
    }: Pick<CorpusIndexAggregateInput, "query" | "filter" | "aggs">,
    documents: readonly CorpusIndexHit[],
  ): CorpusIndexAggregations =>
    aggregateOver(
      aggs,
      documents.filter(
        (document) =>
          matchesQueryString(query, "AND", document) &&
          (filter === undefined || matchesQueryString(filter, "AND", document)),
      ),
    );

  return { matches, aggregate };
};

type DefaultOperator = "AND" | "OR";

const defaultOperatorOf = (value: unknown): DefaultOperator => {
  switch (value) {
    case undefined:
    case "OR":
      return "OR";
    case "AND":
      return "AND";
    default:
      return panic(`The engine reads no default_operator ${String(value)}`);
  }
};

/** The engine's default bucket count for a `terms` aggregation. */
const DEFAULT_TERMS_SIZE = 10;

type Bucket = readonly [string, readonly CorpusIndexHit[]];

/** A `terms` aggregation's bucket order: by count, else by key. */
const bucketOrder = (order: unknown) => {
  const byCount = (left: Bucket, right: Bucket) =>
    right[1].length - left[1].length || keyOrder(left, right);
  if (order === undefined) {
    return byCount;
  }
  const [entry, ...rest] = Object.entries(recordOf(order));
  if (entry === undefined || rest.length > 0) {
    return panic("A terms order names one key");
  }
  const [by, direction] = entry;
  const sign = direction === "desc" ? -1 : 1;
  switch (by) {
    case "_key":
      return (left: Bucket, right: Bucket) => sign * keyOrder(left, right);
    case "_count":
      return (left: Bucket, right: Bucket) =>
        sign * (left[1].length - right[1].length) || keyOrder(left, right);
    default:
      return panic(`The fake engine orders no terms by ${by}`);
  }
};

const keyOrder = ([left]: Bucket, [right]: Bucket) =>
  left < right ? -1 : Number(left > right);

const fieldOf = (spec: Readonly<Record<string, unknown>>): string => {
  const field = spec["field"];
  return typeof field === "string"
    ? field
    : panic("An aggregation names its field");
};

/** A document's values of `field` as the aggregation keys them. */
const valuesOf = (document: CorpusIndexHit, field: string): string[] => {
  const stored: unknown = document[field];
  return (Array.isArray(stored) ? stored : [stored]).flatMap((value) =>
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
      ? [String(value)]
      : [],
  );
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  isRecord(value) ? value : panic("Expected an object");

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

/** A value as typed: `quoted` when it was, which makes words a phrase. */
type Leaf = { text: string; quoted: boolean };

type LeafToken = { type: "leaf"; field: string | null; values: Leaf[] };

type QueryToken = { type: "open" | "close" | "and" | "or" | "not" } | LeafToken;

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

const BARE = /^[^\s()":[\]]+/u;
const FIELD = /^([A-Za-z0-9_.]+):\s*/u;
const SET_OPEN = /^IN\s*\[/u;

/** One value at `index`: quoted or bare, and where it ends. */
const readValue = (
  text: string,
  index: number,
): { leaf: Leaf; end: number } => {
  if (text.charAt(index) === '"') {
    const { value, end } = readQuoted(text, index);
    return { leaf: { text: value, quoted: true }, end };
  }
  const bare = BARE.exec(text.slice(index));
  if (bare === null) {
    return panic(`The fake engine cannot read ${text.slice(index)}`);
  }
  return {
    leaf: { text: bare[0], quoted: false },
    end: index + bare[0].length,
  };
};

/** The values of `field: IN [...]` from just past its bracket. */
const readSet = (
  text: string,
  start: number,
): { values: Leaf[]; end: number } => {
  const values: Leaf[] = [];
  let index = start;
  while (index < text.length) {
    const space = /^\s+/u.exec(text.slice(index));
    if (space !== null) {
      index += space[0].length;
    } else if (text.charAt(index) === "]") {
      return { values, end: index + 1 };
    } else {
      const { leaf, end } = readValue(text, index);
      values.push(leaf);
      index = end;
    }
  }
  return panic(`An unclosed set in ${text}`);
};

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
    const set = fieldName === null ? null : SET_OPEN.exec(text.slice(valueAt));
    if (set !== null) {
      const { values, end } = readSet(text, valueAt + set[0].length);
      tokens.push({ type: "leaf", field: fieldName, values });
      index = end;
      continue;
    }
    const { leaf, end } = readValue(text, valueAt);
    tokens.push(
      fieldName === null && !leaf.quoted && isOperator(leaf.text)
        ? { type: OPERATORS[leaf.text] }
        : { type: "leaf", field: fieldName, values: [leaf] },
    );
    index = end;
  }
  return tokens;
};

const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

/** The folded tokenizer's words: lower-cased, diacritics folded away. */
const wordsOf = (text: string): string[] =>
  stripDiacritics(text)
    .toLowerCase()
    .split(WORD_SPLIT)
    .filter((word) => word.length > 0);

/** Whether tokenized text holds a value: each word, or a quoted phrase in order. */
const holdsWords = (held: string, { text, quoted }: Leaf): boolean => {
  const words = wordsOf(held);
  const asked = wordsOf(text);
  if (!quoted) {
    return asked.every((word) => words.includes(word));
  }
  return words.some((_, start) =>
    asked.every((word, offset) => words[start + offset] === word),
  );
};
