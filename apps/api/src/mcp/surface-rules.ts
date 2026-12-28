import { stableStringify } from "@stll/stable-stringify";

import { toJsonValue } from "@/api/lib/json-value";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

/**
 * The rules of the tool surface, as functions over a listing. The census in
 * `surface-consistency.test.ts` runs each one over the tools a client is
 * sent; `surface-rules.test.ts` runs each one over a tool that breaks it, so
 * a rule that stops finding anything is noticed.
 *
 * A rule answers with the paths that break it, spelled `tool.outer.inner`.
 */

/** A tool as `tools/list` states it. */
export type SurfaceTool = {
  name: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
};

export type SchemaProperty = {
  /** `tool.outer.inner`, array items and union branches sharing the path. */
  path: string;
  name: string;
  /** 0 for a tool's own arguments or its payload's own keys. */
  depth: number;
  schema: unknown;
  /** Where a `#/…` reference in `schema` is looked up, nearest first. */
  documents: readonly unknown[];
  /** Every property of the one object that declares this one, by its name. */
  beside: Readonly<Record<string, unknown>>;
};

const SCHEMA_BRANCH_KEYWORDS = ["allOf", "anyOf", "oneOf"] as const;

/**
 * One JSON value's identity: two values are the same value when they read
 * alike with each object's keys in one order, whatever order they were
 * written in. An array's order is its own.
 */
const jsonIdentity = (value: unknown): string =>
  stableStringify(toJsonValue(value));

/**
 * What reading a schema found: every property it declares, and every place
 * the reading could not see into. A rule only holds over what it can read,
 * so a place it cannot read is a finding of its own rather than a pass: a
 * key moved behind an open object or a dangling reference would otherwise
 * leave every naming rule without anything to refuse.
 */
export type SchemaInspection = {
  properties: SchemaProperty[];
  /** `path (why nothing below it can be read)`. */
  blind: string[];
};

/** How a place that takes undeclared keys ends. */
export const OPEN_OBJECT = " (open object)";

const listAt = (schema: Record<string, unknown>, keyword: string) => {
  const value: unknown = schema[keyword];
  return isUnknownArray(value) ? value : [];
};

const typesOf = (schema: Record<string, unknown>): readonly unknown[] => {
  const type: unknown = schema["type"];
  if (isUnknownArray(type)) {
    return type;
  }
  return type === undefined ? [] : [type];
};

/** The schema a local reference names in one of the documents it may sit in. */
const resolveReference = (
  reference: string,
  documents: readonly unknown[],
): unknown => {
  if (!reference.startsWith("#/")) {
    return undefined;
  }
  const segments = reference
    .slice(2)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  for (const document of documents) {
    let target: unknown = document;
    for (const segment of segments) {
      target = isRecord(target) ? target[segment] : undefined;
    }
    if (target !== undefined) {
      return target;
    }
  }
  return undefined;
};

const inspect = (
  schema: unknown,
  at: { path: string; depth: number },
  context: {
    /** Where a `#/…` reference is looked up, nearest document first. */
    documents: readonly unknown[];
    /** Referenced schemas being read, so a recursive one is read once. */
    open: ReadonlySet<unknown>;
    found: Reading;
  },
): void => {
  const { path } = at;
  const { found } = context;
  if (!isRecord(schema)) {
    found.blind.push(`${path} (no schema)`);
    return;
  }
  const reference: unknown = schema["$ref"];
  if (typeof reference === "string") {
    const target = resolveReference(reference, context.documents);
    if (target === undefined) {
      found.blind.push(`${path} (unresolved ${reference})`);
    } else if (!context.open.has(target)) {
      inspect(target, at, {
        ...context,
        open: new Set([...context.open, target]),
      });
    }
    // What stands beside a reference applies with it: the keys it names are
    // read, and any other schema there is a place this reading cannot see.
    readProperties(schema["properties"], at, context);
    for (const keyword of Object.keys(schema)) {
      if (!READ_BESIDE_A_REFERENCE.has(keyword) && !keyword.startsWith("x-")) {
        found.blind.push(`${path} (unread ${keyword} beside $ref)`);
      }
    }
    return;
  }
  const properties: unknown = schema["properties"];
  readProperties(properties, at, context);
  // A map's values, an array's items and a union's branches share the path
  // of what holds them.
  const patterned: unknown = schema["patternProperties"];
  const values = [
    ...(isRecord(patterned) ? Object.values(patterned) : []),
    ...(isRecord(schema["additionalProperties"])
      ? [schema["additionalProperties"]]
      : []),
    ...(isRecord(schema["items"]) ? [schema["items"]] : []),
    ...listAt(schema, "prefixItems"),
  ];
  const dependent: unknown = schema["dependentSchemas"];
  const branches = [
    ...SCHEMA_BRANCH_KEYWORDS.flatMap((keyword) => listAt(schema, keyword)),
    // A schema that applies under a condition still names the keys it
    // names, so it is read where it stands.
    ...CONDITIONAL_KEYWORDS.flatMap((keyword) =>
      keyword in schema ? [schema[keyword]] : [],
    ),
    ...(isRecord(dependent) ? Object.values(dependent) : []),
  ];
  const openAlternative = readNested(schema, [...values, ...branches], {
    at,
    context,
  });
  // A keyword that holds a schema this reading does not follow.
  for (const keyword of UNREAD_SCHEMA_KEYWORDS) {
    if (keyword in schema) {
      found.blind.push(`${path} (unread ${keyword})`);
    }
  }

  const types = typesOf(schema);
  const isObject = types.includes("object") || isRecord(properties);
  const isArray = types.includes("array");
  // Whatever key an object does not refuse is a key it takes, named or not:
  // one declared key does not make the rest readable.
  if (
    isObject &&
    !refusesOtherKeys(schema, context.documents, REFERENCE_HOPS)
  ) {
    found.blind.push(`${path}${OPEN_OBJECT}`);
    // An object whose only opening is an alternative of its union takes the
    // keys that alternative takes: it is the alternative counted above, not
    // another open object. A map of its own opens it in its own right.
    if (
      "additionalProperties" in schema ||
      namesAPattern(schema) ||
      !openAlternative
    ) {
      found.openObjects.push({ place: withoutRepeatedLevels(path), schema });
    }
  }
  // Likewise the items past the ones an array spells out.
  const rest: unknown = schema["items"];
  if (isArray && !isRecord(rest) && rest !== false) {
    found.blind.push(`${path} (array of anything)`);
  }
  if (
    types.length === 0 &&
    !isObject &&
    branches.length === 0 &&
    !("enum" in schema) &&
    !("const" in schema)
  ) {
    found.blind.push(`${path} (any value)`);
  }
};

/**
 * Reads what a schema holds at its own place, and says whether an
 * alternative of its union was met there as an open object.
 */
const readNested = (
  schema: Record<string, unknown>,
  nested: readonly unknown[],
  {
    at,
    context,
  }: {
    at: { path: string; depth: number };
    context: Parameters<typeof inspect>[2];
  },
): boolean => {
  const alternatives = new Set([
    ...listAt(schema, "anyOf"),
    ...listAt(schema, "oneOf"),
  ]);
  const place = withoutRepeatedLevels(at.path);
  const { openObjects } = context.found;
  let openAlternative = false;
  for (const held of nested) {
    const counted = openObjects.length;
    inspect(held, at, context);
    openAlternative ||=
      alternatives.has(held) &&
      openObjects.slice(counted).some((open) => open.place === place);
  }
  return openAlternative;
};

/** Whether a pattern map names a pattern; one that names none matches no key. */
const namesAPattern = (schema: Record<string, unknown>): boolean => {
  const patterned: unknown = schema["patternProperties"];
  return isRecord(patterned)
    ? Object.keys(patterned).length > 0
    : patterned !== undefined;
};

/** Each property an object names, read at the depth below the object. */
const readProperties = (
  properties: unknown,
  { path, depth }: { path: string; depth: number },
  context: Parameters<typeof inspect>[2],
): void => {
  if (!isRecord(properties)) {
    return;
  }
  for (const [name, property] of Object.entries(properties)) {
    const propertyPath = `${path}.${name}`;
    context.found.properties.push({
      path: propertyPath,
      name,
      depth,
      schema: property,
      documents: context.documents,
      beside: properties,
    });
    inspect(property, { path: propertyPath, depth: depth + 1 }, context);
  }
};

/**
 * What may stand beside a `$ref` and be read: the reference, the properties
 * read above, a `format` the date rules read with the reference, and words
 * about the place that hold no schema. Extension
 * keywords (`x-…`) are metadata too.
 */
const READ_BESIDE_A_REFERENCE: ReadonlySet<string> = new Set([
  "$ref",
  "properties",
  "format",
  "$comment",
  "$defs",
  "$id",
  "$schema",
  "default",
  "definitions",
  "deprecated",
  "description",
  "examples",
  "readOnly",
  "title",
  "writeOnly",
]);

const CONDITIONAL_KEYWORDS = ["if", "then", "else", "not", "contains"] as const;

const UNREAD_SCHEMA_KEYWORDS = [
  "$dynamicRef",
  "$recursiveRef",
  "additionalItems",
  // Names keys by string alone, and its older spelling may hold schemas.
  "dependencies",
  "dependentRequired",
  "propertyNames",
  "unevaluatedItems",
  "unevaluatedProperties",
] as const;

