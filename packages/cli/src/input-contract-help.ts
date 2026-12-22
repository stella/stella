import { validateAgainstSchema } from "./json-schema-validate.js";
import type { JsonSchema } from "./route-types.js";
import { compileSchemaPattern } from "./schema-pattern.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const propertiesOf = (schema: JsonSchema): Record<string, JsonSchema> => {
  const properties = schema["properties"];
  if (!isRecord(properties)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(properties).filter((entry): entry is [string, JsonSchema] =>
      isRecord(entry[1]),
    ),
  );
};

const propertyOf = (
  schema: JsonSchema,
  name: string,
): JsonSchema | undefined => {
  const properties = propertiesOf(schema);
  return Object.hasOwn(properties, name) ? properties[name] : undefined;
};

const requiredOf = (schema: JsonSchema): ReadonlySet<string> => {
  const required = schema["required"];
  if (!Array.isArray(required)) {
    return new Set();
  }
  return new Set(
    required.filter((name): name is string => typeof name === "string"),
  );
};

const requiredAcrossAllOf = (schema: JsonSchema): ReadonlySet<string> => {
  const required = new Set(requiredOf(schema));
  for (const intersection of allOf(schema)) {
    for (const name of requiredAcrossAllOf(intersection)) {
      required.add(name);
    }
  }
  return required;
};

const schemaTypes = (schema: JsonSchema): readonly string[] => {
  const type = schema["type"];
  if (Array.isArray(type)) {
    return type.filter((entry): entry is string => typeof entry === "string");
  }
  return typeof type === "string" ? [type] : [];
};

const descriptionOf = (schema: JsonSchema): string | undefined => {
  const description = schema["description"];
  if (typeof description !== "string") {
    return undefined;
  }
  const normalized = description.replace(/\s+/gu, " ").trim();
  return normalized.length === 0 ? undefined : normalized;
};

type AlternativeGroup = {
  keyword: "anyOf" | "oneOf";
  variants: readonly JsonSchema[];
};

const MAX_COMPOSED_EXAMPLE_CANDIDATES = 64;

type ExampleSearchResult =
  { status: "found"; example: unknown } | { status: "not-found" };

const exampleNotFound: ExampleSearchResult = { status: "not-found" };

const alternativeGroupsOf = (schema: JsonSchema): AlternativeGroup[] => {
  const groups: AlternativeGroup[] = [];
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const variants = schema[keyword];
    if (Array.isArray(variants)) {
      groups.push({ keyword, variants: variants.filter(isRecord) });
    }
  }
  return groups;
};

const allOf = (schema: JsonSchema): readonly JsonSchema[] => {
  const variants = schema["allOf"];
  return Array.isArray(variants) ? variants.filter(isRecord) : [];
};

const alternativeGroupsAcrossAllOf = (
  schema: JsonSchema,
): AlternativeGroup[] => [
  ...alternativeGroupsOf(schema),
  ...allOf(schema).flatMap(alternativeGroupsAcrossAllOf),
];

const hasDirectDynamicObjectKeys = (schema: JsonSchema): boolean =>
  schema["additionalProperties"] === true ||
  isRecord(schema["additionalProperties"]) ||
  isRecord(schema["patternProperties"]);

const describesObject = (schema: JsonSchema): boolean =>
  schemaTypes(schema).includes("object") ||
  Object.keys(propertiesOf(schema)).length > 0 ||
  hasDirectDynamicObjectKeys(schema) ||
  allOf(schema).some(describesObject);

const hasNamedPropertiesAcrossAllOf = (schema: JsonSchema): boolean =>
  Object.keys(propertiesOf(schema)).length > 0 ||
  allOf(schema).some(hasNamedPropertiesAcrossAllOf);

const findComposedExample = (
  schema: JsonSchema,
  base: JsonSchema,
  groups: readonly AlternativeGroup[],
): ExampleSearchResult => {
  let candidatesRemaining = MAX_COMPOSED_EXAMPLE_CANDIDATES;
  const selection: JsonSchema[] = [];

  const search = (groupIndex: number): ExampleSearchResult => {
    if (candidatesRemaining === 0) {
      return exampleNotFound;
    }
    const group = groups[groupIndex];
    if (group !== undefined) {
      for (const variant of group.variants) {
        selection.push(variant);
        const result = search(groupIndex + 1);
        selection.pop();
        if (result.status === "found" || candidatesRemaining === 0) {
          return result;
        }
      }
      return exampleNotFound;
    }

    candidatesRemaining -= 1;
    const candidate = exampleFor({
      ...base,
      allOf: [...allOf(base), ...selection],
    });
    return validateAgainstSchema(schema, candidate).valid
      ? { status: "found", example: candidate }
      : exampleNotFound;
  };

  return search(0);
};

type MapEntrySchema = {
  keyPattern?: string;
  valueSchema: JsonSchema;
};

