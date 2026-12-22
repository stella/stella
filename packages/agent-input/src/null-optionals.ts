import { Result } from "better-result";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isUnknownArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);

// JSON Schema enum/const values compare JSON structure, without a Node runtime.
const sameJsonValue = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) {
    return true;
  }
  if (isUnknownArray(left) && isUnknownArray(right)) {
    return (
      left.length === right.length &&
      left.every((value, index) => sameJsonValue(value, right.at(index)))
    );
  }
  if (
    !isRecord(left) ||
    !isRecord(right) ||
    Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)
  ) {
    return false;
  }
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]),
    )
  );
};

// The optional-null rule for agent and model input: a property the schema
// makes optional, and does not let be null, reads a `null` as omitted. Strict
// providers and MCP clients both spell an absent optional field as `null`.

const CONSTRAINING_KEYWORDS = [
  "type",
  "anyOf",
  "oneOf",
  "allOf",
  "enum",
  "const",
  "$ref",
] as const;

const admitsNull = (schema: unknown): boolean => {
  if (!isRecord(schema)) {
    return true;
  }
  // `nullable` is the OpenAPI spelling a provider-safe projection (Gemini)
  // gives a null union.
  if (schema["nullable"] === true) {
    return true;
  }
  const type = schema["type"];
  if (type === "null" || (isUnknownArray(type) && type.includes("null"))) {
    return true;
  }
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (isUnknownArray(branches) && branches.some(admitsNull)) {
      return true;
    }
  }
  return CONSTRAINING_KEYWORDS.every((keyword) => !(keyword in schema));
};

const UNION_KEYWORDS = ["anyOf", "oneOf"] as const;

/**
 * Whether `text` matches a schema's `pattern`, or `undefined` when the pattern
 * does not compile as a Unicode expression: a third-party tool schema may
 * carry one (`^[a-z\_]+$`), and it must not fail the whole input.
 */
const matchesPattern = (pattern: string, text: string): boolean | undefined => {
  const compiled = Result.try(() => new RegExp(pattern, "u"));
  return Result.isOk(compiled) ? compiled.value.test(text) : undefined;
};

/**
 * Whether a union branch could be the one `value` was written for: no `const`
 * property of the branch (a discriminator) disagrees with the value. A branch
 * with no discriminator always could.
 */
const branchCouldMatch = (
  branch: Record<string, unknown>,
  value: Record<string, unknown>,
): boolean => {
  const properties = branch["properties"];
  if (!isRecord(properties)) {
    return true;
  }
  return Object.entries(properties).every(
    ([name, property]) =>
      !isRecord(property) ||
      !("const" in property) ||
      !Object.hasOwn(value, name) ||
      sameJsonValue(property["const"], value[name]),
  );
};

const jsonTypeOf = (value: unknown): string => {
  if (value === null) {
    return "null";
  }
  if (isUnknownArray(value)) {
    return "array";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "integer" : "number";
  }
  return typeof value;
};

const typeTakes = (type: unknown, value: unknown): boolean => {
  if (type === undefined) {
    return true;
  }
  const types = isUnknownArray(type) ? type : [type];
  const valueType = jsonTypeOf(value);
  return (
    types.includes(valueType) ||
    (valueType === "integer" && types.includes("number"))
  );
};

/**
 * Whether `value` has a shape `schema` takes: its types, enums, constants,
 * required and closed object fields, read through unions, objects and arrays.
 * A placeholder (null, "") fits anywhere, since it is what is being judged,
 * and string constraints and references are left to validation.
 */