/** How many references in a row are followed before one is called dangling. */
const REFERENCE_HOPS = 32;

/**
 * Whether an object takes only the keys it declares. It does when it says
 * so itself and matches no key by pattern, or when it is one of several
 * alternatives that each say so.
 */
const refusesOtherKeys = (
  schema: unknown,
  documents: readonly unknown[],
  hops: number,
): boolean => {
  if (!isRecord(schema) || hops === 0) {
    return false;
  }
  const reference: unknown = schema["$ref"];
  if (typeof reference === "string") {
    return refusesOtherKeys(
      resolveReference(reference, documents),
      documents,
      hops - 1,
    );
  }
  if (namesAPattern(schema)) {
    return false;
  }
  if (schema["additionalProperties"] === false) {
    return true;
  }
  if ("additionalProperties" in schema) {
    return false;
  }
  const alternatives = [...listAt(schema, "anyOf"), ...listAt(schema, "oneOf")];
  const refuses = (nested: unknown): boolean =>
    refusesOtherKeys(nested, documents, hops - 1);
  return (
    (alternatives.length > 0 && alternatives.every(refuses)) ||
    listAt(schema, "allOf").some(refuses)
  );
};

/**
 * Reads one schema. `documents` are where its `#/…` references resolve, the
 * schema itself first.
 */
export const inspectSchema = (
  schema: unknown,
  path: string,
  documents: readonly unknown[] = [],
): SchemaInspection => unique(readSchema(schema, path, documents));

/**
 * A reading as it was made: each place it could not see into once per
 * sighting, and each object that takes undeclared keys with where it was
 * met.
 */
type Reading = SchemaInspection & {
  openObjects: { place: string; schema: object }[];
};

const readSchema = (
  schema: unknown,
  path: string,
  documents: readonly unknown[],
): Reading => {
  const found: Reading = { properties: [], blind: [], openObjects: [] };
  inspect(
    schema,
    { path, depth: 0 },
    { documents: [schema, ...documents], open: new Set(), found },
  );
  return found;
};

/** A reading with each place it could not see into named once. */
const unique = ({ properties, blind }: SchemaInspection): SchemaInspection => ({
  properties,
  blind: uniqueSorted(blind.map(withoutRepeatedLevels)),
});

/**
 * A tree written out level by level (`children.children.children`) is one
 * place seen at every depth it was written to, so it is reported once.
 */
const withoutRepeatedLevels = (place: string): string => {
  const [path = "", ...why] = place.split(" ");
  const levels = path
    .split(".")
    .filter((level, index, all) => level !== all[index - 1]);
  return [levels.join("."), ...why].join(" ");
};

/** One side of a listing, read tool by tool. */
export const inspectSurface = (
  tools: readonly SurfaceTool[],
  side: "inputSchema" | "outputSchema",
): SchemaInspection => {
  const parts = tools.map((tool) => inspectSchema(tool[side], tool.name));
  return {
    properties: parts.flatMap(({ properties }) => properties),
    blind: uniqueSorted(parts.flatMap(({ blind }) => blind)),
  };
};

/** Every property one side of a listing declares. */
export const surfaceProperties = (
  tools: readonly SurfaceTool[],
  side: "inputSchema" | "outputSchema",
): SchemaProperty[] => inspectSurface(tools, side).properties;

export const uniqueSorted = (values: readonly string[]): string[] =>
  [...new Set(values)].toSorted();

// --- tool names ----------------------------------------------------------

/**
 * Words that name where data comes from rather than what it is: a register,
 * a gazette, a publisher. A tool is named for the thing it returns, so the
 * same tool can read a second source without a second name.
 */
const SOURCE_NAME_WORDS: ReadonlySet<string> = new Set([
  "ares",
  "boe",
  "borme",
  "eurlex",
  "infosoud",
  "isir",
  "spis",
]);

const TOOL_NAME = /^[a-z]+(?:_[a-z]+)+$/u;

/**
 * Tool names that are not a listed verb followed by what it acts on, or that
 * carry a source's name, each with what is wrong. `verbs` is the surface's
 * verb vocabulary: a caller picks a tool by its verb, so a new tool takes the
 * verb the surface already uses for that act instead of a synonym (`list`,
 * not `browse`; `delete`, not `drop`).
 */
export const toolNameGaps = (
  names: readonly string[],
  verbs: Readonly<Record<string, unknown>>,
): string[] =>
  uniqueSorted(names).flatMap((name) => {
    const words = name.split("_");
    const [verb = ""] = words;
    if (!TOOL_NAME.test(name)) {
      return [`${name} (a name is a verb and what it acts on: verb_noun)`];
    }
    if (!Object.hasOwn(verbs, verb)) {
      return [`${name} (${verb} is not a verb this surface uses)`];
    }
    const source = words.find((word) => SOURCE_NAME_WORDS.has(word));
    return source === undefined
      ? []
      : [`${name} (${source} names a source, not what the tool returns)`];
  });

// --- filters and paging --------------------------------------------------

/**
 * Names an input may not carry, with the name the surface settled on. A
 * caller that learned `query` on one search sends `query` to the next, and it
 * does so inside a nested filter as readily as at the top of the arguments.
 */
const SUPERSEDED_INPUT_NAMES: ReadonlyMap<string, string> = new Map([
  ["q", "query"],
  ["search", "query"],
  ["term", "query"],
  ["keyword", "query"],
  ["from", "date_from"],
  ["to", "date_to"],
  ["since", "date_from"],
  ["until", "date_to"],
  ["start_date", "date_from"],
  ["end_date", "date_to"],
  ["country_code", "country"],
  ["nation", "country"],
  ["lang", "language"],
  ["locale_code", "language"],
  ["page_size", "limit"],
  ["per_page", "limit"],
  ["max_results", "limit"],
  ["offset", "cursor"],
  ["page_token", "cursor"],
  ["next_cursor", "cursor"],
  ["resume_after", "<stream>_cursor"],
  ["entity_id", "document_id"],
  // One opaque cursor pages every listing, and a country names a legal
  // system; the stated exceptions say what theirs is instead.
  ["page", "cursor"],
  ["jurisdiction", "country"],
]);

/**
 * Inputs that carry a replaced name, at any depth, each with the name to use.
 * `exceptions` are the stated paths that keep theirs.
 */
export const supersededInputs = (
  inputs: readonly SchemaProperty[],
  exceptions: Readonly<Record<string, unknown>>,
): string[] =>
  uniqueSorted(
    inputs.flatMap(({ name, path }) => {
      // A name the map lacks is already the settled one.
      const settled = SUPERSEDED_INPUT_NAMES.get(name);
      return settled === undefined || Object.hasOwn(exceptions, path)
        ? []
        : [`${path} (use ${settled})`];
    }),
  );

// --- dates ---------------------------------------------------------------

const DATE_NAME = /^(?:date|as_of)$|^date_(?:from|to|worked|of_birth)$|_date$/u;

/**
 * The schemas that all hold for a value: the schema and every member of its
 * `allOf`, each reference followed. What stands beside a reference holds
 * with what it points at, so both are members.
 */
const membersOf = (
  schema: unknown,
  documents: readonly unknown[],
  hops = REFERENCE_HOPS,
): Record<string, unknown>[] => {
  if (!isRecord(schema) || hops === 0) {
    return [];
  }
  const reference: unknown = schema["$ref"];
  if (typeof reference === "string") {
    const beside = Object.fromEntries(
      Object.entries(schema).filter(([keyword]) => keyword !== "$ref"),
    );
    const target = resolveReference(reference, documents);
    // A reference that dangles holds nothing this can read.
    return target === undefined
      ? []
      : [
          ...membersOf(target, documents, hops - 1),
          ...membersOf(beside, documents, hops - 1),
        ];
  }
  return [
    schema,
    ...listAt(schema, "allOf").flatMap((member) =>
      membersOf(member, documents, hops - 1),
    ),
  ];
};

const isNullBranch = (
  schema: unknown,
  documents: readonly unknown[],
): boolean =>
  membersOf(schema, documents).some((member) => member["type"] === "null");

/**
 * Whether every value the schema admits, `null` aside, is an ISO calendar
 * date. A `format` holds only strings to it, so the schema also admits
 * nothing but strings. One alternative that takes any string admits any
 * string, so each alternative of a union has to enforce the format itself;
 * an intersection enforces it when its members do together.
 */
const declaresCalendarDate = (
  schema: unknown,
  documents: readonly unknown[],
  hops = REFERENCE_HOPS,
): boolean => {
  if (hops === 0) {
    return false;
  }
  const members = membersOf(schema, documents);
  const onlyStrings = members.some((member) => {
    const types = typesOf(member).filter((type) => type !== "null");
    return types.length > 0 && types.every((type) => type === "string");
  });
  if (onlyStrings && members.some((member) => member["format"] === "date")) {
    return true;
  }
  return members.some((member) =>
    (["anyOf", "oneOf"] as const).some((keyword) => {
      const alternatives = listAt(member, keyword).filter(
        (branch) => !isNullBranch(branch, documents),
      );
      return (
        alternatives.length > 0 &&
        alternatives.every((alternative) =>
          declaresCalendarDate(alternative, documents, hops - 1),
        )
      );
    }),
  );
};

