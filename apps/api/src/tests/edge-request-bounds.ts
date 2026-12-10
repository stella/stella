import { wireValueOf } from "@stll/api-contract/http-input";

/**
 * The longest a valid value of a route's path or query schema can be once a
 * client writes it into a URL, read from the schema itself.
 *
 * A value is bounded when its schema states a length (`length`, `maxLength`,
 * `maxBytes`), a fixed set (`literal`, `picklist`) or a format with a known
 * longest form (a UUID; a decimal from `numberFromString` at the form a
 * client writes it, `String(n)`). Anything else is
 * unbounded and the census fails closed on it. Encoding is the worst case
 * the value's characters allow: a value whose every character is unreserved
 * (RFC 3986) is written as is, an ASCII value may be percent-encoded at three
 * bytes a character, and any other text at nine bytes a UTF-16 code unit (a
 * three-byte UTF-8 character, each byte percent-encoded).
 */

export type ValueBound =
  | { readonly bounded: true; readonly maxBytes: number }
  | { readonly bounded: false; readonly reason: string };

/** A query value repeated once per item (`?tag=a&tag=b`). */
export type QueryValueBound =
  | ValueBound
  | {
      readonly bounded: true;
      readonly maxBytes: number;
      readonly maxItems: number;
    };

const UNRESERVED_BYTES = 1;
const ASCII_ENCODED_BYTES = 3;
const ANY_TEXT_ENCODED_BYTES = 9;
/** One astral code point: four UTF-8 bytes, each percent-encoded. */
const ANY_CODE_POINT_ENCODED_BYTES = 12;

const UNRESERVED = /^[A-Za-z0-9\-._~]*$/u;

const bounded = (maxBytes: number): ValueBound => ({ bounded: true, maxBytes });
const unbounded = (reason: string): ValueBound => ({ bounded: false, reason });

const encodedBytes = (text: string): number =>
  UNRESERVED.test(text)
    ? text.length
    : new TextEncoder().encode(encodeURIComponent(text)).byteLength;

type SchemaLike = {
  readonly kind?: unknown;
  readonly type?: unknown;
  readonly pipe?: readonly unknown[];
  readonly wrapped?: unknown;
  readonly options?: readonly unknown[];
  readonly literal?: unknown;
  readonly requirement?: unknown;
  readonly item?: unknown;
};

const isSchemaLike = (value: unknown): value is SchemaLike =>
  typeof value === "object" && value !== null;

const WRAPPERS = new Set([
  "optional",
  "nullable",
  "nullish",
  "exact_optional",
  "undefinedable",
  "non_optional",
  "non_nullable",
  "non_nullish",
]);

/**
 * The validation steps that act on the wire string, in order: the base
 * schema's own pipe first, up to the first step that turns the string into
 * something else.
 */
const stringSteps = (schema: SchemaLike): SchemaLike[] => {
  const pipe = schema.pipe ?? [];
  const [base, ...actions] = pipe;
  const steps =
    isSchemaLike(base) && base !== schema ? stringSteps(base) : [schema];
  for (const action of actions) {
    if (!isSchemaLike(action)) {
      continue;
    }
    if (action.kind === "transformation") {
      break;
    }
    if (action.kind === "schema") {
      break;
    }
    steps.push(action);
  }
  return steps;
};

/** A regex's character set, when every atom is a class or a literal. */
const regexCharacterBytes = (pattern: RegExp): number => {
  // Case folding under `i` admits non-ASCII letters (U+017F, U+212A); a
  // pattern that does not span the whole value says nothing of the rest.
  if (pattern.flags.includes("i") || !spansWholeValue(pattern)) {
    return ANY_TEXT_ENCODED_BYTES;
  }
  const source = pattern.source;
  const classes = source.match(/\[[^\]]*\]/gu) ?? [];
  const outside = source.replaceAll(/\[[^\]]*\]/gu, "");
  // Ranges stay within one of a-z, A-Z or 0-9; `A-z` spans punctuation.
  const safeClass = (body: string) =>
    /^\[(?:[a-z]-[a-z]|[A-Z]-[A-Z]|[0-9]-[0-9]|\\d|\\w|\\-|\\\.|[A-Za-z0-9_~.](?!-[^\]])|-(?=\]))+\]$/u.test(
      body,
    );
  const safeOutside =
    /^\^?(?:[A-Za-z0-9_~-]|\\d|\\w|\\\.|\\-|[+*?]|\{\d+(?:,\d*)?\}|\((?:\?:)?|\)|\|)*\$?$/u.test(
      outside,
    );
  if (classes.every(safeClass) && safeOutside) {
    return UNRESERVED_BYTES;
  }
  return asciiOnly(source) ? ASCII_ENCODED_BYTES : ANY_TEXT_ENCODED_BYTES;
};