const shapeTakes = (schema: unknown, value: unknown): boolean => {
  if (!isRecord(schema) || value === null || value === "") {
    return true;
  }
  for (const keyword of UNION_KEYWORDS) {
    const branches = schema[keyword];
    if (
      isUnknownArray(branches) &&
      !branches.some((branch) => shapeTakes(branch, value))
    ) {
      return false;
    }
  }
  // An enum or constant applies to the whole value, an object's too.
  const enumValues = schema["enum"];
  if (isUnknownArray(enumValues)) {
    return enumValues.some((allowed) => sameJsonValue(allowed, value));
  }
  if ("const" in schema) {
    return sameJsonValue(schema["const"], value);
  }
  if (!typeTakes(schema["type"], value)) {
    return false;
  }
  if (isUnknownArray(value)) {
    return arrayShapeTakes(schema, value);
  }
  return !isRecord(value) || objectShapeTakes(schema, value);
};

const arrayShapeTakes = (
  schema: Record<string, unknown>,
  value: readonly unknown[],
): boolean => {
  const { maxItems, minItems } = schema;
  if (typeof minItems === "number" && value.length < minItems) {
    return false;
  }
  if (typeof maxItems === "number" && value.length > maxItems) {
    return false;
  }
  const items = schema["items"];
  return !isRecord(items) || value.every((entry) => shapeTakes(items, entry));
};

/**
 * Whether a field the object does not declare by name fits it: every
 * `patternProperties` schema its name matches applies, and a name matching
 * none falls to `additionalProperties`. A pattern that does not compile
 * decides nothing.
 */
const extraFieldTakes = (
  schema: Record<string, unknown>,
  key: string,
  entry: unknown,
): boolean => {
  const patternProperties = schema["patternProperties"];
  let matched = false;
  if (isRecord(patternProperties)) {
    for (const [pattern, childSchema] of Object.entries(patternProperties)) {
      const matches = matchesPattern(pattern, key);
      if (matches === undefined) {
        return true;
      }
      if (matches) {
        matched = true;
        if (!shapeTakes(childSchema, entry)) {
          return false;
        }
      }
    }
  }
  if (matched) {
    return true;
  }
  const additionalProperties = schema["additionalProperties"];
  if (additionalProperties === false) {
    return entry === null || entry === "";
  }
  return shapeTakes(additionalProperties, entry);
};

const objectShapeTakes = (
  schema: Record<string, unknown>,
  value: Record<string, unknown>,
): boolean => {
  const required = schema["required"];
  if (
    isUnknownArray(required) &&
    !required.every(
      (name) => typeof name !== "string" || Object.hasOwn(value, name),
    )
  ) {
    return false;
  }
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
  return Object.entries(value).every(([key, entry]) =>
    Object.hasOwn(properties, key)
      ? shapeTakes(properties[key], entry)
      : extraFieldTakes(schema, key, entry),
  );
};

/**
 * A union node declares nothing itself: its members do. Without reading them,
 * an optional null inside a discriminated member (an array of `mode` variants)
 * reached validation and was refused. Of the members no discriminator rules
 * out, those whose shape takes the value are the ones it was written for; a
 * member it cannot fit must not keep a null the fitting one refuses. When
 * none fits (a lenient value, coerced later), every such member still counts.
 */
const matchedBranches = new WeakMap<
  Record<string, unknown>,
  WeakMap<Record<string, unknown>, Record<string, unknown>[]>
>();

const matchingUnionBranches = (
  schema: Record<string, unknown>,
  value: Record<string, unknown>,
): Record<string, unknown>[] => {
  const bySchema =
    matchedBranches.get(schema) ??
    new WeakMap<Record<string, unknown>, Record<string, unknown>[]>();
  matchedBranches.set(schema, bySchema);
  const known = bySchema.get(value);
  if (known !== undefined) {
    return known;
  }
  const matching: Record<string, unknown>[] = [];
  for (const keyword of UNION_KEYWORDS) {
    const branches = schema[keyword];
    if (!isUnknownArray(branches)) {
      continue;
    }
    for (const branch of branches) {
      if (isRecord(branch) && branchCouldMatch(branch, value)) {
        matching.push(branch);
      }
    }
  }
  const fitting = matching.filter((branch) => shapeTakes(branch, value));
  const matched = fitting.length > 0 ? fitting : matching;
  bySchema.set(value, matched);
  return matched;
};

