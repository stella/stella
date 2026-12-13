import { expect, test } from "bun:test";
import * as v from "valibot";

import { projectResponseText } from "./project-response-text";
import { responseByteBound } from "./response-byte-bound";
import { boundedString, truncateTextBytes } from "./response-text-bounds";

test("response text projection preserves and bounds every union branch", () => {
  const short = { type: "short", maxBytes: 8 } as const;
  const long = { type: "long", maxBytes: 16 } as const;
  const shortSchema = v.object({
    type: v.literal(short.type),
    text: boundedString(short.maxBytes),
  });
  const longSchema = v.object({
    type: v.literal(long.type),
    text: boundedString(long.maxBytes),
  });
  const schemas = [
    v.union([shortSchema, longSchema]),
    v.variant("type", [shortSchema, longSchema]),
  ];

  for (const schema of schemas) {
    for (const branch of [short, long]) {
      for (const text of ["😀ř", "e\u0301", '\u0000"\\', "\ud800"]) {
        const input = { type: branch.type, text: text.repeat(100) };
        const projected = projectResponseText(input, schema);
        expect(projected).toEqual({
          type: branch.type,
          text: truncateTextBytes(input.text, branch.maxBytes),
        });
        expect(v.is(schema, projected)).toBe(true);
        expect(
          Buffer.byteLength(JSON.stringify(projected)),
        ).toBeLessThanOrEqual(responseByteBound(schema));
        expect(input.text).toBe(text.repeat(100));
      }
    }
  }
});

test("response text projection picks a branch discriminated by a picklist", () => {
  const schema = v.variant("state", [
    v.object({ state: v.picklist(["current", "delayed"]) }),
    v.object({ state: v.literal("failing"), since: boundedString(8) }),
  ]);
  const input = { state: "failing", since: "ě".repeat(100) };
  const projected = projectResponseText(input, schema);
  expect(projected).toEqual({
    state: "failing",
    since: truncateTextBytes(input.since, 8),
  });
  expect(v.is(schema, projected)).toBe(true);
});

test("response text projection bounds a branch whose optional fixed value is left out", () => {
  const mark = v.optional(v.literal("stale"));
  const schema = v.variant("state", [
    v.object({ mark, state: v.literal("current"), at: boundedString(8) }),
    v.object({ mark, state: v.literal("failing"), since: boundedString(16) }),
  ]);
  const text = "ě".repeat(100);
  for (const marked of [{}, { mark: undefined }, { mark: "stale" }] as const) {
    expect(
      projectResponseText({ ...marked, state: "current", at: text }, schema),
    ).toEqual({ ...marked, state: "current", at: truncateTextBytes(text, 8) });
    expect(
      projectResponseText({ ...marked, state: "failing", since: text }, schema),
    ).toEqual({
      ...marked,
      state: "failing",
      since: truncateTextBytes(text, 16),
    });
  }
});

test("response text projection bounds a tuple's positions and its rest", () => {
  const item = v.object({ text: boundedString(8) });
  const schema = v.pipe(v.tupleWithRest([item], item), v.maxLength(3));
  const input = ["😀ř", "é", "\ud800"].map((text) => ({
    text: text.repeat(100),
  }));
  const projected = projectResponseText(input, schema);
  expect(projected).toEqual(
    input.map(({ text }) => ({ text: truncateTextBytes(text, 8) })),
  );
  expect(v.is(schema, projected)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(
    responseByteBound(schema),
  );
});