/**
 * Whether every match covers the whole value: anchored at both ends without
 * `m`, and no top-level alternative escapes an anchor (`^a|b$`).
 */
const spansWholeValue = (pattern: RegExp): boolean => {
  const source = pattern.source;
  if (
    pattern.flags.includes("m") ||
    !source.startsWith("^") ||
    !source.endsWith("$") ||
    source.endsWith("\\$")
  ) {
    return false;
  }
  let depth = 0;
  let inClass = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\") {
      index += 1;
    } else if (inClass) {
      inClass = char !== "]";
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
    } else if (char === "|" && depth === 0) {
      return false;
    }
  }
  return true;
};

/** Escapes that match one ASCII character, or are structural. */
const ASCII_ESCAPE = /\\(?:[dw]|x[0-7][0-9A-Fa-f]|[\^$\\.*+?()[\]{}|/-])/gu;

/**
 * Whether a pattern without `i` matches only ASCII: no negated class, no
 * escape that admits other characters (`\s`, `\D`, `\p{…}`, `\u…`) and no
 * `.` outside a class. Each ASCII character percent-encodes to at most three
 * bytes.
 */
const asciiOnly = (source: string): boolean => {
  if (source.includes("[^")) {
    return false;
  }
  const rest = source.replaceAll(ASCII_ESCAPE, "");
  if (rest.includes("\\")) {
    return false;
  }
  if (rest.replaceAll(/\[[^\]]*\]/gu, "").includes(".")) {
    return false;
  }
  return /^\p{ASCII}*$/u.test(rest);
};

/**
 * The longest string an anchored regex matches, when it is a sequence of
 * atoms (a literal, an escape, a class, a group of alternatives) under
 * bounded quantifiers; an unanchored or open-ended pattern is unbounded.
 */
const regexMaxLength = (pattern: RegExp): number => {
  const source = pattern.source;
  // Under `m` the anchors match at line breaks, so nothing is anchored.
  if (
    pattern.flags.includes("m") ||
    !source.startsWith("^") ||
    !source.endsWith("$") ||
    source.endsWith("\\$")
  ) {
    return Number.POSITIVE_INFINITY;
  }
  let index = 1;
  const end = source.length - 1;
  const sequence = (depth: number): number => {
    let total = 0;
    let alternative = 0;
    while (index < end) {
      const char = source[index];
      if (char === ")") {
        break;
      }
      if (char === "|") {
        // A top-level alternative escapes the anchors (`^a|b$`).
        if (depth === 0) {
          return Number.POSITIVE_INFINITY;
        }
        index += 1;
        alternative = Math.max(alternative, total);
        total = 0;
        continue;
      }
      let atom = 1;
      if (char === "\\") {
        // A backreference repeats a group of unknown length.
        if (/\d|k/u.test(source[index + 1] ?? "")) {
          return Number.POSITIVE_INFINITY;
        }
        index += 2;
      } else if (char === "[") {
        const close = source.indexOf("]", index + 2);
        if (close === -1) {
          return Number.POSITIVE_INFINITY;
        }
        index = close + 1;
      } else if (char === "(") {
        index += source.startsWith("(?:", index) ? 3 : 1;
        if (source[index] === "?") {
          return Number.POSITIVE_INFINITY;
        }
        atom = sequence(depth + 1);
        if (source[index] !== ")") {
          return Number.POSITIVE_INFINITY;
        }
        index += 1;
      } else {
        index += 1;
      }
      const quantifier = /^(?:\{(\d+)(?:(,)(\d*))?\}|[?*+])/u.exec(
        source.slice(index),
      );
      let times = 1;
      if (quantifier !== null) {
        index += quantifier[0].length;
        if (quantifier[0] === "?") {
          times = 1;
        } else if (quantifier[0] === "*" || quantifier[0] === "+") {
          return Number.POSITIVE_INFINITY;
        } else if (quantifier[2] === undefined) {
          times = Number(quantifier[1]);
        } else if (quantifier[3] === "") {
          return Number.POSITIVE_INFINITY;
        } else {
          times = Number(quantifier[3]);
        }
        if (source[index] === "?") {
          index += 1;
        }
      }
      total += atom * times;
    }
    return Math.max(alternative, total);
  };
  const length = sequence(0);
  return index === end ? length : Number.POSITIVE_INFINITY;
};