const mapEntrySchemas = (schema: JsonSchema): MapEntrySchema[] => {
  const entries: MapEntrySchema[] = [];
  const patterns = schema["patternProperties"];
  if (isRecord(patterns)) {
    for (const [keyPattern, valueSchema] of Object.entries(patterns)) {
      if (isRecord(valueSchema)) {
        entries.push({ keyPattern, valueSchema });
      }
    }
  }
  const additional = schema["additionalProperties"];
  if (additional === true) {
    entries.push({ valueSchema: {} });
  } else if (isRecord(additional)) {
    entries.push({ valueSchema: additional });
  }
  for (const intersection of allOf(schema)) {
    for (const entry of mapEntrySchemas(intersection)) {
      entries.push(entry);
    }
  }
  return entries;
};

const scalarTypeLabel = (schema: JsonSchema): string => {
  const constant = schema["const"];
  if (
    typeof constant === "string" ||
    typeof constant === "number" ||
    typeof constant === "boolean"
  ) {
    return JSON.stringify(constant);
  }
  const enumValues = schema["enum"];
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return enumValues.map((value) => JSON.stringify(value)).join(" | ");
  }
  if (schema["type"] === "RegExp" || typeof schema["source"] === "string") {
    return "string";
  }
  const items = schema["items"];
  if (schemaTypes(schema).includes("array") && isRecord(items)) {
    return `${scalarTypeLabel(items)}[]`;
  }
  const alternatives = alternativeGroupsOf(schema);
  if (alternatives.length > 0) {
    return alternatives
      .flatMap(({ variants }) => variants.map(scalarTypeLabel))
      .join("|");
  }
  const types = schemaTypes(schema);
  if (types.length > 0) {
    return types.join(" | ");
  }
  const intersectionTypes = [
    ...new Set(
      allOf(schema)
        .map(scalarTypeLabel)
        .filter((label) => label !== "any JSON value"),
    ),
  ];
  if (intersectionTypes.length > 0) {
    return intersectionTypes.join(" & ");
  }
  return "any JSON value";
};

const discriminatorValue = (schema: JsonSchema): unknown => {
  if (schema["const"] !== undefined) {
    return schema["const"];
  }
  const values = schema["enum"];
  return Array.isArray(values) && values.length === 1
    ? values.at(0)
    : undefined;
};

const variantLabel = (schema: JsonSchema, index: number): string => {
  for (const [name, child] of Object.entries(propertiesOf(schema))) {
    const value = discriminatorValue(child);
    if (value !== undefined) {
      return `variant ${index + 1}, ${name} = ${JSON.stringify(value)}`;
    }
  }
  return `variant ${index + 1}`;
};

const lineFor = ({
  path,
  type,
  required,
  description,
  indent,
}: {
  path: string;
  type: string;
  required: boolean;
  description: string | undefined;
  indent: number;
}): string => {
  const suffix = description === undefined ? "" : ` — ${description}`;
  return `${"  ".repeat(indent)}${path}  ${type}  ${required ? "required" : "optional"}${suffix}`;
};

const renderMapEntries = ({
  path,
  entries,
  required,
  description,
  indent,
  lines,
}: {
  path: string;
  entries: readonly MapEntrySchema[];
  required: boolean;
  description: string | undefined;
  indent: number;
  lines: string[];
}): void => {
  for (const { keyPattern, valueSchema } of entries) {
    const valueType = scalarTypeLabel(valueSchema);
    lines.push(
      lineFor({
        path: `${path}.<key>`,
        type:
          keyPattern === undefined || keyPattern === "^(.*)$"
            ? valueType
            : `${valueType}; key matches ${keyPattern}`,
        required,
        description,
        indent,
      }),
    );
  }
};

