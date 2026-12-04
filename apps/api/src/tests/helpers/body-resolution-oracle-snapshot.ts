import path from "node:path";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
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
export const oracleComparableHtml = (html: string): string =>
  html.replaceAll(CLASS_ATTRIBUTE, "");

const surfaceWithWebViews = v.looseObject({
  web: v.array(v.looseObject({ html: v.string() })),
});

/**
 * A captured surface output with every web view passed through
 * `oracleComparableHtml`. Outputs without web views (a missing decision)
 * carry no markup and compare as they are.
 */
export const oracleComparableSurface = (value: unknown): unknown => {
  const parsed = v.safeParse(surfaceWithWebViews, value);
  if (!parsed.success) {
    return value;
  }
  return {
    ...parsed.output,
    web: parsed.output.web.map((view) => ({
      ...view,
      html: oracleComparableHtml(view.html),
    })),
  };
};
