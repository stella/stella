import { OPAQUE_CURSOR_KEYWORD } from "@stll/api-contract/opaque-cursor";

import { isRecord } from "@/api/lib/type-guards";
import type { McpToolInputSchema } from "@/api/mcp/constants";

/** Where in an input schema an opaque cursor sits, as keys from its root. */
type SchemaPath = readonly string[];

/**
 * The opaque cursors of each tool input, keyed by the Valibot schema the
 * tool parses with. The marker tells the released surface check that a
 * cursor's shorter bound refuses only cursors issued before it; a model has
 * no use for it and every listed character is read at connect, so the
 * advertised schema leaves it out and the surface export puts it back. The
 * key is the source rather than the advertised object, which mode scoping and
 * feature projection copy while keeping the source.
 */
const OPAQUE_CURSOR_PATHS = new WeakMap<object, readonly SchemaPath[]>();

const isMarker = (key: string, value: unknown) =>
  key === OPAQUE_CURSOR_KEYWORD && value === true;

const withoutMarkers = (
  value: unknown,
  path: SchemaPath,
  found: SchemaPath[],
): unknown => {
  if (Array.isArray(value)) {
    return value.map((item: unknown, index) =>
      withoutMarkers(item, [...path, String(index)], found),
    );
  }
  if (!isRecord(value)) {
    return value;
  }
  if (Object.entries(value).some(([key, nested]) => isMarker(key, nested))) {
    found.push(path);
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, nested]) =>
      isMarker(key, nested)
        ? []
        : [[key, withoutMarkers(nested, [...path, key], found)]],
    ),
  );
};

/**
 * The advertised input schema without opaque-cursor markers, remembering
 * where each stood in `source` for {@link withOpaqueCursorMarkers}.
 */
export const advertisedWithoutOpaqueCursorMarkers = (
  schema: McpToolInputSchema,
  source: object,
): McpToolInputSchema => {
  const { properties } = schema;
  if (properties === undefined) {
    return schema;
  }
  const found: SchemaPath[] = [];
  const advertised: McpToolInputSchema = {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, property]) => [
        name,
        withoutMarkers(property, ["properties", name], found),
      ]),
    ),
  };
  OPAQUE_CURSOR_PATHS.set(source, found);
  return advertised;
};

const markedAt = (value: unknown, [key, ...rest]: SchemaPath): unknown => {
  if (key === undefined) {
    return isRecord(value)
      ? { ...value, [OPAQUE_CURSOR_KEYWORD]: true }
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown, at) =>
      String(at) === key ? markedAt(item, rest) : item,
    );
  }
  return isRecord(value) && Object.hasOwn(value, key)
    ? { ...value, [key]: markedAt(value[key], rest) }
    : value;
};

const markedAtEach = (
  value: unknown,
  paths: readonly SchemaPath[] | undefined,
) => {
  if (paths === undefined) {
    return value;
  }
  let marked = value;
  for (const path of paths) {
    marked = markedAt(marked, path);
  }
  return marked;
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
): McpToolInputSchema => {
  const paths =
    typeof source === "object" && source !== null
      ? OPAQUE_CURSOR_PATHS.get(source)
      : undefined;
  const { properties } = listed;
  if (paths === undefined || paths.length === 0 || properties === undefined) {
    return listed;
  }
  const pathsByProperty = new Map<string, SchemaPath[]>();
  for (const [, name, ...rest] of paths) {
    if (name === undefined) {
      continue;
    }
    const known = pathsByProperty.get(name);
    if (known === undefined) {
      pathsByProperty.set(name, [rest]);
    } else {
      known.push(rest);
    }
  }
  return {
    ...listed,
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, property]) => [
        name,
        markedAtEach(property, pathsByProperty.get(name)),
      ]),
    ),
  };
};