const renderSchema = ({
  path,
  schema,
  required,
  indent,
  lines,
}: {
  path: string;
  schema: JsonSchema;
  required: boolean;
  indent: number;
  lines: string[];
}): void => {
  const alternativeGroups = alternativeGroupsAcrossAllOf(schema);
  if (alternativeGroups.length > 0) {
    for (const { keyword, variants } of alternativeGroups) {
      lines.push(
        lineFor({
          path,
          type: `${keyword}: one of ${variants.length} variants`,
          required,
          description: descriptionOf(schema),
          indent,
        }),
      );
      for (const [index, variant] of variants.entries()) {
        const label = variantLabel(variant, index);
        lines.push(`${"  ".repeat(indent + 1)}${label}:`);
        renderSchema({
          path,
          schema: variant,
          required,
          indent: indent + 2,
          lines,
        });
      }
    }
    renderObjectChildren({ path, schema, indent: indent + 1, lines });
    const mapEntries = mapEntrySchemas(schema);
    if (mapEntries.length > 0) {
      renderMapEntries({
        path,
        entries: mapEntries,
        required,
        description: descriptionOf(schema),
        indent: indent + 1,
        lines,
      });
    }
    return;
  }

  const types = schemaTypes(schema);
  if (types.includes("array")) {
    const items = schema["items"];
    const itemSchema = isRecord(items) ? items : undefined;
    lines.push(
      lineFor({
        path,
        type: `array<${itemSchema === undefined ? "any JSON value" : scalarTypeLabel(itemSchema)}>`,
        required,
        description: descriptionOf(schema),
        indent,
      }),
    );
    if (
      itemSchema !== undefined &&
      (alternativeGroupsAcrossAllOf(itemSchema).length > 0 ||
        mapEntrySchemas(itemSchema).length > 0)
    ) {
      renderSchema({
        path: `${path}[]`,
        schema: itemSchema,
        required: true,
        indent: indent + 1,
        lines,
      });
    } else if (
      itemSchema !== undefined &&
      hasNamedPropertiesAcrossAllOf(itemSchema)
    ) {
      renderObjectChildren({
        path: `${path}[]`,
        schema: itemSchema,
        indent: indent + 1,
        lines,
      });
    }
    return;
  }

  const properties = propertiesOf(schema);
  const intersections = allOf(schema);
  const mapEntries = mapEntrySchemas(schema);
  if (
    types.includes("object") ||
    Object.keys(properties).length > 0 ||
    intersections.some(describesObject) ||
    mapEntries.length > 0
  ) {
    const freeMap =
      mapEntries.length > 0 && !hasNamedPropertiesAcrossAllOf(schema);
    if (freeMap) {
      renderMapEntries({
        path,
        entries: mapEntries,
        required,
        description: descriptionOf(schema),
        indent,
        lines,
      });
      return;
    }
    lines.push(
      lineFor({
        path,
        type: "object",
        required,
        description: descriptionOf(schema),
        indent,
      }),
    );
    renderObjectChildren({ path, schema, indent: indent + 1, lines });
    if (mapEntries.length > 0) {
      renderMapEntries({
        path,
        entries: mapEntries,
        required,
        description: descriptionOf(schema),
        indent: indent + 1,
        lines,
      });
    }
    return;
  }

  lines.push(
    lineFor({
      path,
      type: scalarTypeLabel(schema),
      required,
      description: descriptionOf(schema),
      indent,
    }),
  );
};

const renderObjectChildren = ({
  path,
  schema,
  indent,
  lines,
  inheritedRequired = new Set(),
}: {
  path: string;
  schema: JsonSchema;
  indent: number;
  lines: string[];
  inheritedRequired?: ReadonlySet<string>;
}): void => {
  const required = new Set([
    ...inheritedRequired,
    ...requiredAcrossAllOf(schema),
  ]);
  for (const [name, child] of Object.entries(propertiesOf(schema))) {
    renderSchema({
      path: `${path}.${name}`,
      schema: child,
      required: required.has(name),
      indent,
      lines,
    });
  }
  for (const intersection of allOf(schema)) {
    renderObjectChildren({
      path,
      schema: intersection,
      indent,
      lines,
      inheritedRequired: required,
    });
  }
};

const schemaAtPath = (
  schema: JsonSchema,
  path: string,
): JsonSchema | undefined => {
  let current = schema;
  for (const segment of path.split(".")) {
    const child = propertyOf(current, segment);
    if (child === undefined) {
      return undefined;
    }
    current = child;
  }
  return current;
};

const pathRequired = (schema: JsonSchema, path: string): boolean => {
  const segments = path.split(".");
  let parent = schema;
  for (const [index, segment] of segments.entries()) {
    if (index === segments.length - 1) {
      return requiredAcrossAllOf(parent).has(segment);
    }
    const child = propertyOf(parent, segment);
    if (child === undefined) {
      return false;
    }
    parent = child;
  }
  return false;
};

const characterForClass = (characterClass: string): string | undefined => {
  if (characterClass.includes("0-9") || characterClass.includes("\\d")) {
    return "0";
  }
  if (characterClass.includes("A-Z")) {
    return "A";
  }
  if (characterClass.includes("a-z") || characterClass.includes("\\w")) {
    return "a";
  }
  return characterClass.at(0);
};