const stringBound = (schema: SchemaLike): ValueBound => {
  const steps = stringSteps(schema);
  let maxLength = Number.POSITIVE_INFINITY;
  let maxBytes = Number.POSITIVE_INFINITY;
  // A regex counts code points, which may be astral (four UTF-8 bytes).
  let regexLength = Number.POSITIVE_INFINITY;
  let perCharacter = ANY_TEXT_ENCODED_BYTES;
  for (const step of steps) {
    const requirement = step.requirement;
    switch (step.type) {
      case "length":
      case "max_length":
        if (typeof requirement === "number") {
          maxLength = Math.min(maxLength, requirement);
        }
        break;
      case "max_bytes":
        if (typeof requirement === "number") {
          maxBytes = Math.min(maxBytes, requirement);
        }
        break;
      case "uuid":
        maxLength = Math.min(maxLength, 36);
        perCharacter = UNRESERVED_BYTES;
        break;
      case "ulid":
        maxLength = Math.min(maxLength, 26);
        perCharacter = UNRESERVED_BYTES;
        break;
      case "iso_date":
        maxLength = Math.min(maxLength, "yyyy-mm-dd".length);
        perCharacter = UNRESERVED_BYTES;
        break;
      case "hexadecimal":
      case "digits":
        perCharacter = UNRESERVED_BYTES;
        break;
      case "decimal":
        // A sign or exponent (`+`) is percent-encoded.
        perCharacter = Math.min(perCharacter, ASCII_ENCODED_BYTES);
        break;
      case "iso_timestamp":
      case "iso_date_time":
        maxLength = Math.min(
          maxLength,
          // Valibot admits a space before the offset.
          "yyyy-mm-ddThh:mm:ss.sssssssss +hh:mm".length,
        );
        perCharacter = Math.min(perCharacter, ASCII_ENCODED_BYTES);
        break;
      case "email":
        perCharacter = Math.min(perCharacter, ASCII_ENCODED_BYTES);
        break;
      case "regex":
        if (requirement instanceof RegExp) {
          perCharacter = Math.min(
            perCharacter,
            regexCharacterBytes(requirement),
          );
          regexLength = Math.min(regexLength, regexMaxLength(requirement));
        }
        break;
      default:
        break;
    }
  }
  if (
    !Number.isFinite(maxLength) &&
    !Number.isFinite(maxBytes) &&
    !Number.isFinite(regexLength)
  ) {
    return unbounded("string without a length bound");
  }
  // A byte bound caps UTF-8 bytes; each may be percent-encoded.
  const fromBytes = maxBytes * Math.min(perCharacter, ASCII_ENCODED_BYTES);
  const perCodePoint =
    perCharacter === ANY_TEXT_ENCODED_BYTES
      ? ANY_CODE_POINT_ENCODED_BYTES
      : perCharacter;
  return bounded(
    Math.min(maxLength * perCharacter, regexLength * perCodePoint, fromBytes),
  );
};

const fixedBound = (values: readonly unknown[]): ValueBound =>
  bounded(Math.max(0, ...values.map((value) => encodedBytes(String(value)))));

const combine = (bounds: readonly ValueBound[]): ValueBound => {
  const open = bounds.find((bound) => !bound.bounded);
  if (open !== undefined) {
    return open;
  }
  return bounded(
    Math.max(0, ...bounds.map((bound) => (bound.bounded ? bound.maxBytes : 0))),
  );
};

/** Every step of a schema's pipe, its base schema's pipe first. */
const pipeSteps = (schema: SchemaLike): SchemaLike[] => {
  const [base, ...actions] = schema.pipe ?? [];
  return [
    ...(isSchemaLike(base) && base !== schema ? pipeSteps(base) : []),
    ...actions.filter(isSchemaLike),
  ];
};

