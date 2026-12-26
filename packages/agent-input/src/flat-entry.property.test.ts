import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { readFlatEntryAsBatch } from "./flat-entry";

const name = fc.stringMatching(/^[a-z][a-z_]{0,8}$/u);

const stringFields = (keys: readonly string[]) =>
  Object.fromEntries(keys.map((key) => [key, { type: "string" }]));

/** How a schema may spell "an array of these entries". */
const ARRAY_SPELLINGS = ["inline", "nullable", "ref"] as const;

// A tool schema with top-level arguments and one array of objects. `shared`
// names are declared in both places; the rest of each side is its own.
const batchToolArb = fc
  .uniqueArray(name, { minLength: 4, maxLength: 12 })
  .chain((names) =>
    fc
      .tuple(
        fc.integer({ min: 1, max: names.length - 3 }),
        fc.integer({ min: 0, max: 1 }),
        fc.constantFrom(...ARRAY_SPELLINGS),
      )
      .map(([cut, sharedCount, spelling]) => {
        const batch = names[0] ?? "";
        const topLevel = names.slice(1, cut + 1);
        const own = names.slice(cut + 1);
        const shared = topLevel.slice(0, sharedCount);
        const fields = [...own, ...shared];
        const entry = { type: "object", properties: stringFields(fields) };
        const array = { type: "array", items: entry };
        const batchSchema = {
          inline: array,
          nullable: { anyOf: [array, { type: "null" }] },
          ref: { $ref: "#/$defs/batch" },
        }[spelling];
        return {
          batch,
          topLevel,
          own,
          shared,
          schema: {
            type: "object",
            properties: { ...stringFields(topLevel), [batch]: batchSchema },
            required: [batch],
            additionalProperties: false,
            $defs: { batch: array },
          },
        };
      }),
  );

const pick = (keys: readonly string[], minLength: number) =>
  fc
    .subarray([...keys], { minLength })
    .map((chosen) =>
      Object.fromEntries(chosen.map((key) => [key, `value of ${key}`])),
    );

describe("readFlatEntryAsBatch", () => {
  test("entry fields sent at the top level read as a batch of that one entry", async () => {
    await assertProperty(
      "entry fields sent at the top level read as a batch of that one entry",
      fc.property(
        batchToolArb.chain((tool) =>
          fc.tuple(
            fc.constant(tool),
            pick(
              tool.topLevel.filter((key) => !tool.shared.includes(key)),
              0,
            ),
            pick(tool.own, 1),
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

  test("a sent key that is both an argument and an entry field asks instead of splitting the entry", async () => {
    await assertProperty(
      "a sent key that is both an argument and an entry field asks instead of splitting the entry",
      fc.property(
        batchToolArb
          .filter((tool) => tool.shared.length > 0)
          .chain((tool) => fc.tuple(fc.constant(tool), pick(tool.own, 1))),
        ([{ shared, schema }, entry]) => {
          const key = shared[0] ?? "";
          expect(
            readFlatEntryAsBatch({
              schema,
              value: { [key]: "x", ...entry },
            }),
          ).toMatchObject({
            type: "ask",
            issue: { path: key, reason: "ambiguous" },
          });
        },
      ),
    );
  });

  test("a call with a key neither place declares, or with the array already sent, is read as sent", async () => {
    await assertProperty(
      "a call with a key neither place declares, or with the array already sent, is read as sent",
      fc.property(
        batchToolArb.chain((tool) =>
          fc.tuple(fc.constant(tool), pick(tool.own, 1), fc.boolean()),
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

  const entry = { type: "object", properties: { eli: { type: "string" } } };
  const array = { type: "array", items: entry };

  test.each([
    ["inline", array],
    ["nullable", { anyOf: [array, { type: "null" }] }],
    ["one of", { oneOf: [array, { type: "string" }] }],
    ["referenced", { $ref: "#/$defs/other" }],
  ])(
    "a tool with a second array of objects (%s) is read as sent",
    (_, second) => {
      expect(
        readFlatEntryAsBatch({
          schema: {
            type: "object",
            properties: { items: array, others: second },
            additionalProperties: false,
            $defs: { other: array },
          },
          value: { eli: "x" },
        }),
      ).toEqual({ type: "as_sent" });
    },
  );

  test.each([
    ["absent", {}],
    ["true", { additionalProperties: true }],
    ["a schema", { additionalProperties: { type: "string" } }],
  ])("a tool that admits other keys (%s) is read as sent", (_, extra) => {
    expect(
      readFlatEntryAsBatch({
        schema: { type: "object", properties: { items: array }, ...extra },
        value: { eli: "x" },
      }),
    ).toEqual({ type: "as_sent" });
  });

  test("an array of two entry shapes is read as sent", () => {
    expect(
      readFlatEntryAsBatch({
        schema: {
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                anyOf: [
                  entry,
                  { type: "object", properties: { id: { type: "string" } } },
                ],
              },
            },
          },
          additionalProperties: false,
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
          properties: { items: array },
          additionalProperties: false,
        },
        value: { constructor: "x" },
      }),
    ).toEqual({ type: "as_sent" });
  });
});