/** The index of the `)` closing the group opened at `open`. */
const groupEnd = (body: string, open: number): number | undefined => {
  let depth = 0;
  for (let index = open; index < body.length; index += 1) {
    const character = body[index];
    if (character === "\\") {
      index += 1;
    } else if (character === "[") {
      const end = body.indexOf("]", index + 1);
      if (end === -1) {
        return undefined;
      }
      index = end;
    } else if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return undefined;
};

// One candidate string: each token, groups included, repeated as often as
// its quantifier's minimum (once for `+` and `?`, never for `*`).
// Alternation, wildcards and lookarounds give no candidate; the caller still
// tests the candidate against the compiled pattern.
const patternBodyExample = (body: string): string | undefined => {
  const tokens: string[] = [];
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character === undefined) {
      return undefined;
    }

    let token: string;
    if (character === "[") {
      const end = body.indexOf("]", index + 1);
      if (end === -1) {
        return undefined;
      }
      const classCharacter = characterForClass(body.slice(index + 1, end));
      if (classCharacter === undefined) {
        return undefined;
      }
      token = classCharacter;
      index = end;
    } else if (character === "\\") {
      const escaped = body[index + 1];
      if (escaped === undefined) {
        return undefined;
      }
      if (escaped === "d") {
        token = "0";
      } else if (escaped === "w") {
        token = "a";
      } else {
        token = escaped;
      }
      index += 1;
    } else if (character === "(") {
      const end = groupEnd(body, index);
      if (end === undefined) {
        return undefined;
      }
      let inner = body.slice(index + 1, end);
      if (inner.startsWith("?:")) {
        inner = inner.slice(2);
      } else if (inner.startsWith("?")) {
        return undefined;
      }
      const groupExample = patternBodyExample(inner);
      if (groupExample === undefined) {
        return undefined;
      }
      token = groupExample;
      index = end;
    } else if (").|".includes(character)) {
      return undefined;
    } else {
      token = character;
    }

    const remainder = body.slice(index + 1);
    const counted = /^\{(\d+)(?:,\d*)?\}/u.exec(remainder);
    if (counted !== null) {
      tokens.push(token.repeat(Number(counted[1])));
      index += counted[0].length;
      continue;
    }
    if (remainder.startsWith("+")) {
      tokens.push(token);
      index += 1;
      continue;
    }
    if (remainder.startsWith("?")) {
      tokens.push(token);
      index += 1;
      continue;
    }
    if (remainder.startsWith("*")) {
      index += 1;
      continue;
    }
    tokens.push(token);
  }
  return tokens.join("");
};

const patternExample = (pattern: string): string | undefined => {
  if (!pattern.startsWith("^") || !pattern.endsWith("$")) {
    return undefined;
  }
  const example = patternBodyExample(pattern.slice(1, -1));
  if (example === undefined) {
    return undefined;
  }
  const compiled = compileSchemaPattern(pattern);
  if (compiled.status === "invalid") {
    return undefined;
  }
  return compiled.regex.test(example) ? example : undefined;
};

const boundedPatternExample = (
  schema: JsonSchema,
  pattern: string,
): string | undefined => {
  const example = patternExample(pattern);
  if (example === undefined) {
    return undefined;
  }
  const points = Array.from(example);
  const minLength =
    typeof schema["minLength"] === "number" ? schema["minLength"] : 0;
  const maxLength =
    typeof schema["maxLength"] === "number"
      ? schema["maxLength"]
      : Number.POSITIVE_INFINITY;
  const candidates = [example];
  const last = points.at(-1);
  if (points.length < minLength && last !== undefined) {
    candidates.push(
      [
        ...points,
        ...Array.from({ length: minLength - points.length }, () => last),
      ].join(""),
    );
    candidates.push(
      Array.from(
        { length: minLength },
        (_, index) => points[index % points.length],
      ).join(""),
    );
  }
  if (points.length > maxLength) {
    candidates.push(points.slice(0, maxLength).join(""));
  }
  const compiled = compileSchemaPattern(pattern);
  if (compiled.status === "invalid") {
    return undefined;
  }
  return candidates.find((candidate) => {
    const length = Array.from(candidate).length;
    return (
      length >= minLength &&
      length <= maxLength &&
      compiled.regex.test(candidate)
    );
  });
};

const patternsAcrossAllOf = (schema: JsonSchema): string[] => {
  const patterns: string[] = [];
  const pattern = schema["pattern"];
  if (typeof pattern === "string") {
    patterns.push(pattern);
  }
  for (const intersection of allOf(schema)) {
    for (const nestedPattern of patternsAcrossAllOf(intersection)) {
      patterns.push(nestedPattern);
    }
  }
  return patterns;
};

const literalPatternFragment = (pattern: string): string | undefined => {
  const body = pattern.replace(/^\^/u, "").replace(/\$$/u, "");
  let fragment = "";
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character === undefined) {
      return undefined;
    }
    if (character === "\\") {
      const escaped = body[index + 1];
      if (escaped === undefined || "dDsSwWbB".includes(escaped)) {
        return undefined;
      }
      fragment += escaped;
      index += 1;
      continue;
    }
    if ("[](){}.*+?|".includes(character)) {
      return undefined;
    }
    fragment += character;
  }
  return fragment.length === 0 ? undefined : fragment;
};

const keyExampleForPattern = (pattern: string): string | undefined => {
  const compiled = compileSchemaPattern(pattern);
  if (compiled.status === "invalid") {
    return undefined;
  }
  const bounded = boundedPatternExample({}, pattern);
  const fragment = literalPatternFragment(pattern);
  const candidates = [
    bounded,
    fragment === undefined ? undefined : `${fragment}key`,
    fragment,
    "key",
    "meta-key",
    "x",
    "0",
  ];
  return candidates.find(
    (candidate): candidate is string =>
      candidate !== undefined && compiled.regex.test(candidate),
  );
};

