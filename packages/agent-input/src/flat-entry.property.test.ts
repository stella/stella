import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { readFlatEntryAsBatch } from "./flat-entry";

const name = fc.stringMatching(/^[a-z][a-z_]{0,8}$/u);

// A tool schema with top-level arguments and one array of objects, the two
// name sets disjoint, so each sent key belongs to exactly one place.
const batchToolArb = fc
  .uniqueArray(name, { minLength: 3, maxLength: 10 })
  .chain((names) =>
    fc.integer({ min: 1, max: names.length - 2 }).map((cut) => ({
      batch: names[0] ?? "",
      topLevel: names.slice(1, cut + 1),
      fields: names.slice(cut + 1),
    })),
  )
  .map(({ batch, topLevel, fields }) => ({
    batch,
    topLevel,
    fields,
    schema: {
      type: "object",
      properties: {
        ...Object.fromEntries(topLevel.map((key) => [key, { type: "string" }])),
        [batch]: {
          type: "array",
          items: {
            type: "object",
            properties: Object.fromEntries(
              fields.map((key) => [key, { type: "string" }]),
            ),
          },
        },
      },
      required: [batch],
    },
  }));

const pick = (keys: readonly string[], minLength: number) =>
  fc
    .subarray([...keys], { minLength })
    .map((chosen) =>
      Object.fromEntries(chosen.map((key) => [key, `value of ${key}`])),
    );

describe("readFlatEntryAsBatch", () => {
  test("entry fields sent at the top level read as a batch of that one entry", () => {
    assertProperty(
      "entry fields sent at the top level read as a batch of that one entry",
      fc.property(
        batchToolArb.chain((tool) =>
          fc.tuple(
            fc.constant(tool),
            pick(tool.topLevel, 0),
            pick(tool.fields, 1),
          ),
        ),
        ([{ batch, schema }, rest, entry]) => {
          const read = readFlatEntryAsBatch({
            schema,
            value: { ...rest, ...entry },
          });
          expect(read).toMatchObject({
            type: "batch",
            value: { ...rest, [batch]: [entry] },
          });
          // A fixed point: the batch it produced is read as sent.
          if (read.type === "batch") {
            expect(readFlatEntryAsBatch({ schema, value: read.value })).toEqual(
              { type: "as_sent" },
            );
          }
        },
      ),
    );
  });

  test("a call with a key neither place declares, or with the array already sent, is read as sent", () => {
    assertProperty(
      "a call with a key neither place declares, or with the array already sent, is read as sent",
      fc.property(
        batchToolArb.chain((tool) =>
          fc.tuple(fc.constant(tool), pick(tool.fields, 1), fc.boolean()),
        ),
        ([{ batch, schema }, entry, sendsBatch]) => {
          const value = sendsBatch
            ? { ...entry, [batch]: [] }
            : { ...entry, "0-not-declared": "x" };
          expect(readFlatEntryAsBatch({ schema, value })).toEqual({
            type: "as_sent",
          });
        },
      ),
    );
  });

  test("a tool with two arrays of objects is read as sent", () => {
    const fields = { type: "object", properties: { eli: { type: "string" } } };
    expect(
      readFlatEntryAsBatch({
        schema: {
          type: "object",
          properties: {
            items: { type: "array", items: fields },
            others: { type: "array", items: fields },
          },
        },
        value: { eli: "x" },
      }),
    ).toEqual({ type: "as_sent" });
  });

  test("a prototype key is not a declared field", () => {
    expect(
      readFlatEntryAsBatch({
        schema: {
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                properties: { eli: { type: "string" } },
              },
            },
          },
        },
        value: { constructor: "x" },
      }),
    ).toEqual({ type: "as_sent" });
  });
});
