import path from "node:path";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { DOCUMENT_WINDOW_KIND } from "@stll/legal-ast/document-window";
import { sha256Hex } from "@stll/sha256/bun";

export const canonicalOracleJson = (value: unknown): string =>
  JSON.stringify(value, (_key: string, item: unknown): unknown =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).toSorted(([a], [b]) => compareCodeUnit(a, b)),
        )
      : item,
  );

export const bodyOracleFingerprint = (value: unknown): string =>
  sha256Hex(canonicalOracleJson(value));

export const oracleTextToken = (text: string): [string, number] => [
  sha256Hex(text).slice(0, 32),
  text.length,
];

/**
 * The synthetic matrix replays in fixed slices, one worker process per slice.
 * Cells are dealt in adjacent pairs so each slice receives the same mix of
 * rendered and redacted coordinates.
 */
export const BODY_ORACLE_SHARD_COUNT = 4;
export const BODY_ORACLE_SHARD_ENV = "BODY_ORACLE_SHARD";
export const bodyOracleShardOf = (cellIndex: number): number =>
  Math.floor(cellIndex / 2) % BODY_ORACLE_SHARD_COUNT;

export const oracleResultDirectory = (pid: number): string =>
  path.resolve(
    import.meta.dir,
    "../../../../../.cache",
    `body-resolution-oracle-${pid}`,
  );

export const normalizedOracleIdentity = (value: unknown, id: string): unknown =>
  JSON.parse(canonicalOracleJson(value).replaceAll(id, "$decision"));

// React's server renderer double-quotes every attribute and escapes `"` in
// text and attribute values, so this matches only real `class` attributes.
const CLASS_ATTRIBUTE = /\sclass="[^"]*"/gu;

/**
 * Reader markup reduced to the visible content this oracle owns: text,
 * element structure, ids, anchors, aria-* and data-* attributes. Styling
 * (`class`) is owned by the UI suites and deliberately left out.
 */
const oracleComparableHtml = (html: string): string =>
  html.replaceAll(CLASS_ATTRIBUTE, "");

const surfaceWithWebViews = v.looseObject({
  web: v.array(v.looseObject({ html: v.string() })),
  wireResponse: v.optional(v.unknown()),
});

const wholeReadResponse = v.looseObject({
  documentWindow: v.strictObject({
    kind: v.literal(DOCUMENT_WINDOW_KIND.whole),
  }),
});

/**
 * The API response without the window of a whole read. The window says how
 * much of the document a read carries, not what the reader shows, and every
 * recorded read is whole; a head read keeps its window and differs.
 */
const oracleComparableResponse = (response: unknown): unknown => {
  const parsed = v.safeParse(wholeReadResponse, response);
  if (!parsed.success) {
    return response;
  }
  const { documentWindow: _whole, ...rest } = parsed.output;
  return rest;
};

/**
 * A captured surface output with every web view passed through
 * `oracleComparableHtml` and the API response through
 * `oracleComparableResponse`. Outputs without web views (a missing decision)
 * carry no markup and compare as they are.
 */
export const oracleComparableSurface = (value: unknown): unknown => {
  const parsed = v.safeParse(surfaceWithWebViews, value);
  if (!parsed.success) {
    return value;
  }
  return {
    ...parsed.output,
    ...(parsed.output.wireResponse === undefined
      ? {}
      : { wireResponse: oracleComparableResponse(parsed.output.wireResponse) }),
    web: parsed.output.web.map((view) => ({
      ...view,
      html: oracleComparableHtml(view.html),
    })),
  };
};