const numericKeywordAcrossAllOf = (
  schema: JsonSchema,
  keyword: "minLength" | "maxLength",
  select: "lower" | "upper",
): number | undefined => {
  const values: number[] = [];
  const direct = schema[keyword];
  if (typeof direct === "number") {
    values.push(direct);
  }
  for (const intersection of allOf(schema)) {
    const nested = numericKeywordAcrossAllOf(intersection, keyword, select);
    if (nested !== undefined) {
      values.push(nested);
    }
  }
  if (values.length === 0) {
    return undefined;
  }
  let bound = select === "lower" ? -Infinity : Infinity;
  for (const value of values) {
    bound =
      select === "lower" ? Math.max(bound, value) : Math.min(bound, value);
  }
  return bound;
};

const mostSpecificAnchor = (
  fragments: readonly string[],
  side: "prefix" | "suffix",
): string | undefined => {
  const longest = fragments.toSorted(
    (left, right) => right.length - left.length,
  )[0];
  if (longest === undefined) {
    return "";
  }
  const compatible = fragments.every((fragment) =>
    side === "prefix"
      ? longest.startsWith(fragment)
      : longest.endsWith(fragment),
  );
  return compatible ? longest : undefined;
};

const patternIntersectionExample = (schema: JsonSchema): string | undefined => {
  const patterns = [...new Set(patternsAcrossAllOf(schema))];
  if (patterns.length < 2) {
    return undefined;
  }
  const compiled = patterns.map((pattern) => compileSchemaPattern(pattern));
  if (compiled.some((entry) => entry.status === "invalid")) {
    return undefined;
  }
  const fragments = patterns.map(literalPatternFragment);
  if (fragments.some((fragment) => fragment === undefined)) {
    return undefined;
  }
  const prefixes: string[] = [];
  const middles: string[] = [];
  const suffixes: string[] = [];
  for (const [index, pattern] of patterns.entries()) {
    const fragment = fragments[index];
    if (fragment === undefined) {
      return undefined;
    }
    if (pattern.startsWith("^")) {
      prefixes.push(fragment);
    } else if (pattern.endsWith("$")) {
      suffixes.push(fragment);
    } else {
      middles.push(fragment);
    }
  }
  const prefix = mostSpecificAnchor(prefixes, "prefix");
  const suffix = mostSpecificAnchor(suffixes, "suffix");
  if (prefix === undefined || suffix === undefined) {
    return undefined;
  }
  let anchored = `${prefix}${suffix}`;
  if (prefix.endsWith(suffix)) {
    anchored = prefix;
  } else if (suffix.startsWith(prefix)) {
    anchored = suffix;
  }
  const candidates = [
    `${prefix}${middles.join("")}${suffix}`,
    `${anchored}${middles.join("")}`,
    fragments.join(""),
    fragments.toReversed().join(""),
  ];
  const minLength = numericKeywordAcrossAllOf(schema, "minLength", "lower");
  const maxLength = numericKeywordAcrossAllOf(schema, "maxLength", "upper");
  const baseLength = Array.from(candidates[0] ?? "").length;
  // JSON Schema counts code points, so a supplementary filler must stay whole.
  const missingCodePoints =
    minLength === undefined ? 0 : minLength - baseLength;
  if (missingCodePoints > 0) {
    const fillerSource = prefix || middles.at(-1) || suffix;
    const filler = Array.from(fillerSource).at(-1);
    if (filler !== undefined) {
      candidates.unshift(
        `${prefix}${middles.join("")}${filler.repeat(missingCodePoints)}${suffix}`,
      );
    }
  }
  return candidates.find((candidate) => {
    const length = Array.from(candidate).length;
    return (
      (minLength === undefined || length >= minLength) &&
      (maxLength === undefined || length <= maxLength) &&
      compiled.every(
        (entry) => entry.status === "valid" && entry.regex.test(candidate),
      )
    );
  });
};

const NIL_LIKE_UUID_EXAMPLE = "00000000-0000-4000-8000-000000000000";

