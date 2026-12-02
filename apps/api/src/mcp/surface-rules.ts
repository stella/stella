import { isRecord } from "@/api/lib/type-guards";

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
};

export const SCHEMA_BRANCH_KEYWORDS = ["allOf", "anyOf", "oneOf"] as const;

/** Every property a schema declares, at any depth the wire admits. */
export const collectProperties = (
  schema: unknown,
  path: string,
  depth: number,
  found: SchemaProperty[],
): void => {
  if (!isRecord(schema)) {
    return;
  }
  if (isRecord(schema["properties"])) {
    for (const [name, property] of Object.entries(schema["properties"])) {
      const propertyPath = `${path}.${name}`;
      found.push({ path: propertyPath, name, depth, schema: property });
      collectProperties(property, propertyPath, depth + 1, found);
    }
  }
  collectProperties(schema["items"], path, depth, found);
  collectProperties(schema["additionalProperties"], path, depth, found);
  for (const keyword of SCHEMA_BRANCH_KEYWORDS) {
    const branches = schema[keyword];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        collectProperties(branch, path, depth, found);
      }
    }
  }
};

/** Every property one side of a listing declares. */
export const surfaceProperties = (
  tools: readonly SurfaceTool[],
  side: "inputSchema" | "outputSchema",
): SchemaProperty[] => {
  const found: SchemaProperty[] = [];
  for (const tool of tools) {
    collectProperties(tool[side], tool.name, 0, found);
  }
  return found;
};

export const uniqueSorted = (values: readonly string[]): string[] =>
  [...new Set(values)].toSorted();

// --- tool names ----------------------------------------------------------

/**
 * Words that name where data comes from rather than what it is: a register,
 * a gazette, a publisher. A tool is named for the thing it returns, so the
 * same tool can read a second source without a second name.
 */