const requiredNamesOf = (
  schema: Record<string, unknown>,
  value: Record<string, unknown>,
): Set<unknown> => {
  const required = schema["required"];
  const names = new Set(isUnknownArray(required) ? required : []);
  for (const branch of matchingUnionBranches(schema, value)) {
    for (const name of requiredNamesOf(branch, value)) {
      names.add(name);
    }
  }
  return names;
};

/** The schemas a node itself, not its union branches, gives `key`. */
const ownChildSchemas = (
  schema: Record<string, unknown>,
  key: string,
): unknown[] => {
  const children: unknown[] = [];
  const properties = schema["properties"];
  if (isRecord(properties) && Object.hasOwn(properties, key)) {
    children.push(properties[key]);
  }
  const patternProperties = schema["patternProperties"];
  if (isRecord(patternProperties)) {
    for (const [pattern, childSchema] of Object.entries(patternProperties)) {
      if (matchesPattern(pattern, key) === true) {
        children.push(childSchema);
      }
    }
  }
  return children;
};

const objectChildSchemas = (
  schema: Record<string, unknown>,
  key: string,
  value: Record<string, unknown>,
): unknown[] => {
  const children: unknown[] = [];
  for (const branch of matchingUnionBranches(schema, value)) {
    for (const child of objectChildSchemas(branch, key, value)) {
      children.push(child);
    }
  }
  for (const child of ownChildSchemas(schema, key)) {
    children.push(child);
  }
  const additionalProperties = schema["additionalProperties"];
  if (children.length === 0 && isRecord(additionalProperties)) {
    children.push(additionalProperties);
  }
  return children;
};

/** Whether `value` is a placeholder `schema` rejects, standing for "not set". */
type AbsentPlaceholderTest = (value: unknown, schema: unknown) => boolean;

type PlaceholderSite = {
  entry: unknown;
  isAbsent: AbsentPlaceholderTest;
  key: string;
  value: Record<string, unknown>;
};

/**
 * Whether the node refuses `entry` at `key`. Every schema the node itself
 * gives the key applies, so one refusing it is enough; union branches are
 * alternatives, so every branch that declares the key must refuse it, or a
 * value valid under one branch would lose a field another branch refuses.
 */
const refusesPlaceholder = (
  schema: Record<string, unknown>,
  site: PlaceholderSite,
): boolean => {
  const { entry, isAbsent, key, value } = site;
  const branches = matchingUnionBranches(schema, value).filter(
    (branch) => objectChildSchemas(branch, key, value).length > 0,
  );
  const own = ownChildSchemas(schema, key);
  const additionalProperties = schema["additionalProperties"];
  if (
    own.length === 0 &&
    branches.length === 0 &&
    isRecord(additionalProperties)
  ) {
    own.push(additionalProperties);
  }
  if (own.some((childSchema) => isAbsent(entry, childSchema))) {
    return true;
  }
  return (
    branches.length > 0 &&
    branches.every((branch) => refusesPlaceholder(branch, site))
  );
};

/** The item schemas a union node's array members, nested ones too, declare. */
const unionItemSchemas = (
  schema: Record<string, unknown>,
  value: readonly unknown[],
): unknown[] => {
  const members = UNION_KEYWORDS.flatMap((keyword) => {
    const branches = schema[keyword];
    return (isUnknownArray(branches) ? branches : []).filter(isRecord);
  });
  // Only a member that takes the array (its length, its items' shape) is one
  // it was written for; when none does, every member still counts.
  const fitting = members.filter((member) => shapeTakes(member, value));
  return (fitting.length > 0 ? fitting : members).flatMap((member) =>
    member["items"] === undefined
      ? unionItemSchemas(member, value)
      : [member["items"]],
  );
};

