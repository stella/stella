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

describe("opaque cursor markers", () => {
  test("the listing drops every marker and the export restores each in place", () => {
    const advertised = advertisedWithoutOpaqueCursorMarkers(derived);

    expect(JSON.stringify(advertised)).not.toContain(
      `"${OPAQUE_CURSOR_KEYWORD}":true`,
    );
    expect(advertised.properties?.["cursor"]).toEqual(unmarkedCursor);
    expect(advertised.properties?.[OPAQUE_CURSOR_KEYWORD]).toEqual({
      type: "string",
    });
    expect(withOpaqueCursorMarkers(advertised, advertised)).toEqual(derived);
  });

  test("a projection keeps the markers of what it still lists, and only those", () => {
    const advertised = advertisedWithoutOpaqueCursorMarkers(derived);
    const { cursor: _removed, ...rest } = advertised.properties ?? {};
    const listed: McpToolInputSchema = {
      ...advertised,
      properties: { ...rest, page_cursor: unmarkedCursor },
    };

    expect(withOpaqueCursorMarkers(advertised, listed)).toEqual({
      ...derived,
      properties: {
        items: derived.properties?.["items"],
        [OPAQUE_CURSOR_KEYWORD]: { type: "string" },
        page_cursor: unmarkedCursor,
      },
    });
  });

  test("a schema the converter did not derive gains no marker", () => {
    expect(withOpaqueCursorMarkers(derived, derived)).toBe(derived);
  });
});