export const SOURCE_NAME_WORDS: ReadonlySet<string> = new Set([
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
export const SUPERSEDED_INPUT_NAMES: ReadonlyMap<string, string> = new Map([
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
    inputs
      .filter(
        ({ name, path }) =>
          SUPERSEDED_INPUT_NAMES.has(name) && !Object.hasOwn(exceptions, path),
      )
      .map(
        ({ path, name }) =>
          `${path} (use ${SUPERSEDED_INPUT_NAMES.get(name) ?? "the settled name"})`,
      ),
  );

// --- dates ---------------------------------------------------------------

const DATE_NAME = /^(?:date|as_of)$|^date_(?:from|to|worked|of_birth)$|_date$/u;

const branchesOf = (schema: Record<string, unknown>, keyword: string) => {
  const branches: unknown = schema[keyword];
  return Array.isArray(branches) ? (branches as readonly unknown[]) : [];
};

const isNullBranch = (schema: unknown): boolean =>
  isRecord(schema) && schema["type"] === "null";

/**
 * Whether every value the schema admits, `null` aside, is an ISO calendar
 * date. One alternative that takes any string admits any string, so each
 * alternative of a union has to enforce the format itself; an intersection
 * enforces it when one of its members does.
 */
export const declaresCalendarDate = (schema: unknown): boolean => {
  if (!isRecord(schema)) {
    return false;
  }
  if (schema["format"] === "date") {
    return true;
  }
  if (branchesOf(schema, "allOf").some(declaresCalendarDate)) {
    return true;
  }
  return (["anyOf", "oneOf"] as const).some((keyword) => {
    const alternatives = branchesOf(schema, keyword).filter(
      (branch) => !isNullBranch(branch),
    );
    return alternatives.length > 0 && alternatives.every(declaresCalendarDate);
  });
};

/** Inputs named like a date that admit something other than an ISO date. */
export const nonCalendarDateInputs = (
  inputs: readonly SchemaProperty[],
): string[] =>
  uniqueSorted(
    inputs
      .filter(
        ({ name, schema }) =>
          DATE_NAME.test(name) && !declaresCalendarDate(schema),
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

/**
 * Inputs that continue something other than the next page: a search that was
 * still running hands back a token to collect the same page, not the
 * following one, and an approval token is a person's consent.
 */
const NON_PAGING_TOKENS: ReadonlySet<string> = new Set([
  "approval_token",
  "continuation_token",
]);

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
          /cursor|token$/u.test(name) &&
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
export const WORKSPACE_RECORD_ID_NAMES: ReadonlySet<string> = new Set([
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
 * Output ids whose name is not the one the surface gave that thing. A caller
 * passes back what it was handed, so a payload names an id as the input that
 * takes it does (`matterId` for `matter_id`), or by a name of the output-only
 * list when no input takes it. Three things break that:
 *
 * - a name the inputs replaced (`entityId` for `document_id`);
 * - a name neither list holds;
 * - a workspace record's name on a tool that reads only public law.
 */
export const misnamedOutputIds = ({
  outputs,
  idInputNames,
  outputOnlyIdNames,
  publicReadTools,
}: {
  outputs: readonly SchemaProperty[];
  idInputNames: Readonly<Record<string, unknown>>;
  outputOnlyIdNames: Readonly<Record<string, unknown>>;
  publicReadTools: ReadonlySet<string>;
}): string[] =>
  uniqueSorted(
    outputs
      .filter(({ name, path }) => {
        // A snake_case key is the casing rule's to refuse or admit.
        if (!OUTPUT_ID_NAME.test(name) || name.includes("_")) {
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
export const capabilityInputProperties = (
  catalog: readonly unknown[],
): SchemaProperty[] => {
  const found: SchemaProperty[] = [];
  for (const entry of catalog) {
    if (!isRecord(entry) || !isRecord(entry["inputSchema"])) {
      continue;
    }
    const id = String(entry["id"]);
    for (const [part, schema] of Object.entries(entry["inputSchema"])) {
      if (part === "$defs" && isRecord(schema)) {
        for (const [name, definition] of Object.entries(schema)) {
          collectProperties(definition, `${id}.$defs.${name}`, 0, found);
        }
      } else {
        collectProperties(schema, `${id}.${part}`, 0, found);
      }
    }
  }
  return found;
};

/**
 * Names a capability input may not carry, with the name to use. Capability
 * inputs are camelCase, and a caller that learned `query`, `dateFrom` and
 * `cursor` on one capability sends them to the next.
 */
export const SUPERSEDED_CAPABILITY_INPUT_NAMES: ReadonlyMap<string, string> =
  new Map([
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

// --- echoed inputs -------------------------------------------------------

/** An output subtree that is another call's input, and where it goes. */
export type EchoedSubtree = {
  /** The tool that takes the echo. */
  tool: string;
  /** The input it is passed as; absent when it is the whole arguments. */
  at?: string | undefined;
  /** Keys the echo carries that the receiving input does not take. */
  readOnly?: readonly string[] | undefined;
};

/**
 * What an echoed subtree declares that the call it is copied into does not
 * take. An echo exists so the caller copies it instead of inferring the
 * names, so a key the receiver would refuse is a call that fails as written.
 * Each answer names the echoed path and what is wrong with it.
 */
export const echoedSubtreeGaps = ({
  outputs,
  inputs,
  echoes,
}: {
  outputs: readonly SchemaProperty[];
  inputs: readonly SchemaProperty[];
  echoes: Readonly<Record<string, EchoedSubtree>>;
}): string[] => {
  const taken = new Set(inputs.map(({ path }) => path));
  const tools = new Set(
    inputs.map(({ path }) => path.slice(0, path.indexOf("."))),
  );
  return Object.entries(echoes).flatMap(([subtree, echo]) => {
    const root = echo.at === undefined ? echo.tool : `${echo.tool}.${echo.at}`;
    if (!tools.has(echo.tool) || (echo.at !== undefined && !taken.has(root))) {
      return [`${subtree} (no input ${root} takes it)`];
    }
    const readOnly = new Set(echo.readOnly);
    const echoed = uniqueSorted(
      outputs
        .filter(({ path }) => path.startsWith(`${subtree}.`))
        .map(({ path }) => path.slice(subtree.length + 1)),
    );
    const refused = echoed
      .filter((key) => !readOnly.has(key) && !taken.has(`${root}.${key}`))
      .map((key) => `${subtree}.${key} (${root} takes no ${key})`);
    // A key that is taken, or no longer echoed, is not read-only any more.
    const stale = [...readOnly]
      .filter((key) => taken.has(`${root}.${key}`) || !echoed.includes(key))
      .map((key) => `${subtree}.${key} (listed read-only without need)`);
    return [...refused, ...stale];
  });
};
