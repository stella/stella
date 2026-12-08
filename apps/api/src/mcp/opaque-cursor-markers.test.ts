import { describe, expect, test } from "bun:test";

import { OPAQUE_CURSOR_KEYWORD } from "@stll/api-contract/opaque-cursor";

import type { McpToolInputSchema } from "@/api/mcp/constants";
import {
  advertisedWithoutOpaqueCursorMarkers,
  withOpaqueCursorMarkers,
} from "@/api/mcp/opaque-cursor-markers";

const cursor = {
  type: "string",
  maxLength: 512,
  [OPAQUE_CURSOR_KEYWORD]: true,
};
const { [OPAQUE_CURSOR_KEYWORD]: _marker, ...unmarkedCursor } = cursor;

const derived: McpToolInputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    cursor,
    items: {
      type: "array",
      items: {
        type: "object",
        properties: { text_cursor: cursor, ref: { type: "string" } },
      },
    },
    // A property named like the keyword is a schema, never the marker.
    [OPAQUE_CURSOR_KEYWORD]: { type: "string" },
  },
};

// Stands for the Valibot schema a tool parses with; only its identity counts.
const source = {};

describe("opaque cursor markers", () => {
  test("the listing drops every marker and the export restores each in place", () => {
    const advertised = advertisedWithoutOpaqueCursorMarkers(derived, source);

    expect(JSON.stringify(advertised)).not.toContain(
      `"${OPAQUE_CURSOR_KEYWORD}":true`,
    );
    expect(advertised.properties?.["cursor"]).toEqual(unmarkedCursor);
    expect(advertised.properties?.[OPAQUE_CURSOR_KEYWORD]).toEqual({
      type: "string",
    });
    expect(withOpaqueCursorMarkers(source, advertised)).toEqual(derived);
  });

  test("a projection keeps the markers of what it still lists, and only those", () => {
    const advertised = advertisedWithoutOpaqueCursorMarkers(derived, source);
    const { cursor: _removed, ...rest } = advertised.properties ?? {};
    const listed: McpToolInputSchema = {
      ...advertised,
      properties: { ...rest, page_cursor: unmarkedCursor },
    };

    expect(withOpaqueCursorMarkers(source, listed)).toEqual({
      ...derived,
      properties: {
        items: derived.properties?.["items"],
        [OPAQUE_CURSOR_KEYWORD]: { type: "string" },
        page_cursor: unmarkedCursor,
      },
    });
  });

  test("a tool without a derived source gains no marker", () => {
    const advertised = advertisedWithoutOpaqueCursorMarkers(derived, {});
    expect(withOpaqueCursorMarkers({}, advertised)).toBe(advertised);
    expect(withOpaqueCursorMarkers(undefined, advertised)).toBe(advertised);
  });

  test("a copy of the advertised schema, as mode scoping makes, keeps its markers", () => {
    const advertised = advertisedWithoutOpaqueCursorMarkers(derived, source);
    expect(
      withOpaqueCursorMarkers(source, structuredClone(advertised)),
    ).toEqual(derived);
  });
});