/** The wire marker (`numberFromString`, `arrayFromQuery`, ...) a pipe holds. */
const wireMarkerOf = (schema: SchemaLike): object | undefined =>
  pipeSteps(schema).find((step) => wireValueOf(step) !== undefined);

/** The wire form a wire marker's value is written in (`toWireInput`). */
const wireValueBound = (value: SchemaLike): ValueBound => {
  switch (value.type) {
    case "boolean":
      return bounded("false".length);
    default:
      return unbounded(`a ${String(value.type)} carried in one string`);
  }
};

/** The longest encoded form of one path segment or query value. */
export const valueBound = (schema: unknown): ValueBound => {
  if (!isSchemaLike(schema)) {
    return unbounded("no schema");
  }
  if (typeof schema.type === "string" && WRAPPERS.has(schema.type)) {
    return valueBound(schema.wrapped);
  }
  const marker = wireMarkerOf(schema);
  if (marker !== undefined) {
    const value = wireValueOf(marker);
    if (isSchemaLike(value) && value.type !== "array") {
      // A decimal or boolean is written by the client as its literal.
      const own = stringBound(schema);
      return own.bounded ? own : wireValueBound(value);
    }
  }
  switch (schema.type) {
    case "literal":
      return fixedBound([schema.literal]);
    case "picklist":
    case "enum":
      return fixedBound(schema.options ?? []);
    case "union":
    case "variant":
      return combine((schema.options ?? []).map(valueBound));
    case "string":
      return stringBound(schema);
    default:
      return unbounded(`a ${String(schema.type)} value`);
  }
};

/** The longest list of a repeated query key, and each item's bound. */
export const queryValueBound = (schema: unknown): QueryValueBound => {
  if (!isSchemaLike(schema)) {
    return unbounded("no schema");
  }
  if (typeof schema.type === "string" && WRAPPERS.has(schema.type)) {
    return queryValueBound(schema.wrapped);
  }
  const marker = wireMarkerOf(schema);
  const value = marker === undefined ? undefined : wireValueOf(marker);
  if (!isSchemaLike(value) || value.type !== "array") {
    return valueBound(schema);
  }
  let maxItems = Number.POSITIVE_INFINITY;
  let item: unknown = value.item;
  let afterMarker = false;
  let ownTransformSeen = false;
  for (const step of pipeSteps(schema)) {
    if (step === marker) {
      afterMarker = true;
      continue;
    }
    if (step.kind === "transformation") {
      // The marker's own step wraps one value in a list; any later transform
      // may change the list, so a bound after it says nothing of the wire.
      if (afterMarker && !ownTransformSeen) {
        ownTransformSeen = true;
        continue;
      }
      break;
    }
    if (step.type === "array") {
      item = step.item;
    }
    if (
      (step.type === "max_length" || step.type === "length") &&
      typeof step.requirement === "number"
    ) {
      maxItems = Math.min(maxItems, step.requirement);
    }
  }
  const itemBound = valueBound(item);
  if (!itemBound.bounded) {
    return itemBound;
  }
  if (!Number.isFinite(maxItems)) {
    return unbounded("repeated key without maxLength on the list");
  }
  return { bounded: true, maxBytes: itemBound.maxBytes, maxItems };
};

/** The entries of an object schema, through wrappers and pipes. */
export const objectEntries = (
  schema: unknown,
): Readonly<Record<string, unknown>> | null => {
  if (!isSchemaLike(schema)) {
    return null;
  }
  if (typeof schema.type === "string" && WRAPPERS.has(schema.type)) {
    return objectEntries(schema.wrapped);
  }
  const record: unknown = Reflect.get(schema, "entries");
  if (typeof record === "object" && record !== null) {
    return Object.fromEntries(Object.entries(record));
  }
  const base = schema.pipe?.[0];
  return base !== undefined && base !== schema ? objectEntries(base) : null;
};

/** The type of the object schema under wrappers and pipes. */
const objectTypeOf = (schema: unknown): unknown => {
  if (!isSchemaLike(schema)) {
    return undefined;
  }
  if (typeof schema.type === "string" && WRAPPERS.has(schema.type)) {
    return objectTypeOf(schema.wrapped);
  }
  if (Reflect.has(schema, "entries")) {
    return schema.type;
  }
  const base = schema.pipe?.[0];
  return base !== undefined && base !== schema ? objectTypeOf(base) : undefined;
};