/**
 * What the vocabulary says about date names: the names that are dates, each
 * a whole name or `*` and the end every such name shares (`*_from`), and the
 * inputs, by path, whose name means something else there.
 */
export type DateVocabulary = {
  dateNames: Readonly<Record<string, string>>;
  semanticNames: Readonly<Record<string, string>>;
};

const hasDateName = (name: string, dateNames: Iterable<string>): boolean =>
  [...dateNames].some((pattern) =>
    pattern.startsWith("*")
      ? name.length > pattern.length - 1 && name.endsWith(pattern.slice(1))
      : name === pattern,
  );

/**
 * Whether a schema says, in itself or any alternative, that it holds a day
 * or a moment: such an input is a date whatever it is named.
 */
const shapedLikeADate = (
  schema: unknown,
  documents: readonly unknown[],
  hops = REFERENCE_HOPS,
): boolean =>
  hops > 0 &&
  membersOf(schema, documents).some(
    (member) =>
      member["format"] === "date" ||
      member["format"] === "date-time" ||
      (["anyOf", "oneOf"] as const).some((keyword) =>
        listAt(member, keyword).some((alternative) =>
          shapedLikeADate(alternative, documents, hops - 1),
        ),
      ),
  );

/**
 * Inputs that read as a date, by their name, a name the vocabulary states
 * is a date, or a schema shaped like one, and that admit something other
 * than an ISO calendar date.
 */
export const nonCalendarDateInputs = (
  inputs: readonly SchemaProperty[],
  { dateNames, semanticNames }: DateVocabulary,
): string[] =>
  uniqueSorted(
    inputs
      .filter(
        ({ path, name, schema, documents }) =>
          ((!Object.hasOwn(semanticNames, path) &&
            (DATE_NAME.test(name) ||
              hasDateName(name, Object.keys(dateNames)))) ||
            shapedLikeADate(schema, documents)) &&
          !declaresCalendarDate(schema, documents),
      )
      .map(({ path }) => path),
  );

const NON_ISO_DATE_FORMAT = /YYYYMMDD|DD\.MM\.YYYY|MM\/DD\/YYYY/u;

/** Inputs whose description asks for a date in a format other than ISO. */
export const nonIsoDateDescriptions = (
  inputs: readonly SchemaProperty[],
): string[] =>
  uniqueSorted(
    inputs
      .filter(
        ({ schema }) =>
          isRecord(schema) &&
          typeof schema["description"] === "string" &&
          NON_ISO_DATE_FORMAT.test(schema["description"]),
      )
      .map(({ path }) => path),
  );

// --- cursors -------------------------------------------------------------

/** An approval token is a person's consent, not the next page. */
const NON_PAGING_TOKENS: ReadonlySet<string> = new Set(["approval_token"]);

const INPUT_CURSOR_NAME = /^(?:[a-z]+_)*cursor$/u;
const OUTPUT_CURSOR_NAME = /^next(?:[A-Z][a-z]+)*Cursor$/u;

/**
 * Paging inputs that are not `cursor` or `<stream>_cursor`. One rule is
 * stated at connect time, so every tool continues the same way.
 */
export const misnamedPagingInputs = (
  inputs: readonly SchemaProperty[],
): string[] =>
  uniqueSorted(
    inputs
      .filter(
        ({ name }) =>
          /cursor|token$/iu.test(name) &&
          !NON_PAGING_TOKENS.has(name) &&
          !INPUT_CURSOR_NAME.test(name),
      )
      .map(({ path }) => path),
  );

/**
 * Paging outputs that are not `nextCursor` or `next<Stream>Cursor`. The
 * caller passes one back as `cursor` or `<stream>_cursor`, and the pairing
 * only works when both names follow the rule. `isEchoedInput` says which
 * paths are another call's input and so keep input names.
 */
export const misnamedPagingOutputs = (
  outputs: readonly SchemaProperty[],
  isEchoedInput: (path: string) => boolean,
): string[] =>
  uniqueSorted(
    outputs
      .filter(
        ({ name, path }) =>
          /cursor/iu.test(name) &&
          !OUTPUT_CURSOR_NAME.test(name) &&
          !isEchoedInput(path),
      )
      .map(({ path }) => path),
  );

// --- output ids ----------------------------------------------------------

/**
 * A camelCase id key: `matterId`, `decisionIds`. A bare `id` is the record's
 * own, read off the record that carries it.
 */
const OUTPUT_ID_NAME = /[a-z]Ids?$/u;

const snakeCaseOf = (name: string): string =>
  name.replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);

/**
 * Ids of records a workspace owns. A tool that only reads public law hands
 * none of them out, so one of these names on its payload is a second meaning
 * for a name the caller already passes elsewhere.
 */
const WORKSPACE_RECORD_ID_NAMES: ReadonlySet<string> = new Set([
  "category_id",
  "clause_id",
  "contact_id",
  "document_id",
  "list_id",
  "matter_id",
  "playbook_id",
  "property_id",
  "task_id",
  "template_id",
  "time_entry_id",
  "user_id",
  "version_id",
]);

/**
 * The one value `key` names on every object that declares `path`. A path is
 * shared by the branches of a union, so a branch that leaves the key out or
 * open, or names something else, leaves no value for any of them.
 */
const valueNamedBeside = (
  outputs: readonly SchemaProperty[],
  path: string,
  key: string,
): string | undefined => {
  const named = outputs
    .filter((output) => output.path === path)
    .map(({ beside }) => {
      const schema = beside[key];
      const values = isRecord(schema) ? namedValues(schema) : undefined;
      return values?.length === 1 ? values[0] : undefined;
    });
  const first = named.at(0);
  return typeof first === "string" && named.every((value) => value === first)
    ? first
    : undefined;
};

/**
 * The calls a payload hands back and names itself: `arguments` beside a `tool`
 * of one value are what that tool takes, so nobody has to list them.
 */
export const callsAnOutputNames = (
  outputs: readonly SchemaProperty[],
): Readonly<Record<string, EchoedSubtree>> =>
  Object.fromEntries(
    outputs.flatMap(({ name, path }) => {
      if (name !== "arguments") {
        return [];
      }
      const tool = valueNamedBeside(outputs, path, "tool");
      return tool === undefined
        ? []
        : [[path, { tool, looserThanInput: [] }] as const];
    }),
  );

/**
 * Places of an echoed call that the receiving call names the same way. A tool
 * leaves a capability's own input open, so inside one the capability's inputs
 * decide: `<echo>.input.params.x` is taken when the one capability the echo
 * names takes `params.x`. An echo that does not say which proves nothing.
 */
export const idsAnEchoedCallTakes = ({
  capabilityInputs,
  echoes,
  inputs,
  outputs,
}: {
  capabilityInputs: readonly SchemaProperty[];
  echoes: Readonly<Record<string, Pick<EchoedSubtree, "at" | "tool">>>;
  inputs: readonly SchemaProperty[];
  outputs: readonly SchemaProperty[];
}): ReadonlySet<string> => {
  const takenByTool = new Set(inputs.map(({ path }) => path));
  const takenByCapability = new Set(capabilityInputs.map(({ path }) => path));
  return new Set(
    Object.entries(echoes).flatMap(([echo, { at, tool }]) => {
      const receiver = at === undefined ? tool : `${tool}.${at}`;
      const capability = takenByTool.has(`${receiver}.capability`)
        ? valueNamedBeside(outputs, `${echo}.input`, "capability")
        : undefined;
      return outputs.flatMap(({ path }) => {
        if (!path.startsWith(`${echo}.`)) {
          return [];
        }
        const inside = path.slice(echo.length + 1);
        const isTaken =
          takenByTool.has(`${receiver}.${inside}`) ||
          (capability !== undefined &&
            inside.startsWith("input.") &&
            takenByCapability.has(
              `${capability}.${inside.slice("input.".length)}`,
            ));
        return isTaken ? [path] : [];
      });
    }),
  );
};

/**
 * Output ids whose name is not the one the surface gave that thing. A caller
 * passes back what it was handed, so a payload names an id as the input that
 * takes it does (`matterId` for `matter_id`), or by a name of the output-only
 * list when no input takes it. Three things break that:
 *
 * - a name the inputs replaced (`entityId` for `document_id`);
 * - a name neither list holds;
 * - a workspace record's name on a tool that reads only public law.
 *
 * `takenByEchoedCall` holds the paths of `idsAnEchoedCallTakes`: an id the
 * call it is copied into takes under that very name keeps it.
 */
export const misnamedOutputIds = ({
  outputs,
  idInputNames,
  takenByEchoedCall,
  outputOnlyIdNames,
  publicReadTools,
}: {
  outputs: readonly SchemaProperty[];
  idInputNames: Readonly<Record<string, unknown>>;
  takenByEchoedCall: ReadonlySet<string>;
  outputOnlyIdNames: Readonly<Record<string, unknown>>;
  publicReadTools: ReadonlySet<string>;
}): string[] =>
  uniqueSorted(
    outputs
      .filter(({ name, path }) => {
        // A snake_case key is the casing rule's to refuse or admit.
        if (
          !OUTPUT_ID_NAME.test(name) ||
          name.includes("_") ||
          takenByEchoedCall.has(path)
        ) {
          return false;
        }
        const asInput = snakeCaseOf(name);
        if (SUPERSEDED_INPUT_NAMES.has(asInput)) {
          return true;
        }
        if (!Object.hasOwn(idInputNames, asInput)) {
          return !Object.hasOwn(outputOnlyIdNames, name);
        }
        return (
          WORKSPACE_RECORD_ID_NAMES.has(asInput) &&
          publicReadTools.has(path.slice(0, path.indexOf(".")))
        );
      })
      .map(({ path }) => path),
  );