const stringExample = (schema: JsonSchema): string => {
  const format = schema["format"];
  if (format === "date") {
    return "2026-01-01";
  }
  if (format === "date-time") {
    return "2026-01-01T00:00:00.000Z";
  }
  const pattern = schema["pattern"];
  if (format === "uuid") {
    // A pattern beside the format may pin a version (a v7 id); only then does
    // the fixed example give way to one derived from the pattern.
    const example =
      typeof pattern === "string"
        ? boundedPatternExample(schema, pattern)
        : undefined;
    return example ?? NIL_LIKE_UUID_EXAMPLE;
  }
  if (format === "integer") {
    const minimum = schema["minimum"];
    return String(typeof minimum === "number" ? minimum : 0);
  }
  if (typeof pattern === "string" && pattern.includes("[0-9a-fA-F]{8}")) {
    return NIL_LIKE_UUID_EXAMPLE;
  }
  if (typeof pattern === "string") {
    const example = boundedPatternExample(schema, pattern);
    if (example !== undefined) {
      return example;
    }
  }
  const source = schema["source"];
  if (source === "^[0-9a-f]{64}$") {
    return "0".repeat(64);
  }
  const minLength = schema["minLength"];
  const maxLength = schema["maxLength"];
  const preferredLength =
    typeof minLength === "number" ? Math.max(1, minLength) : 5;
  const length =
    typeof maxLength === "number"
      ? Math.min(preferredLength, maxLength)
      : preferredLength;
  return "x".repeat(length);
};

const stricterLowerBound = (
  left: unknown,
  right: unknown,
): number | undefined => {
  const bounds = [left, right].filter(
    (value): value is number => typeof value === "number",
  );
  if (bounds.length === 0) {
    return undefined;
  }
  let bound = -Infinity;
  for (const value of bounds) {
    bound = Math.max(bound, value);
  }
  return bound;
};

const stricterUpperBound = (
  left: unknown,
  right: unknown,
): number | undefined => {
  const bounds = [left, right].filter(
    (value): value is number => typeof value === "number",
  );
  if (bounds.length === 0) {
    return undefined;
  }
  let bound = Infinity;
  for (const value of bounds) {
    bound = Math.min(bound, value);
  }
  return bound;
};