export type RouteLike = {
  readonly method: string;
  readonly path: string;
  readonly definition: {
    readonly config: { readonly params?: unknown; readonly query?: unknown };
  };
};

export type PathCensusRow =
  | { route: string; bounded: true; maxBytes: number }
  | { route: string; bounded: false; reason: string };

/**
 * The longest encoded path a route admits: its static segments as written,
 * each parameter at its schema's longest encoded form, behind `mountPrefix`.
 */
export const routePathBound = (
  route: RouteLike,
  mountPrefix: string,
): PathCensusRow => {
  const id = `${route.method} ${route.path}`;
  const params = objectEntries(route.definition.config.params) ?? {};
  let total = new TextEncoder().encode(mountPrefix).byteLength;
  for (const segment of route.path.split("/").slice(1)) {
    total += 1;
    if (segment === "*" || segment.startsWith("*")) {
      return { route: id, bounded: false, reason: "wildcard segment" };
    }
    if (!segment.startsWith(":")) {
      total += encodedBytes(segment);
      continue;
    }
    const name = segment.slice(1).replace(/\?$/u, "");
    const bound = valueBound(params[name]);
    if (!bound.bounded) {
      return { route: id, bounded: false, reason: `:${name}: ${bound.reason}` };
    }
    total += bound.maxBytes;
  }
  return { route: id, bounded: true, maxBytes: total };
};

export type QueryCensusRow =
  | { route: string; bounded: true; maxBytes: number }
  | { route: string; bounded: false; fields: string[] };

/** The options of a union or variant schema, through wrappers. */
const unionOptions = (schema: unknown): readonly unknown[] | null => {
  if (!isSchemaLike(schema)) {
    return null;
  }
  if (typeof schema.type === "string" && WRAPPERS.has(schema.type)) {
    return unionOptions(schema.wrapped);
  }
  return schema.type === "union" || schema.type === "variant"
    ? (schema.options ?? [])
    : null;
};

/**
 * The longest query string a route's query schema admits (`?` excluded). A
 * union or variant of objects admits each option's query, so its worst case
 * is its longest option, and any option without a bound leaves it unbounded.
 */
export const routeQueryBound = (route: RouteLike): QueryCensusRow | null => {
  const id = `${route.method} ${route.path}`;
  if (route.definition.config.query === undefined) {
    return null;
  }
  const options = unionOptions(route.definition.config.query);
  if (options !== null) {
    const rows = options.map((query) =>
      routeQueryBound({
        ...route,
        definition: { config: { ...route.definition.config, query } },
      }),
    );
    const open = rows.flatMap((row) =>
      row === null || row.bounded ? [] : row.fields,
    );
    if (rows.length === 0 || open.length > 0) {
      return {
        route: id,
        bounded: false,
        fields:
          rows.length === 0 ? ["(union without options)"] : [...new Set(open)],
      };
    }
    return {
      route: id,
      bounded: true,
      maxBytes: Math.max(
        ...rows.map((row) => (row?.bounded === true ? row.maxBytes : 0)),
      ),
    };
  }
  const entries = objectEntries(route.definition.config.query);
  if (entries === null) {
    return { route: id, bounded: false, fields: ["(query is not an object)"] };
  }
  const openType = objectTypeOf(route.definition.config.query);
  if (openType === "loose_object" || openType === "object_with_rest") {
    return { route: id, bounded: false, fields: [`(${openType} query)`] };
  }
  const open: string[] = [];
  let total = 0;
  for (const [key, schema] of Object.entries(entries)) {
    const bound = queryValueBound(schema);
    if (!bound.bounded) {
      open.push(`${key}: ${bound.reason}`);
      continue;
    }
    const items = "maxItems" in bound ? bound.maxItems : 1;
    // `key=value` per item, joined by `&`.
    total += items * (encodedBytes(key) + 1 + bound.maxBytes + 1);
  }
  return open.length > 0
    ? { route: id, bounded: false, fields: open }
    : { route: id, bounded: true, maxBytes: Math.max(0, total - 1) };
};