// --- capability inputs ---------------------------------------------------

/**
 * Every input the capability catalogue describes: what `describe_capability`
 * hands a caller and `read_capability` / `write_capability` take as `input`.
 * A path is `capability.id.part.outer.inner`, the part being `params`,
 * `query` or `body`; a shared definition is read under `$defs.<name>`.
 */
export const inspectCapabilityInputs = (
  catalog: readonly unknown[],
): SchemaInspection => unique(readCapabilityInputs(catalog));

/** The catalogue's inputs as read, before each place is named once. */
const readCapabilityInputs = (catalog: readonly unknown[]): Reading => {
  const parts = catalog.flatMap((entry, index): Reading[] => {
    if (!isRecord(entry) || typeof entry["id"] !== "string") {
      return [
        {
          properties: [],
          blind: [`catalog[${String(index)}] (no entry)`],
          openObjects: [],
        },
      ];
    }
    const id = entry["id"];
    const input: unknown = entry["inputSchema"];
    if (!isRecord(input)) {
      return [
        { properties: [], blind: [`${id} (no schema)`], openObjects: [] },
      ];
    }
    // A request part is read where it is used; a shared definition is read
    // through each reference to it, from the part's own `$defs` or the
    // entry's.
    return Object.entries(input)
      .filter(([part]) => part !== "$defs")
      .map(([part, schema]) => readSchema(schema, `${id}.${part}`, [input]));
  });
  return {
    properties: parts.flatMap(({ properties }) => properties),
    blind: parts.flatMap(({ blind }) => blind),
    openObjects: parts.flatMap(({ openObjects }) => openObjects),
  };
};

/**
 * One open object as it stands at its place. A tree written out level by
 * level puts a copy of one schema at every depth, each holding the next
 * under the key that repeats the place's level; what lies under that key is
 * the same place again, so it does not tell the copies apart.
 */
const openObjectAtPlace = (place: string, schema: object): string => {
  const level = place.slice(place.lastIndexOf(".") + 1);
  const properties: unknown = Reflect.get(schema, "properties");
  return jsonIdentity(
    isRecord(properties) && Object.hasOwn(properties, level)
      ? { ...schema, properties: { ...properties, [level]: "the same place" } }
      : schema,
  );
};

/**
 * How many objects in each capability's request take keys they do not
 * declare, by capability id; a capability with none is left out. Each open
 * object counts once at each place it is met, so a second open alternative
 * at one place is one more, though the place is named once; one schema met
 * again there, by reference or as the copy of a deeper level, is not.
 */
export const openCapabilityInputObjects = (
  catalog: readonly unknown[],
): Record<string, number> =>
  Object.fromEntries(
    catalog.flatMap((entry): [string, number][] => {
      const count = new Set(
        readCapabilityInputs([entry]).openObjects.map(
          ({ place, schema }) => `${place} ${openObjectAtPlace(place, schema)}`,
        ),
      ).size;
      return isRecord(entry) && typeof entry["id"] === "string" && count > 0
        ? [[entry["id"], count]]
        : [];
    }),
  );

/** Every property the capability catalogue's inputs declare. */
export const capabilityInputProperties = (
  catalog: readonly unknown[],
): SchemaProperty[] => inspectCapabilityInputs(catalog).properties;

/**
 * Names a capability input may not carry, with the name to use. Capability
 * inputs are camelCase, and a caller that learned `query`, `dateFrom` and
 * `cursor` on one capability sends them to the next.
 */
const SUPERSEDED_CAPABILITY_INPUT_NAMES: ReadonlyMap<string, string> = new Map([
  ["q", "query"],
  ["search", "query"],
  ["searchTerm", "query"],
  ["term", "query"],
  ["keyword", "query"],
  ["from", "dateFrom"],
  ["since", "dateFrom"],
  ["startDate", "dateFrom"],
  ["to", "dateTo"],
  ["until", "dateTo"],
  ["endDate", "dateTo"],
  ["countryCode", "country"],
  ["nation", "country"],
  ["lang", "language"],
  ["localeCode", "language"],
  ["pageSize", "limit"],
  ["perPage", "limit"],
  ["maxResults", "limit"],
  ["offset", "cursor"],
  ["page", "cursor"],
  ["pageToken", "cursor"],
  ["nextCursor", "cursor"],
]);

/**
 * Capability inputs that carry a replaced name or a snake_case one, at any
 * depth, as bare paths: the gaps are compared with a stated list.
 */
export const misnamedCapabilityInputs = (
  inputs: readonly SchemaProperty[],
): string[] =>
  uniqueSorted(
    inputs
      .filter(
        ({ name }) =>
          SUPERSEDED_CAPABILITY_INPUT_NAMES.has(name) || name.includes("_"),
      )
      .map(({ path }) => path),
  );

const CAPABILITY_DATE_NAME =
  /^(?:date|asOf)$|^date(?:From|To|Worked|OfBirth)$|[a-z]Date$/u;

/**
 * Capability inputs named like a date that admit something other than an
 * ISO calendar date: the tools' date rule, read in the capabilities' casing.
 */
export const nonCalendarDateCapabilityInputs = (
  inputs: readonly SchemaProperty[],
  { dateNames, semanticNames }: DateVocabulary,
): string[] => {
  const capabilityDateNames = Object.keys(dateNames).map((pattern) =>
    pattern.replace(/_([a-z])/gu, (_match: string, letter: string) =>
      letter.toUpperCase(),
    ),
  );
  return uniqueSorted(
    inputs
      .filter(
        ({ path, name, schema, documents }) =>
          ((!Object.hasOwn(semanticNames, path) &&
            (CAPABILITY_DATE_NAME.test(name) ||
              hasDateName(name, capabilityDateNames))) ||
            shapedLikeADate(schema, documents)) &&
          !declaresCalendarDate(schema, documents),
      )
      .map(({ path }) => path),
  );
};

const NON_PAGING_CAPABILITY_TOKENS: ReadonlySet<string> = new Set([
  "approvalToken",
]);

const CAPABILITY_CURSOR_NAME = /^(?:cursor|[a-z]+(?:[A-Z][a-z]+)*Cursor)$/u;

/**
 * Capability paging inputs that are not `cursor` or `<stream>Cursor`: the
 * tools' paging rule, read in the capabilities' casing.
 */
export const misnamedCapabilityPagingInputs = (
  inputs: readonly SchemaProperty[],
): string[] =>
  uniqueSorted(
    inputs
      .filter(
        ({ name }) =>
          /cursor|token$/iu.test(name) &&
          !NON_PAGING_CAPABILITY_TOKENS.has(name) &&
          !CAPABILITY_CURSOR_NAME.test(name),
      )
      .map(({ path }) => path),
  );

// --- echoed inputs -------------------------------------------------------

/** An output subtree that is another call's input, and where it goes. */
export type EchoedSubtree = {
  /** The tool that takes the echo. */
  tool: string;
  /** The input it is passed as; absent when it is the whole arguments. */
  at?: string | undefined;
  /**
   * Places inside the echo, relative to it, that the output states more
   * loosely than the input takes them: any string where the input names its
   * values, or a keyword the comparison cannot answer for. The value served
   * there is still one the input takes; the schema does not say so yet.
   * Each names the place, `.` for the echo itself, and the one keyword of
   * the input excused there; anything else the input refuses at the place
   * is still found. Empty when the output states the echo as tightly.
   */
  looserThanInput: readonly { at: string; keyword: string }[];
};

/** One thing the input refuses: where, by which of its keywords, and why. */
type Gap = {
  at: string;
  keyword: string;
  why: string;
  /** What the closest alternative of a union refused, where none fits. */
  closest?: readonly Gap[];
};

const gap = (at: string, keyword: string, why: string): Gap[] => [
  { at, keyword, why },
];

/** A gap as it is reported. */
const shown = ({ at, why, closest }: Gap): string =>
  closest === undefined
    ? `${at} (${why})`
    : `${at} (${why} ${closest.map(shown).join(", ")})`;

const OTHER_KEYS = "additionalProperties";

/** How `looserThanInput` names the echoed subtree itself. */
const ECHO_ITSELF = ".";

type SchemaNode = Record<string, unknown>;

type Assignment = {
  /** Where each side's `#/…` references resolve. */
  echoDocuments: readonly unknown[];
  inputDocuments: readonly unknown[];
  /**
   * Pairs whose comparison is under way, each with what marks it. Meeting
   * one again is a recursive schema come back round: it is taken to fit
   * there, since whatever it refuses is found where it was first met.
   */
  open: Map<unknown, Map<unknown, object>>;
  /** The marks of pairs under way that something took to fit. */
  assumed: Set<object>;
  /**
   * Pairs compared to the end, with what each refused, placed from the
   * pair itself. Meeting one again reports the same at the new place.
   */
  settled: Map<unknown, Map<unknown, Gap[]>>;
  /** How many more comparisons one echo may take, shared across them all. */
  steps: { left: number };
};