const omitAbsentPlaceholders = (
  schema: unknown,
  value: unknown,
  isAbsent: AbsentPlaceholderTest,
): unknown => {
  if (!isRecord(schema)) {
    return value;
  }
  const items = schema["items"];
  if (items !== undefined && isUnknownArray(value)) {
    return value.map((entry) => omitAbsentPlaceholders(items, entry, isAbsent));
  }
  // An array under a union node is declared by its array members, whose item
  // schemas are alternatives too: read one after another, a member refusing
  // a null would drop it where a sibling member declares it.
  if (isUnknownArray(value)) {
    const itemSchemas = unionItemSchemas(schema, value);
    if (itemSchemas.length === 0) {
      return value;
    }
    const itemSchema =
      itemSchemas.length === 1 ? itemSchemas[0] : { anyOf: itemSchemas };
    return value.map((entry) =>
      omitAbsentPlaceholders(itemSchema, entry, isAbsent),
    );
  }
  if (!isRecord(value)) {
    return value;
  }
  const requiredNames = requiredNamesOf(schema, value);
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => {
      const childSchemas = objectChildSchemas(schema, key, value);
      if (childSchemas.length === 0) {
        return [[key, entry] as const];
      }
      if (
        !requiredNames.has(key) &&
        refusesPlaceholder(schema, { entry, isAbsent, key, value })
      ) {
        return [];
      }
      let current = entry;
      for (const childSchema of childSchemas) {
        current = omitAbsentPlaceholders(childSchema, current, isAbsent);
      }
      return [[key, current] as const];
    }),
  );
};

const isRejectedNull: AbsentPlaceholderTest = (value, schema) =>
  value === null && !admitsNull(schema);

/**
 * JSON Schema string formats that no empty string satisfies. An unlisted
 * format is an annotation a validator may ignore, so it decides nothing.
 */
const EMPTY_REJECTING_FORMATS: ReadonlySet<string> = new Set([
  "date",
  "date-time",
  "time",
  "duration",
  "email",
  "hostname",
  "ipv4",
  "ipv6",
  "uri",
  "uuid",
]);

/**
 * Whether a schema refuses the empty string: a declared type other than
 * string, a string with a minimum length, a format "" cannot satisfy or a
 * pattern "" does not match, or an enum or constant without "". A union
 * refuses it only when every branch does. A schema that declares no type
 * accepts it.
 */
const rejectsEmptyString = (schema: unknown): boolean => {
  if (!isRecord(schema)) {
    return false;
  }
  for (const keyword of UNION_KEYWORDS) {
    const branches = schema[keyword];
    if (isUnknownArray(branches) && branches.length > 0) {
      return branches.every(rejectsEmptyString);
    }
  }
  const enumValues = schema["enum"];
  if (isUnknownArray(enumValues)) {
    return !enumValues.includes("");
  }
  if ("const" in schema) {
    return schema["const"] !== "";
  }
  const type = schema["type"];
  if (type === undefined) {
    return false;
  }
  const isString =
    type === "string" || (isUnknownArray(type) && type.includes("string"));
  // A declared type that is not a string refuses any string.
  if (!isString) {
    return true;
  }
  const minLength = schema["minLength"];
  if (typeof minLength === "number" && minLength > 0) {
    return true;
  }
  const format = schema["format"];
  if (typeof format === "string" && EMPTY_REJECTING_FORMATS.has(format)) {
    return true;
  }
  const pattern = schema["pattern"];
  return typeof pattern === "string" && matchesPattern(pattern, "") === false;
};

const isRejectedPlaceholder: AbsentPlaceholderTest = (value, schema) =>
  isRejectedNull(value, schema) || (value === "" && rejectsEmptyString(schema));

/**
 * Apply the common optional-null rule before any agent-value coercion. The
 * decision comes from the same schema validation will use: nullable values keep
 * null, required values still fail, and optional non-null values read null as
 * omission at every declared object level.
 */
export const withNullOptionalsOmitted = (
  schema: unknown,
  value: unknown,
): unknown => omitAbsentPlaceholders(schema, value, isRejectedNull);

/**
 * The same rule for a model's tool input, which also fills an optional string
 * it is not setting with "": that reads as omitted too, but only where the
 * property's own schema refuses "". Where "" is a value the property
 * accepts, it stays exactly as sent. This is the placeholder rule the MCP
 * input schemas apply (`nullAsAbsent`), read off JSON Schema.
 */
