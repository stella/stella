import { panic } from "better-result";

import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_ABSENCE_KEY,
} from "@stll/agent-input";
import { OPAQUE_CURSOR_KEYWORD } from "@stll/api-contract/opaque-cursor";

import { isRecord } from "@/api/lib/type-guards";
import type { McpToolInputSchema } from "@/api/mcp/constants";

/** Where in an input schema an opaque cursor sits, as keys from its root. */
type SchemaPath = readonly string[];

/** A keyword the listing leaves out, where it stood and what it said. */
type InputMarker = {
  path: SchemaPath;
  keyword: string;
  value: unknown;
};

/**
 * The markers of each tool input, keyed by the Valibot schema the tool parses
 * with. An opaque cursor's marker tells the released surface check that a
 * cursor's shorter bound refuses only cursors issued before it; an absence
 * marker tells the input boundary what leaving a property out means. A model
 * has no use for either and every listed character is read at connect, so the
 * advertised schema leaves them out, and the surface export and the boundary
 * put back the ones they read. The key is the source rather than the
 * advertised object, which mode scoping and feature projection copy while
 * keeping the source.
 */
const INPUT_MARKERS = new WeakMap<object, readonly InputMarker[]>();

const ABSENCE_VALUES: ReadonlySet<unknown> = new Set(
  Object.values(AGENT_INPUT_ABSENCE),
);

/** A property that happens to carry a marker's name holds a schema instead. */
const isMarker = (key: string, value: unknown) =>
  (key === OPAQUE_CURSOR_KEYWORD && value === true) ||
  (key === AGENT_INPUT_ABSENCE_KEY && ABSENCE_VALUES.has(value));

const withoutMarkers = (
  value: unknown,
  path: SchemaPath,
  found: InputMarker[],
): unknown => {
  if (Array.isArray(value)) {
    return value.map((item: unknown, index) =>
      withoutMarkers(item, [...path, String(index)], found),
    );
  }
  if (!isRecord(value)) {
    return value;
  }
  for (const [keyword, nested] of Object.entries(value)) {
    if (isMarker(keyword, nested)) {
      found.push({ path, keyword, value: nested });
    }
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, nested]) =>
      isMarker(key, nested)
        ? []
        : [[key, withoutMarkers(nested, [...path, key], found)]],
    ),
  );
};

const isSamePlace = (left: InputMarker, right: InputMarker): boolean =>
  left.keyword === right.keyword &&
  left.path.length === right.path.length &&
  left.path.every((key, at) => key === right.path.at(at));

/**
 * One source can be projected twice (a tool, and an app's contract of its
 * input, which names no absences), so a later projection adds to what an
 * earlier one found instead of replacing it.
 */
const rememberMarkers = (source: object, found: readonly InputMarker[]) => {
  const known = INPUT_MARKERS.get(source);
  if (known === undefined) {
    INPUT_MARKERS.set(source, found);
    return;
  }
  const added = found.filter((marker) => {
    const same = known.find((earlier) => isSamePlace(earlier, marker));
    if (same !== undefined && same.value !== marker.value) {
      return panic(
        `One input schema declares ${marker.path.join(".")} two ways`,
      );
    }
    return same === undefined;
  });
  INPUT_MARKERS.set(source, [...known, ...added]);
};

/**
 * The advertised input schema without its markers, remembering where each
 * stood in `source` for {@link withOpaqueCursorMarkers} and
 * {@link boundaryInputSchema}.
 */
export const advertisedWithoutInputMarkers = (
  schema: McpToolInputSchema,
  source: object,
): McpToolInputSchema => {
  const { properties } = schema;
  if (properties === undefined) {
    return schema;
  }
  const found: InputMarker[] = [];
  const advertised: McpToolInputSchema = {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, property]) => [
        name,
        withoutMarkers(property, ["properties", name], found),
      ]),
    ),
  };
  rememberMarkers(source, found);
  return advertised;
};

const markedAt = (
  value: unknown,
  [key, ...rest]: SchemaPath,
  marker: InputMarker,
): unknown => {
  if (key === undefined) {
    return isRecord(value)
      ? { ...value, [marker.keyword]: marker.value }
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown, at) =>
      String(at) === key ? markedAt(item, rest, marker) : item,
    );
  }
  return isRecord(value) && Object.hasOwn(value, key)
    ? { ...value, [key]: markedAt(value[key], rest, marker) }
    : value;
};

const withMarkers = (
  source: unknown,
  listed: McpToolInputSchema,
  reads: (marker: InputMarker) => boolean,
): McpToolInputSchema => {
  const markers =
    typeof source === "object" && source !== null
      ? INPUT_MARKERS.get(source)?.filter(reads)
      : undefined;
  const { properties } = listed;
  if (
    markers === undefined ||
    markers.length === 0 ||
    properties === undefined
  ) {
    return listed;
  }
  const marked = new Map<string, unknown>(Object.entries(properties));
  for (const marker of markers) {
    const [, name, ...rest] = marker.path;
    if (name !== undefined && marked.has(name)) {
      marked.set(name, markedAt(marked.get(name), rest, marker));
    }
  }
  return { ...listed, properties: Object.fromEntries(marked) };
};

/**
 * `listed` (an advertised projection of the schema derived from `source`)
 * with the opaque-cursor markers it was derived without. A path the
 * projection no longer holds (a feature-scoped property it removed) stays
 * unmarked. A tool without a Valibot source has none.
 */
export const withOpaqueCursorMarkers = (
  source: unknown,
  listed: McpToolInputSchema,
): McpToolInputSchema =>
  withMarkers(
    source,
    listed,
    ({ keyword }) => keyword === OPAQUE_CURSOR_KEYWORD,
  );

/** What the input boundary reads of a tool: the listing and its source. */
export type BoundaryTool = {
  inputSchema: McpToolInputSchema;
  inputSchemaSource?: unknown;
};

/**
 * The schema the input boundary reads a call against: the advertised one with
 * every marker back, so it knows which properties are cursors and which may
 * be left out without narrowing the result.
 */
export const boundaryInputSchema = ({
  inputSchema,
  inputSchemaSource,
}: BoundaryTool): McpToolInputSchema =>
  withMarkers(inputSchemaSource, inputSchema, () => true);
