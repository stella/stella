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