/** A gap moved from under one place to under another. */
const moved = (found: Gap, from: string, to: string): Gap => ({
  ...found,
  at: `${to}${found.at.slice(from.length)}`,
  ...(found.closest === undefined
    ? {}
    : { closest: found.closest.map((inner) => moved(inner, from, to)) }),
});

const COMPARISON_STEPS = 20_000;

const omittable = new WeakMap<object, object>();

/** What stands for an input schema asked about at a place that may be omitted. */
const whereOmittable = (input: SchemaNode): object => {
  const known = omittable.get(input) ?? {};
  omittable.set(input, known);
  return known;
};

/**
 * The keywords the comparison decides in full. Every other keyword either
 * says nothing about which values parse, and is listed below, or is one the
 * comparison cannot answer for, and is reported wherever it stands.
 */
export const ECHO_COMPARED_KEYWORDS: readonly string[] = [
  "$ref",
  "additionalProperties",
  "allOf",
  "anyOf",
  "const",
  "enum",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "format",
  "items",
  "maxItems",
  "maxLength",
  "maximum",
  "minItems",
  "minLength",
  "minimum",
  "multipleOf",
  "oneOf",
  "pattern",
  "properties",
  "required",
  "type",
];

/** Keywords that refuse no value: names, notes and where definitions live. */
export const ECHO_ANNOTATION_KEYWORDS: readonly string[] = [
  "$comment",
  "$defs",
  "$schema",
  "$vocabulary",
  "default",
  "deprecated",
  "description",
  "examples",
  "readOnly",
  "title",
  "writeOnly",
];

const DECIDED_KEYWORDS: ReadonlySet<string> = new Set([
  ...ECHO_COMPARED_KEYWORDS,
  ...ECHO_ANNOTATION_KEYWORDS,
]);

const ANNOTATION_KEYWORDS: ReadonlySet<string> = new Set(
  ECHO_ANNOTATION_KEYWORDS,
);

/** How an answer starts where the comparison could not decide. */
export const CANNOT_COMPARE = "cannot compare";

/** The keywords of a schema the comparison has no answer for. */
const undecidedKeywords = (schema: SchemaNode): string[] =>
  Object.keys(schema)
    .filter((keyword) => !DECIDED_KEYWORDS.has(keyword))
    .toSorted();

/**
 * What a reference stands for, once per schema and per document it is
 * read in, so the same reference is the same schema each time it is met.
 */
const referenced = new WeakMap<object, WeakMap<object, SchemaNode>>();

/**
 * A schema with its reference followed, or nothing where one dangles. What
 * stands beside a reference holds together with what it points at, so the
 * two come back as the members of one `allOf`.
 */
const followed = (
  schema: unknown,
  documents: readonly unknown[],
  hops = REFERENCE_HOPS,
): SchemaNode | undefined => {
  if (!isRecord(schema) || hops < 0) {
    return undefined;
  }
  const reference: unknown = schema["$ref"];
  if (reference === undefined) {
    return schema;
  }
  // The same reference means something else in another document.
  const [root] = documents;
  const within = isRecord(root)
    ? (referenced.get(root) ?? new WeakMap<object, SchemaNode>())
    : new WeakMap<object, SchemaNode>();
  if (isRecord(root)) {
    referenced.set(root, within);
  }
  const known = within.get(schema);
  if (known !== undefined) {
    return known;
  }
  const target: unknown =
    typeof reference === "string"
      ? resolveReference(reference, documents)
      : undefined;
  if (!isRecord(target)) {
    return undefined;
  }
  const beside = Object.fromEntries(
    Object.entries(schema).filter(
      ([keyword]) => keyword !== "$ref" && !ANNOTATION_KEYWORDS.has(keyword),
    ),
  );
  // A bare reference is its target, itself followed; one with keywords
  // beside it leaves the target to be followed where it is compared.
  const both =
    Object.keys(beside).length === 0
      ? followed(target, documents, hops - 1)
      : { allOf: [target, beside] };
  if (both !== undefined) {
    within.set(schema, both);
  }
  return both;
};

const alternativesOf = (schema: SchemaNode): readonly unknown[] => [
  ...listAt(schema, "anyOf"),
  ...listAt(schema, "oneOf"),
];

const requiredOf = (schema: SchemaNode): readonly unknown[] =>
  listAt(schema, "required");

/** The values a schema names outright, when it names them. */
const namedValues = (schema: SchemaNode): readonly unknown[] | undefined => {
  const named: unknown = schema["enum"];
  const listed = isUnknownArray(named) ? named : undefined;
  if (!("const" in schema)) {
    return listed;
  }
  // Both keywords hold, so the one value is named only if the list has it.
  const only = jsonIdentity(schema["const"]);
  return listed === undefined ||
    listed.some((value) => jsonIdentity(value) === only)
    ? [schema["const"]]
    : [];
};

const jsonTypeOf = (value: unknown): string => {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "integer" : "number";
  }
  return typeof value;
};

/**
 * The JSON types a schema admits; none listed means it does not say. Only a
 * stated type or the values a schema names restrict it: `properties` and
 * the like hold objects to a shape and let any other value through.
 */
const admittedTypes = (schema: SchemaNode): string[] => {
  const stated = typesOf(schema).filter(
    (type): type is string => typeof type === "string",
  );
  if (stated.length > 0) {
    return stated;
  }
  const named = namedValues(schema);
  return named === undefined ? [] : uniqueSorted(named.map(jsonTypeOf));
};

const takesType = (accepted: readonly string[], type: string): boolean =>
  accepted.includes(type) ||
  (type === "integer" && accepted.includes("number"));

/** Whether a schema states none of the keywords the comparison decides. */
const saysNothing = (schema: SchemaNode): boolean =>
  !ECHO_COMPARED_KEYWORDS.some((keyword) => keyword in schema);

const withoutCombinators = (schema: SchemaNode): SchemaNode =>
  Object.fromEntries(
    Object.entries(schema).filter(
      ([keyword]) => !SCHEMA_BRANCH_KEYWORDS.some((name) => name === keyword),
    ),
  );

/** Bounds that several schemas meet at the highest of. */
const LOWER_BOUNDS = [
  "exclusiveMinimum",
  "minItems",
  "minLength",
  "minimum",
] as const;

/** Bounds that several schemas meet at the lowest of. */
const UPPER_BOUNDS = [
  "exclusiveMaximum",
  "maxItems",
  "maxLength",
  "maximum",
] as const;

/** The types two lists both admit, a whole number being a number too. */
const sharedTypes = (
  left: readonly string[],
  right: readonly string[],
): string[] =>
  uniqueSorted(
    left.flatMap((type) => {
      if (takesType(right, type)) {
        return [type];
      }
      return type === "number" && right.includes("integer") ? ["integer"] : [];
    }),
  );

/**
 * One schema for a value that meets every one of several. Where the schemas
 * say something the comparison decides, it is met as all of them: the
 * tightest bound, the types and named values all of them admit, every
 * schema stated for one key or for the items, every key any requires.
 * Anything else is what the later one says, which admits more than all of
 * them together and so can only find a gap that is not there, never miss
 * one.
 */
const narrowed = (
  schemas: readonly unknown[],
  documents: readonly unknown[],
): SchemaNode => {
  const nodes = schemas.flatMap((schema) => {
    const node = followed(schema, documents);
    return node === undefined ? [] : [node];
  });
  const met = <T>(
    keyword: string,
    read: (node: SchemaNode) => T | undefined,
    meet: (left: T, right: T) => T | undefined,
  ): Record<string, T> => {
    const stated = nodes.flatMap((node) => {
      const value = read(node);
      return value === undefined ? [] : [value];
    });
    const [first, ...rest] = stated;
    if (first === undefined || rest.length === 0) {
      return {};
    }
    let all: T | undefined = first;
    for (const value of rest) {
      all = all === undefined ? undefined : meet(all, value);
    }
    return all === undefined ? {} : { [keyword]: all };
  };
  const bounds = [
    ...LOWER_BOUNDS.map((keyword) =>
      met(keyword, (node) => numberAt(node, keyword), Math.max),
    ),
    ...UPPER_BOUNDS.map((keyword) =>
      met(keyword, (node) => numberAt(node, keyword), Math.min),
    ),
  ];
  const statedTypes = (node: SchemaNode): string[] | undefined => {
    const types = typesOf(node).filter(
      (type): type is string => typeof type === "string",
    );
    return types.length === 0 ? undefined : types;
  };
  // No type at all would read as any type, so a meeting of none is not made.
  const types = met("type", statedTypes, (left, right) => {
    const both = sharedTypes(left, right);
    return both.length === 0 ? undefined : both;
  });
  const named = met(
    "enum",
    (node) => {
      const value: unknown = node["enum"];
      return isUnknownArray(value) ? value : undefined;
    },
    (left: readonly unknown[], right: readonly unknown[]) => {
      const known = new Set(right.map((value) => jsonIdentity(value)));
      return left.filter((value) => known.has(jsonIdentity(value)));
    },
  );
  const declaredBy = (node: SchemaNode): Record<string, unknown> => {
    const declared: unknown = node["properties"];
    return isRecord(declared) ? declared : {};
  };
  const keys = new Set(nodes.flatMap((node) => Object.keys(declaredBy(node))));
  const allOf = (list: readonly unknown[]): unknown =>
    list.length === 1 ? list[0] : { allOf: list };
  const items = nodes.flatMap((node) =>
    isRecord(node["items"]) ? [node["items"]] : [],
  );
  const required = nodes.flatMap(requiredOf);
  return {
    ...Object.fromEntries(nodes.flatMap((node) => Object.entries(node))),
    ...Object.fromEntries(
      [...bounds, types, named].flatMap((part) => Object.entries(part)),
    ),
    ...(keys.size === 0
      ? {}
      : {
          properties: Object.fromEntries(
            [...keys].map((key) => [
              key,
              allOf(
                nodes.flatMap((node) => {
                  const declared = declaredBy(node);
                  return Object.hasOwn(declared, key) ? [declared[key]] : [];
                }),
              ),
            ]),
          ),
        }),
    ...(items.length > 1 && nodes.every((node) => node["items"] !== false)
      ? { items: allOf(items) }
      : {}),
    ...(required.length === 0 ? {} : { required: [...new Set(required)] }),
  };
};