export const withModelPlaceholdersOmitted = (
  schema: unknown,
  value: unknown,
): unknown => omitAbsentPlaceholders(schema, value, isRejectedPlaceholder);

const NULL_SCHEMA = { type: "null" } as const;

/** Keywords past which a node is more than a bare `type`. */
const BEYOND_TYPE_KEYWORDS = [
  "anyOf",
  "oneOf",
  "allOf",
  "enum",
  "const",
  "$ref",
] as const;

/** `schema`, also admitting `null`. */
const admittingNull = (schema: unknown): unknown => {
  if (!isRecord(schema) || admitsNull(schema)) {
    return schema;
  }
  const type = schema["type"];
  if (BEYOND_TYPE_KEYWORDS.every((keyword) => !(keyword in schema))) {
    if (typeof type === "string") {
      return { ...schema, type: [type, "null"] };
    }
    if (isUnknownArray(type)) {
      return { ...schema, type: [...type, "null"] };
    }
  }
  return { anyOf: [schema, NULL_SCHEMA] };
};

/** The names a node requires, its union branches' included. */
const requiredAnywhere = (schema: Record<string, unknown>): Set<unknown> => {
  const required = schema["required"];
  const names = new Set<unknown>(isUnknownArray(required) ? required : []);
  for (const keyword of UNION_KEYWORDS) {
    const branches = schema[keyword];
    if (!isUnknownArray(branches)) {
      continue;
    }
    for (const branch of branches) {
      if (isRecord(branch)) {
        for (const name of requiredAnywhere(branch)) {
          names.add(name);
        }
      }
    }
  }
  return names;
};

const mapEntries = (
  record: Record<string, unknown>,
  map: (name: string, entry: unknown) => unknown,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record).map(([name, entry]) => [name, map(name, entry)]),
  );

const NO_NAMES: ReadonlySet<unknown> = new Set();

/** A union branch's object is read with its parent's required names too. */
const widenOptionals = (
  schema: unknown,
  inheritedRequired: ReadonlySet<unknown>,
): unknown => {
  if (!isRecord(schema)) {
    return schema;
  }
  const required = requiredAnywhere(schema);
  for (const name of inheritedRequired) {
    required.add(name);
  }
  const properties = schema["properties"];
  const patternProperties = schema["patternProperties"];
  return {
    ...schema,
    ...(isRecord(properties)
      ? {
          properties: mapEntries(properties, (name, property) => {
            const inner = widenOptionals(property, NO_NAMES);
            return required.has(name) ? inner : admittingNull(inner);
          }),
        }
      : {}),
    ...(isRecord(patternProperties)
      ? {
          patternProperties: mapEntries(patternProperties, (_name, entry) =>
            widenOptionals(entry, NO_NAMES),
          ),
        }
      : {}),
    ...Object.fromEntries(
      (["additionalProperties", "items"] as const).flatMap((keyword) => {
        const child = schema[keyword];
        return isRecord(child)
          ? [[keyword, widenOptionals(child, NO_NAMES)] as const]
          : [];
      }),
    ),
    ...Object.fromEntries(
      UNION_KEYWORDS.flatMap((keyword) => {
        const branches = schema[keyword];
        return isUnknownArray(branches)
          ? [
              [
                keyword,
                branches.map((branch) => widenOptionals(branch, required)),
              ] as const,
            ]
          : [];
      }),
    ),
  };
};

/**
 * `schema` with every optional property also admitting `null`, at every level
 * `withModelPlaceholdersOmitted` reads: the spelling a model can use for "not
 * set" on a route that treats every declared field as one to fill. Read
 * against the original schema, `withModelPlaceholdersOmitted` drops exactly
 * those nulls again, so the input a tool receives keeps its declared shape.
 */
export const withOptionalsNullable = (schema: unknown): unknown =>
  widenOptionals(schema, NO_NAMES);