const combineSchemasForExample = (
  parent: JsonSchema,
  branch: JsonSchema,
): JsonSchema => {
  const combined: JsonSchema = { ...parent, ...branch };
  for (const keyword of ["minimum", "minLength", "minItems"] as const) {
    const bound = stricterLowerBound(parent[keyword], branch[keyword]);
    if (bound !== undefined) {
      Object.defineProperty(combined, keyword, {
        value: bound,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  for (const keyword of ["maximum", "maxLength", "maxItems"] as const) {
    const bound = stricterUpperBound(parent[keyword], branch[keyword]);
    if (bound !== undefined) {
      Object.defineProperty(combined, keyword, {
        value: bound,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  const parentProperties = propertiesOf(parent);
  const properties = { ...parentProperties };
  for (const [name, branchProperty] of Object.entries(propertiesOf(branch))) {
    const parentProperty = Object.hasOwn(parentProperties, name)
      ? parentProperties[name]
      : undefined;
    Object.defineProperty(properties, name, {
      value:
        parentProperty === undefined
          ? branchProperty
          : combineSchemasForExample(parentProperty, branchProperty),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (Object.keys(properties).length > 0) {
    combined["properties"] = properties;
  }
  const required = new Set([...requiredOf(parent), ...requiredOf(branch)]);
  if (required.size > 0) {
    combined["required"] = [...required];
  }
  const intersections = [...allOf(parent), ...allOf(branch)];
  const parentPattern = parent["pattern"];
  const branchPattern = branch["pattern"];
  if (
    typeof parentPattern === "string" &&
    typeof branchPattern === "string" &&
    parentPattern !== branchPattern
  ) {
    combined["pattern"] = undefined;
    intersections.push({ pattern: parentPattern }, { pattern: branchPattern });
  }
  if (intersections.length > 0) {
    combined["allOf"] = intersections;
  }
  return combined;
};

const collapseAllOfForExample = (schema: JsonSchema): JsonSchema => {
  let combined: JsonSchema = { ...schema, allOf: undefined };
  for (const intersection of allOf(schema)) {
    combined = combineSchemasForExample(
      combined,
      collapseAllOfForExample(intersection),
    );
  }
  return combined;
};

const exampleFor = (schema: JsonSchema): unknown => {
  const constant = schema["const"];
  if (constant !== undefined) {
    return constant;
  }
  const enumValues = schema["enum"];
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return enumValues.at(0);
  }
  const alternativeGroups = alternativeGroupsOf(schema);
  if (alternativeGroups.length > 0) {
    const base = { ...schema, anyOf: undefined, oneOf: undefined };
    const result = findComposedExample(schema, base, alternativeGroups);
    if (result.status === "found") {
      return result.example;
    }
    return exampleFor(base);
  }
  const intersections = allOf(schema);
  if (intersections.length > 0) {
    const patternCandidate = patternIntersectionExample(schema);
    if (
      patternCandidate !== undefined &&
      validateAgainstSchema(schema, patternCandidate).valid
    ) {
      return patternCandidate;
    }
    const collapsed = collapseAllOfForExample(schema);
    if (allOf(collapsed).length === 0) {
      const composedCandidate = exampleFor(collapsed);
      if (validateAgainstSchema(schema, composedCandidate).valid) {
        return composedCandidate;
      }
    }
    const baseSchema = { ...schema, allOf: undefined };
    const result = exampleFor(baseSchema);
    for (const intersection of intersections) {
      const candidate = exampleFor(
        combineSchemasForExample(baseSchema, intersection),
      );
      if (validateAgainstSchema(schema, candidate).valid) {
        return candidate;
      }
    }
    const exampleEntries = Object.entries(isRecord(result) ? result : {});
    for (const intersection of intersections) {
      const example = exampleFor(intersection);
      if (isRecord(example)) {
        for (const entry of Object.entries(example)) {
          exampleEntries.push(entry);
        }
      }
    }
    return Object.fromEntries(exampleEntries);
  }
  const types = schemaTypes(schema);
  const defaultValue = schema["default"];
  if (
    defaultValue !== undefined &&
    ((types.includes("string") && typeof defaultValue === "string") ||
      (types.includes("number") && typeof defaultValue === "number") ||
      (types.includes("integer") &&
        typeof defaultValue === "number" &&
        Number.isInteger(defaultValue)) ||
      (types.includes("boolean") && typeof defaultValue === "boolean"))
  ) {
    return defaultValue;
  }
  if (describesObject(schema)) {
    const result: Record<string, unknown> = {};
    for (const name of requiredOf(schema)) {
      const child = propertyOf(schema, name);
      if (child !== undefined) {
        Object.defineProperty(result, name, {
          value: exampleFor(child),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    const mapEntry = mapEntrySchemas(schema).at(0);
    if (mapEntry !== undefined) {
      const key =
        mapEntry.keyPattern === undefined
          ? "key"
          : keyExampleForPattern(mapEntry.keyPattern);
      if (key !== undefined) {
        Object.defineProperty(result, key, {
          value: exampleFor(mapEntry.valueSchema),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return result;
  }
  if (types.includes("array")) {
    const items = schema["items"];
    const minimum = schema["minItems"];
    const count = typeof minimum === "number" ? Math.max(1, minimum) : 1;
    const value = isRecord(items) ? exampleFor(items) : "value";
    return Array.from({ length: count }, () => value);
  }
  if (types.includes("integer") || types.includes("number")) {
    const minimum = schema["minimum"];
    return typeof minimum === "number" ? minimum : 0;
  }
  if (types.includes("boolean")) {
    return false;
  }
  if (types.includes("null")) {
    return null;
  }
  if (types.length === 0 && typeof schema["source"] !== "string") {
    return "value";
  }
  return stringExample(schema);
};

const setExamplePath = ({
  schema,
  target,
  path,
  value,
}: {
  schema: JsonSchema;
  target: Record<string, unknown>;
  path: string;
  value?: unknown;
}): void => {
  const segments = path.split(".");
  let current = target;
  let currentSchema = schema;
  for (const [index, segment] of segments.entries()) {
    const childSchema = propertyOf(currentSchema, segment);
    if (childSchema === undefined) {
      return;
    }
    if (index === segments.length - 1 && value !== undefined) {
      Object.defineProperty(current, segment, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return;
    }
    const existing = Object.hasOwn(current, segment)
      ? current[segment]
      : undefined;
    if (isRecord(existing)) {
      current = existing;
      currentSchema = childSchema;
      continue;
    }
    const example = value === undefined ? exampleFor(childSchema) : {};
    Object.defineProperty(current, segment, {
      value: example,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    if (isRecord(example)) {
      current = example;
      currentSchema = childSchema;
    }
  }
};

type InputContractExample =
  | { status: "complete"; value: Record<string, unknown> }
  | { status: "unavailable" };

export type InputContractHelp = {
  fields: readonly string[];
  example: InputContractExample;
};

/** Quote a generated JSON example as one POSIX-shell argument. */
export const formatInputExample = (example: Record<string, unknown>): string =>
  `--input '${JSON.stringify(example).replaceAll("'", `'\\''`)}'`;

/**
 * Render the schema subtrees that cannot be expressed as scalar CLI flags and
 * produce a deterministic, schema-derived full-input example. Both artifacts
 * come from the validation schema, so help cannot drift into a hand-authored
 * second contract.
 */
export const buildInputContractHelp = ({
  schema,
  inputOnly,
  requiredPaths = [],
}: {
  schema: JsonSchema;
  inputOnly: readonly string[];
  requiredPaths?: readonly string[];
}): InputContractHelp | undefined => {
  if (inputOnly.length === 0) {
    return undefined;
  }

  const fields: string[] = [];
  for (const path of inputOnly) {
    const fieldSchema = schemaAtPath(schema, path);
    if (fieldSchema === undefined) {
      continue;
    }
    renderSchema({
      path,
      schema: fieldSchema,
      required: pathRequired(schema, path),
      indent: 0,
      lines: fields,
    });
  }

  const rootExample = exampleFor(schema);
  const example = isRecord(rootExample) ? rootExample : {};
  for (const path of [...inputOnly, ...requiredPaths]) {
    setExamplePath({ schema, target: example, path });
  }
  return {
    fields,
    example: validateAgainstSchema(schema, example).valid
      ? { status: "complete", value: example }
      : { status: "unavailable" },
  };
};

const nonNullVariants = (schema: JsonSchema): readonly JsonSchema[] => {
  const group = alternativeGroupsAcrossAllOf(schema).at(0);
  // No union means no variants, so the field gets no hint.
  if (group === undefined) {
    return [];
  }
  const base = {
    ...collapseAllOfForExample(schema),
    anyOf: undefined,
    oneOf: undefined,
  };
  const variants = group.variants
    .filter((variant) => !schemaTypes(variant).includes("null"))
    .map((variant) =>
      combineSchemasForExample(base, collapseAllOfForExample(variant)),
    );
  const only = variants.length === 1 ? variants.at(0) : undefined;
  if (only !== undefined && alternativeGroupsAcrossAllOf(only).length > 0) {
    return nonNullVariants(only);
  }
  return variants;
};

const discriminatorOf = (
  variants: readonly JsonSchema[],
): string | undefined => {
  const first = variants.at(0);
  if (first === undefined || variants.length < 2) {
    return undefined;
  }
  return [...requiredOf(first)].find((name) =>
    variants.every((variant) => {
      const child = propertyOf(variant, name);
      return (
        requiredOf(variant).has(name) &&
        child !== undefined &&
        discriminatorValue(child) !== undefined
      );
    }),
  );
};

const compactChildShape = (schema: JsonSchema): string => {
  const variants = nonNullVariants(schema);
  const discriminator = discriminatorOf(variants);
  if (discriminator !== undefined) {
    const values = variants.map((variant) => {
      const child = propertyOf(variant, discriminator);
      return child === undefined
        ? ""
        : JSON.stringify(discriminatorValue(child));
    });
    return `{${discriminator}=${values.join("|")}}`;
  }
  const object = variants.length === 1 ? (variants.at(0) ?? schema) : schema;
  if (describesObject(object)) {
    const required = [...requiredAcrossAllOf(object)];
    return required.length === 0 ? "object" : `{${required.join(", ")}}`;
  }
  const choices = scalarTypeLabel(schema);
  return Array.isArray(schema["enum"]) && choices.length > 48
    ? schemaTypes(schema).join("|")
    : choices;
};

const compactVariantKeys = (
  schema: JsonSchema,
  discriminator: string,
): string => {
  const required = requiredAcrossAllOf(schema);
  const keys = Object.entries(propertiesOf(schema))
    .filter(
      ([name, child]) =>
        name !== discriminator &&
        (required.has(name) ||
          describesObject(child) ||
          schemaTypes(child).includes("array") ||
          alternativeGroupsAcrossAllOf(child).length > 0),
    )
    .map(
      ([name, child]) =>
        `${name}${required.has(name) ? "" : "?"}:${compactChildShape(child)}`,
    );
  return keys.join(", ") || "none";
};

type CompactInputUnionHint = {
  path: string;
  variants: string;
  example: InputContractExample;
};

/** One-level union summaries for the always-loaded skill; full help stays verbose. */
export const buildCompactInputUnionHints = ({
  schema,
  inputOnly,
}: {
  schema: JsonSchema;
  inputOnly: readonly string[];
}): CompactInputUnionHint[] => {
  const hints: CompactInputUnionHint[] = [];
  for (const path of inputOnly) {
    const field = schemaAtPath(schema, path);
    if (field === undefined) {
      continue;
    }
    const items = field["items"];
    const array = schemaTypes(field).includes("array") && isRecord(items);
    const unionSchema = array ? items : field;
    const branches = nonNullVariants(unionSchema);
    const discriminator = discriminatorOf(branches);
    if (discriminator === undefined) {
      continue;
    }
    const variants = branches
      .map((variant) => {
        const child = propertyOf(variant, discriminator);
        const label =
          child === undefined ? "" : JSON.stringify(discriminatorValue(child));
        return `${discriminator}=${label}: ${compactVariantKeys(variant, discriminator)}`;
      })
      .join("; ");
    let example: InputContractExample = { status: "unavailable" };
    for (const branch of branches) {
      const selected = combineSchemasForExample(
        {
          ...collapseAllOfForExample(unionSchema),
          anyOf: undefined,
          oneOf: undefined,
        },
        branch,
      );
      const value = exampleFor(
        array ? { ...field, items: selected } : selected,
      );
      if (!validateAgainstSchema(field, value).valid) {
        continue;
      }
      const payload: Record<string, unknown> = {};
      setExamplePath({ schema, target: payload, path, value });
      example = { status: "complete", value: payload };
      break;
    }
    hints.push({ path: array ? `${path}[]` : path, variants, example });
  }
  return hints;
};