/**
 * Whether no value can meet both schemas: they admit different types, or
 * both admit only objects, require a key and name values for it that do
 * not overlap. A required key binds only an object, so it sets apart no
 * other value either schema admits.
 */
const apart = (echo: SchemaNode, other: SchemaNode | undefined): boolean => {
  if (other === undefined) {
    return false;
  }
  const echoTypes = admittedTypes(echo);
  const otherTypes = admittedTypes(other);
  if (
    echoTypes.length > 0 &&
    otherTypes.length > 0 &&
    !echoTypes.some((type) => takesType(otherTypes, type)) &&
    !otherTypes.some((type) => takesType(echoTypes, type))
  ) {
    return true;
  }
  const onlyObjects = (types: readonly string[]) =>
    types.length > 0 && types.every((type) => type === "object");
  if (!onlyObjects(echoTypes) || !onlyObjects(otherTypes)) {
    return false;
  }
  const echoed = isRecord(echo["properties"]) ? echo["properties"] : {};
  const taken = isRecord(other["properties"]) ? other["properties"] : {};
  const always = new Set(requiredOf(echo));
  return requiredOf(other).some((key) => {
    if (typeof key !== "string" || !always.has(key)) {
      return false;
    }
    const mine: unknown = echoed[key];
    const theirs: unknown = taken[key];
    const sent = isRecord(mine) ? namedValues(mine) : undefined;
    const allowed = isRecord(theirs) ? namedValues(theirs) : undefined;
    if (sent === undefined || allowed === undefined) {
      return false;
    }
    const known = new Set(allowed.map((value) => jsonIdentity(value)));
    return !sent.some((value) => known.has(jsonIdentity(value)));
  });
};

/**
 * Why a value the echo schema admits is one the input schema refuses, each
 * answer naming where. It compares what decides whether a copied value
 * parses: the type at every place, the values a place names, the keys an
 * object requires and the keys it refuses, an array's items, and every
 * alternative of a union on the echo's side against some alternative on the
 * input's.
 *
 * Only the keywords of `ECHO_COMPARED_KEYWORDS` are decided. Any other
 * keyword that can refuse a value, on either side, is answered with
 * `cannot compare` at the place it stands, and so is a combination of the
 * decided ones this does not settle: nothing is taken to fit because it was
 * not looked at.
 *
 * `place.mayOmit` is true where the input may leave the place out: a `null` there
 * is read as the omission, as every tool input reads it.
 */
const refusals = (
  echoSchema: unknown,
  inputSchema: unknown,
  place: { at: string; mayOmit: boolean },
  assignment: Assignment,
): Gap[] => {
  const { at } = place;
  const echo = followed(echoSchema, assignment.echoDocuments);
  const input = followed(inputSchema, assignment.inputDocuments);
  if (input === undefined) {
    return gap(at, "$ref", "the input has no schema here");
  }
  if (echo === undefined) {
    return gap(at, "$ref", "the echo has no schema here");
  }
  // The same two schemas are another question where the place may be left
  // out, since a `null` is then taken: each is settled on its own.
  const asked = place.mayOmit ? whereOmittable(input) : input;
  const underWay = assignment.open.get(echo) ?? new Map<unknown, object>();
  const met = underWay.get(asked);
  if (met !== undefined) {
    assignment.assumed.add(met);
    return [];
  }
  const settled = assignment.settled.get(echo)?.get(asked);
  if (settled !== undefined) {
    return settled.map((found) => moved(found, "", at));
  }
  const mark = {};
  assignment.open.set(echo, underWay.set(asked, mark));
  const found = pairRefusals(echo, input, place, assignment);
  underWay.delete(asked);
  assignment.assumed.delete(mark);
  // What was found while a pair still under way was taken to fit is not the
  // whole answer for this one anywhere else, so it is not kept.
  if (assignment.assumed.size === 0) {
    const kept = assignment.settled.get(echo) ?? new Map<unknown, Gap[]>();
    assignment.settled.set(
      echo,
      kept.set(
        asked,
        found.map((one) => moved(one, at, "")),
      ),
    );
  }
  return found;
};

/** What one pair of schemas, both followed, refuses. */
const pairRefusals = (
  echo: SchemaNode,
  input: SchemaNode,
  place: { at: string; mayOmit: boolean },
  assignment: Assignment,
): Gap[] => {
  const { at } = place;
  // A schema narrowed below is a new object each time, so the pairs under
  // way cannot end a recursion through one; a bound does.
  assignment.steps.left -= 1;
  if (assignment.steps.left < 0) {
    return gap(at, "$ref", "too deep to compare");
  }
  const unanswered = (side: string, schema: SchemaNode): Gap[] =>
    undecidedKeywords(schema).flatMap((keyword) =>
      gap(at, keyword, `${CANNOT_COMPARE} ${keyword} on the ${side}`),
    );
  // An input that states nothing decided takes whatever the echo holds,
  // unless it states something this cannot answer for.
  if (saysNothing(input)) {
    return unanswered("input", input);
  }
  return [
    ...unanswered("input", input),
    ...unanswered("echo", echo),
    ...decidedRefusals(echo, input, place, assignment),
  ];
};

/** What the decided keywords of one pair of schemas refuse. */
const decidedRefusals = (
  echo: SchemaNode,
  input: SchemaNode,
  place: { at: string; mayOmit: boolean },
  assignment: Assignment,
): Gap[] => {
  const { at, mayOmit } = place;
  // Everything the echo may be has to be taken. What stands beside its
  // alternatives, and every member of its `allOf`, holds for each of them.
  const echoMembers = listAt(echo, "allOf");
  const echoAlternatives = alternativesOf(echo);
  if (echoAlternatives.length > 0 || echoMembers.length > 0) {
    const always = [withoutCombinators(echo), ...echoMembers];
    return (echoAlternatives.length > 0 ? echoAlternatives : [{}]).flatMap(
      (alternative) =>
        refusals(
          narrowed([...always, alternative], assignment.echoDocuments),
          input,
          place,
          assignment,
        ),
    );
  }
  const echoTypes = admittedTypes(echo);
  if (echoTypes.length > 1) {
    return echoTypes.flatMap((type) =>
      refusals({ ...echo, type }, input, place, assignment),
    );
  }
  const [echoType] = echoTypes;
  if (echoType === "null" && mayOmit) {
    return [];
  }

  // The input's own keywords hold beside its combinators: every member of
  // an `allOf`, some alternative of an `anyOf`, exactly one of a `oneOf`.
  const inputMembers = listAt(input, "allOf");
  const anyOf = listAt(input, "anyOf");
  const oneOf = listAt(input, "oneOf");
  if (inputMembers.length + anyOf.length + oneOf.length > 0) {
    const against = (alternative: unknown): Gap[] =>
      refusals(echo, alternative, place, assignment);
    const own = withoutCombinators(input);
    const none = (keyword: string, perAlternative: readonly Gap[][]): Gap[] => {
      const [closest = []] = perAlternative.toSorted(
        (left, right) => left.length - right.length,
      );
      // Where the closest alternative refuses nothing and only cannot be
      // compared, each answer keeps its own place and keyword: listing one
      // as looser than the input then excuses it and not the whole union.
      return closest.every(({ why }) => why.startsWith(CANNOT_COMPARE))
        ? closest
        : [
            {
              at,
              keyword,
              why: "no alternative of the input takes it; the closest refuses",
              closest,
            },
          ];
    };
    const perAny = anyOf.map(against);
    const perOne = oneOf.map(against);
    const fitting = oneOf.filter((_, index) => perOne[index]?.length === 0);
    const exactlyOne = (): Gap[] => {
      if (fitting.length === 0) {
        return none("oneOf", perOne);
      }
      if (fitting.length > 1) {
        return gap(
          at,
          "oneOf",
          "more than one alternative of the input takes it",
        );
      }
      // A value the one alternative takes may meet another as well, which
      // refuses it; only alternatives that cannot share a value rule it out.
      return oneOf.every(
        (alternative) =>
          fitting.includes(alternative) ||
          apart(echo, followed(alternative, assignment.inputDocuments)),
      )
        ? []
        : gap(
            at,
            "oneOf",
            `${CANNOT_COMPARE} which one alternative of the input takes it`,
          );
    };
    return [
      ...(saysNothing(own) ? [] : against(own)),
      ...inputMembers.flatMap(against),
      ...(anyOf.length === 0 || perAny.some((found) => found.length === 0)
        ? []
        : none("anyOf", perAny)),
      ...(oneOf.length === 0 ? [] : exactlyOne()),
    ];
  }

  // From here neither side has a combinator or a reference, and the echo
  // is of one type: what is left is `type`, `const` and `enum`, the bounds
  // of that type, and by it `items`, or `properties`, `required` and
  // `additionalProperties`.
  const inputTypes = admittedTypes(input);
  const taken =
    inputTypes.length === 0 ? "what it states" : inputTypes.join(" or ");
  if (echoType === undefined) {
    return gap(at, "type", `echoed as any value; the input takes ${taken}`);
  }
  if (inputTypes.length > 0 && !takesType(inputTypes, echoType)) {
    return gap(at, "type", `echoed as ${echoType}; the input takes ${taken}`);
  }
  return [
    ...boundRefusals(echo, input, { at, echoType }),
    ...shapeRefusals(echo, input, { at, echoType }, assignment),
  ];
};

/** One of `const` and `enum`: the keyword a schema names its values by. */
const namingKeyword = (schema: SchemaNode): string =>
  "const" in schema ? "const" : "enum";

/** What the values a side names, and the shape of an array or object, refuse. */
const shapeRefusals = (
  echo: SchemaNode,
  input: SchemaNode,
  { at, echoType }: { at: string; echoType: string },
  assignment: Assignment,
): Gap[] => {
  const allowed = namedValues(input);
  const sent = namedValues(echo);
  const structured = echoType === "array" || echoType === "object";
  if (allowed !== undefined) {
    const keyword = namingKeyword(input);
    if (sent === undefined) {
      return gap(
        at,
        keyword,
        `echoed as any ${echoType}; the input names its values`,
      );
    }
    const known = new Set(allowed.map((value) => jsonIdentity(value)));
    const unnamed = sent
      .filter((value) => !known.has(jsonIdentity(value)))
      .flatMap((value) =>
        gap(at, keyword, `the input does not take ${JSON.stringify(value)}`),
      );
    // A named array or object is also held to the input's other keywords,
    // which would mean checking the value itself against them.
    const further = STRUCTURE_KEYWORDS.filter((name) => name in input);
    return structured && further.length > 0
      ? [
          ...unnamed,
          ...gap(
            at,
            keyword,
            `${CANNOT_COMPARE} named values with ${further.join(", ")} on the input`,
          ),
        ]
      : unnamed;
  }
  if (sent !== undefined && structured) {
    return STRUCTURE_KEYWORDS.some((name) => name in input)
      ? gap(
          at,
          namingKeyword(echo),
          `${CANNOT_COMPARE} named values on the echo`,
        )
      : [];
  }
  if (echoType === "array") {
    return itemRefusals(echo, input, at, assignment);
  }
  if (echoType === "object") {
    return objectRefusals(echo, input, at, assignment);
  }
  // A string, number, boolean or null: no other decided keyword applies.
  return [];
};

const numberAt = (schema: SchemaNode, keyword: string): number | undefined => {
  const value: unknown = schema[keyword];
  return typeof value === "number" ? value : undefined;
};

/**
 * Whether `value` is a whole number of `step`s, where that is exact: both
 * whole numbers. A fraction is divided in floating point, which can call a
 * value a multiple that the input refuses, so it is not told.
 */
const isMultipleOf = (value: number, step: number): boolean | undefined =>
  Number.isSafeInteger(value) && Number.isSafeInteger(step) && step > 0
    ? value % step === 0
    : undefined;

/** Whether `left` is stated and stands in `holds` to the bound. */
const stands = (
  left: number | undefined,
  holds: (left: number) => boolean,
): boolean => left !== undefined && holds(left);

type Bound = {
  /** The JSON types the keyword says anything about. */
  types: readonly string[];
  /** Whether one value keeps to the bound; nothing where that cannot be told. */
  meets: (value: unknown, bound: number) => boolean | undefined;
  /**
   * Whether everything the echo admits keeps to the bound; nothing where
   * that cannot be told.
   */
  implied: (echo: SchemaNode, bound: number) => boolean | undefined;
};

const NUMBERS = ["integer", "number"] as const;

const sized =
  (measure: (value: unknown) => number | undefined) =>
  (holds: (size: number, bound: number) => boolean) =>
  (value: unknown, bound: number): boolean | undefined => {
    const size = measure(value);
    return size === undefined ? undefined : holds(size, bound);
  };

const ofNumber = sized((value) =>
  typeof value === "number" ? value : undefined,
);
const ofText = sized((value) =>
  // A length is counted in code points, as the schema counts it.
  typeof value === "string" ? Array.from(value).length : undefined,
);
const ofList = sized((value) =>
  Array.isArray(value) ? value.length : undefined,
);

/**
 * The bounds decided by implication: an echo that states the same bound or
 * a tighter one keeps to the input's, and one that states a looser bound or
 * none does not.
 */
const BOUNDS: Readonly<Record<string, Bound>> = {
  minimum: {
    types: NUMBERS,
    meets: ofNumber((value, bound) => value >= bound),
    implied: (echo, bound) =>
      stands(numberAt(echo, "minimum"), (own) => own >= bound) ||
      stands(numberAt(echo, "exclusiveMinimum"), (own) => own >= bound),
  },
  exclusiveMinimum: {
    types: NUMBERS,
    meets: ofNumber((value, bound) => value > bound),
    implied: (echo, bound) =>
      stands(numberAt(echo, "exclusiveMinimum"), (own) => own >= bound) ||
      stands(numberAt(echo, "minimum"), (own) => own > bound),
  },
  maximum: {
    types: NUMBERS,
    meets: ofNumber((value, bound) => value <= bound),
    implied: (echo, bound) =>
      stands(numberAt(echo, "maximum"), (own) => own <= bound) ||
      stands(numberAt(echo, "exclusiveMaximum"), (own) => own <= bound),
  },
  exclusiveMaximum: {
    types: NUMBERS,
    meets: ofNumber((value, bound) => value < bound),
    implied: (echo, bound) =>
      stands(numberAt(echo, "exclusiveMaximum"), (own) => own <= bound) ||
      stands(numberAt(echo, "maximum"), (own) => own < bound),
  },
  multipleOf: {
    types: NUMBERS,
    meets: (value, bound) =>
      typeof value === "number" ? isMultipleOf(value, bound) : undefined,
    implied: (echo, bound) => {
      const own = numberAt(echo, "multipleOf");
      if (own !== undefined) {
        return isMultipleOf(own, bound);
      }
      return echo["type"] === "integer" ? isMultipleOf(1, bound) : false;
    },
  },
  minLength: {
    types: ["string"],
    meets: ofText((size, bound) => size >= bound),
    implied: (echo, bound) =>
      bound <= 0 || stands(numberAt(echo, "minLength"), (own) => own >= bound),
  },
  maxLength: {
    types: ["string"],
    meets: ofText((size, bound) => size <= bound),
    implied: (echo, bound) =>
      stands(numberAt(echo, "maxLength"), (own) => own <= bound),
  },
  minItems: {
    types: ["array"],
    meets: ofList((size, bound) => size >= bound),
    implied: (echo, bound) =>
      bound <= 0 || stands(numberAt(echo, "minItems"), (own) => own >= bound),
  },
  maxItems: {
    types: ["array"],
    meets: ofList((size, bound) => size <= bound),
    implied: (echo, bound) =>
      stands(numberAt(echo, "maxItems"), (own) => own <= bound),
  },
};

/** Decided only where both sides state the very same text. */
const SAME_TEXT_KEYWORDS = ["format", "pattern"] as const;

/**
 * What the input's bounds refuse. A bound the echo does not keep to is a
 * value the input refuses; a `format` or a `pattern` is only known to hold
 * where the echo states the same one, and is not compared otherwise.
 */
const boundRefusals = (
  echo: SchemaNode,
  input: SchemaNode,
  { at, echoType }: { at: string; echoType: string },
): Gap[] => {
  const sent = namedValues(echo);
  const undecided = (keyword: string): Gap[] =>
    gap(at, keyword, `${CANNOT_COMPARE} ${keyword} on the input`);
  const sameText = SAME_TEXT_KEYWORDS.flatMap((keyword) =>
    echoType !== "string" ||
    !(keyword in input) ||
    (typeof input[keyword] === "string" && echo[keyword] === input[keyword])
      ? []
      : undecided(keyword),
  );
  const bounded = Object.entries(BOUNDS).flatMap(([keyword, bound]) => {
    if (!(keyword in input) || !bound.types.includes(echoType)) {
      return [];
    }
    const limit = numberAt(input, keyword);
    if (limit === undefined) {
      return undecided(keyword);
    }
    const stated = `the input takes ${keyword} ${String(limit)}`;
    if (sent === undefined) {
      const held = bound.implied(echo, limit);
      if (held === undefined) {
        return undecided(keyword);
      }
      return held
        ? []
        : gap(at, keyword, `${stated}; the echo is not held to it`);
    }
    return sent.flatMap((value) => {
      const met = bound.meets(value, limit);
      if (met === undefined) {
        return undecided(keyword);
      }
      return met
        ? []
        : gap(
            at,
            keyword,
            `${stated}; the echo names ${JSON.stringify(value)}`,
          );
    });
  });
  return [...sameText, ...bounded];
};

/** The decided keywords that hold an array or an object to a shape. */
const STRUCTURE_KEYWORDS = [
  "additionalProperties",
  "items",
  "properties",
  "required",
] as const;

/** What an array's `items` refuse; a tuple's positions are not decided. */
const itemRefusals = (
  echo: SchemaNode,
  input: SchemaNode,
  at: string,
  assignment: Assignment,
): Gap[] => {
  const taken: unknown = input["items"];
  const sent: unknown = echo["items"];
  if (taken === undefined || taken === true || sent === false) {
    return [];
  }
  if (taken === false) {
    return gap(at, "items", "the input takes no items");
  }
  if (!isRecord(taken)) {
    return gap(at, "items", `${CANNOT_COMPARE} items on the input`);
  }
  return isRecord(sent)
    ? refusals(sent, taken, { at, mayOmit: false }, assignment)
    : gap(at, "items", "echoed as an array of anything");
};

const objectRefusals = (
  echo: SchemaNode,
  input: SchemaNode,
  at: string,
  assignment: Assignment,
): Gap[] => {
  const echoed = isRecord(echo["properties"]) ? echo["properties"] : {};
  const taken = isRecord(input["properties"]) ? input["properties"] : {};
  const always = new Set(requiredOf(echo));
  const required = new Set(requiredOf(input));
  const rest: unknown = input["additionalProperties"];
  const missing = [...required]
    .filter((key) => !always.has(key) || !Object.hasOwn(echoed, String(key)))
    .flatMap((key) =>
      gap(
        `${at}.${String(key)}`,
        "required",
        "the input requires it; the echo may leave it out",
      ),
    );
  const perKey = Object.entries(echoed).flatMap(([key, schema]) => {
    const inside = `${at}.${key}`;
    if (Object.hasOwn(taken, key)) {
      return refusals(
        schema,
        taken[key],
        { at: inside, mayOmit: !required.has(key) },
        assignment,
      );
    }
    if (isRecord(rest)) {
      return refusals(schema, rest, { at: inside, mayOmit: true }, assignment);
    }
    return rest === false
      ? gap(inside, OTHER_KEYS, `the input takes no ${key}`)
      : [];
  });
  // Keys the echo does not name: it holds any unless it refuses them, and
  // the input then has to take any as well.
  const unnamed: unknown = echo["additionalProperties"];
  // A key the input names and the echo does not is one of those: what the
  // echo may hold under it, any value unless it says, has to be taken.
  const undeclared =
    unnamed === false
      ? []
      : Object.entries(taken)
          .filter(([key]) => !Object.hasOwn(echoed, key))
          .flatMap(([key, schema]) =>
            refusals(
              isRecord(unnamed) ? unnamed : {},
              schema,
              { at: `${at}.${key}`, mayOmit: !required.has(key) },
              assignment,
            ),
          );
  const others = (): Gap[] => {
    if (unnamed === false || rest === undefined || rest === true) {
      return [];
    }
    if (rest === false) {
      return gap(at, OTHER_KEYS, "the echo may hold keys the input refuses");
    }
    if (!isRecord(rest)) {
      return gap(
        at,
        OTHER_KEYS,
        `${CANNOT_COMPARE} ${OTHER_KEYS} on the input`,
      );
    }
    return isRecord(unnamed)
      ? refusals(unnamed, rest, { at: `${at}[*]`, mayOmit: true }, assignment)
      : gap(at, OTHER_KEYS, "the echo may hold keys of any value");
  };
  return [...missing, ...perKey, ...undeclared, ...others()];
};

/**
 * The schemas a path of property names reaches, through unions and items.
 * `passed` holds the schemas met since the last name was taken: a schema
 * met again before one is took a way round to itself, which reaches
 * nothing new.
 */
const schemasAt = (
  schema: unknown,
  path: readonly string[],
  documents: readonly unknown[],
  passed: ReadonlySet<SchemaNode> = new Set(),
): SchemaNode[] => {
  const node = followed(schema, documents);
  if (node === undefined || passed.has(node)) {
    return [];
  }
  const [name, ...rest] = path;
  if (name === undefined) {
    return [node];
  }
  const properties: unknown = node["properties"];
  const own =
    isRecord(properties) && Object.hasOwn(properties, name)
      ? schemasAt(properties[name], rest, documents)
      : [];
  const onTheWay = new Set([...passed, node]);
  const through = [
    ...SCHEMA_BRANCH_KEYWORDS.flatMap((keyword) => listAt(node, keyword)),
    ...(isRecord(node["items"]) ? [node["items"]] : []),
  ].flatMap((nested) => schemasAt(nested, path, documents, onTheWay));
  return [...own, ...through];
};

/**
 * Whether every value of a schema holds the path of property names: each
 * key on it required where it is declared, by the schema itself, a member
 * of its `allOf`, or every alternative of its union, on a schema that
 * admits only objects. A required key binds only an object, so a step that
 * also admits `null`, a string or any other value holds nothing.
 */
const alwaysHolds = (
  schema: unknown,
  path: readonly string[],
  documents: readonly unknown[],
  hops = REFERENCE_HOPS,
): boolean => {
  const node = followed(schema, documents);
  if (node === undefined || hops < 0) {
    return false;
  }
  const [name, ...rest] = path;
  if (name === undefined) {
    return true;
  }
  const holds = (nested: unknown, along: readonly string[]): boolean =>
    alwaysHolds(nested, along, documents, hops - 1);
  const properties: unknown = node["properties"];
  const alternatives = alternativesOf(node);
  const types = typesOf(node);
  return (
    (isRecord(properties) &&
      types.length > 0 &&
      types.every((type) => type === "object") &&
      Object.hasOwn(properties, name) &&
      requiredOf(node).includes(name) &&
      holds(properties[name], rest)) ||
    listAt(node, "allOf").some((member) => holds(member, path)) ||
    (alternatives.length > 0 &&
      alternatives.every((alternative) => holds(alternative, path)))
  );
};

/**
 * Why an echoed subtree would not parse as the input it is copied into. An
 * echo exists so the caller copies it instead of inferring it, so a value
 * the receiving input refuses is a call that fails as written. Each echo is
 * keyed `tool.path` of the output that carries it; `senders` state each
 * tool's output as exactly as it is known and `receivers` each tool's input.
 */
export const echoedSubtreeGaps = ({
  senders,
  receivers,
  echoes,
}: {
  senders: readonly SurfaceTool[];
  receivers: readonly SurfaceTool[];
  echoes: Readonly<Record<string, EchoedSubtree>>;
}): string[] =>
  Object.entries(echoes).flatMap(([subtree, echo]) => {
    const [sender = "", ...path] = subtree.split(".");
    const output: unknown = senders.find(
      ({ name }) => name === sender,
    )?.outputSchema;
    const input: unknown = receivers.find(
      ({ name }) => name === echo.tool,
    )?.inputSchema;
    const root = echo.at === undefined ? echo.tool : `${echo.tool}.${echo.at}`;
    const taking = schemasAt(
      input,
      echo.at === undefined ? [] : echo.at.split("."),
      [input],
    );
    const [whole] = taking;
    if (whole === undefined || taking.length > 1) {
      return [`${subtree} (no one input ${root} takes it)`];
    }
    const echoed = schemasAt(output, path, [output]);
    if (echoed.length === 0) {
      return [`${subtree} (no output declares it)`];
    }
    // Arguments may be put together from several echoes of one result: what
    // another of them is passed as is not this one's to carry, where the
    // result always holds that other one.
    const suppliedBeside = new Set(
      Object.entries(echoes)
        .filter(
          ([other, { tool, at }]) =>
            other !== subtree &&
            other.startsWith(`${sender}.`) &&
            tool === echo.tool &&
            at !== undefined &&
            alwaysHolds(output, other.split(".").slice(1), [output]),
        )
        .map(([, { at }]) => at),
    );
    const taker =
      echo.at === undefined
        ? {
            ...whole,
            required: requiredOf(whole).filter(
              (key) => typeof key !== "string" || !suppliedBeside.has(key),
            ),
          }
        : whole;
    const found = echoed.flatMap((schema) =>
      refusals(
        schema,
        taker,
        { at: subtree, mayOmit: false },
        {
          echoDocuments: [output],
          inputDocuments: [input],
          open: new Map(),
          assumed: new Set(),
          settled: new Map(),
          steps: { left: COMPARISON_STEPS },
        },
      ),
    );
    // An entry excuses one keyword at one place: whatever else the input
    // refuses there is still found.
    const looser = echo.looserThanInput.map(({ at, keyword }) => ({
      at: at === ECHO_ITSELF ? subtree : `${subtree}.${at}`,
      keyword,
    }));
    const excuses = (
      entry: { at: string; keyword: string },
      { at, keyword }: Gap,
    ): boolean => entry.at === at && entry.keyword === keyword;
    return [
      ...uniqueSorted(
        found
          .filter((one) => !looser.some((entry) => excuses(entry, one)))
          .map(shown),
      ),
      // What the schema now states as the input does is not loose any more.
      ...looser
        .filter((entry) => !found.some((one) => excuses(entry, one)))
        .map(
          ({ at, keyword }) =>
            `${at} (listed as looser than the input for ${keyword} without need)`,
        ),
    ];
  });
