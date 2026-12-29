import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

import { AGENT_INPUT_NORMALIZATION_KEY, normalizeAgentInput } from "./schema";

setDefaultTimeout(propertyTestTimeout(10_000));

const schema = {
  type: "object",
  properties: {
    active: { type: "boolean" },
    count: { type: "integer" },
    due: { type: "string", format: "date" },
    status: { type: "string", enum: ["open", "closed"] },
    words: { type: "array", items: { type: "string" } },
    rows: {
      type: "array",
      items: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          level: { type: "integer" },
        },
      },
    },
    filter: {
      type: "string",
      [AGENT_INPUT_NORMALIZATION_KEY]: { kind: "filter" },
    },
  },
};

const inputArb = fc.record({
  active: fc.constantFrom(true, false, "ano", "ne", "YES", "off"),
  count: fc.integer().map(String),
  due: fc
    .date({
      min: new Date(Date.UTC(1900, 0, 1)),
      max: new Date(Date.UTC(2099, 11, 31)),
      noInvalidDate: true,
    })
    .map((date) => date.toISOString().slice(0, 10)),
  status: fc.constantFrom("open", "closed", " OPEN ", "Closed"),
  words: fc.oneof(fc.array(fc.string()), fc.string()),
  rows: fc.array(
    fc.record({
      enabled: fc.constantFrom(true, false, "ano", "ne"),
      level: fc.integer().map(String),
    }),
  ),
  filter: fc.constantFrom("all", "-", " court "),
});

describe("schema normalization", () => {
  test("normalized nested inputs are fixed points", async () => {
    await assertProperty(
      "normalized nested inputs are fixed points",
      fc.property(inputArb, (value) => {
        const first = normalizeAgentInput({ schema, value });
        expect(first.ok).toBe(true);
        if (!first.ok) {
          return;
        }

        const second = normalizeAgentInput({ schema, value: first.value });
        expect(second).toEqual({ ok: true, value: first.value, notes: [] });
      }),
      { numRuns: 150, seed: propertySeed() },
    );
  });

  test("integer fields accept whole numbers and their string spellings", async () => {
    await assertProperty(
      "integer fields accept whole numbers and their string spellings",
      fc.property(fc.integer(), (value) => {
        for (const spelling of [value, String(value)]) {
          expect(
            normalizeAgentInput({
              schema: { type: "integer" },
              value: spelling,
            }),
          ).toMatchObject({ ok: true, value });
        }
      }),
      { numRuns: 150, seed: propertySeed() },
    );
  });

  test("integer fields reject fractional numbers", async () => {
    await assertProperty(
      "integer fields reject fractional numbers",
      fc.property(
        fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true }),
        (value) => {
          fc.pre(!Number.isInteger(value));
          const result = normalizeAgentInput({
            schema: { type: "integer" },
            value,
          });
          expect(result.ok).toBe(false);
          expect(!result.ok && result.issues.at(0)?.expected).toBe(
            "a whole number",
          );
        },
      ),
      { numRuns: 150, seed: propertySeed() },
    );
  });
});

describe("the declared list of strings", () => {
  const read = (value: unknown, annotation: Record<string, unknown>) =>
    normalizeAgentInput({
      schema: {
        type: "object",
        properties: {
          words: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 20 },
            maxItems: 5,
            ...annotation,
          },
        },
      },
      value: { words: value },
    });
  const declared = {
    [AGENT_INPUT_NORMALIZATION_KEY]: { kind: "string-list" },
  };
  const stringsArb = fc.array(fc.string(), { maxLength: 8 });

  test("a string or a list reads the same declared and undeclared", async () => {
    await assertProperty(
      "a string or a list reads the same declared and undeclared",
      fc.property(
        fc.oneof(
          fc.string(),
          stringsArb,
          stringsArb.map((items) => items.join(", ")),
          stringsArb.map((items) => JSON.stringify(items)),
          fc.array(fc.jsonValue(), { maxLength: 8 }),
        ),
        (value) => {
          expect(read(value, declared)).toEqual(read(value, {}));
        },
      ),
      { numRuns: 500 },
    );
  });

  test("a declared list refuses what is neither a string nor a list", async () => {
    await assertProperty(
      "a declared list refuses what is neither a string nor a list",
      fc.property(fc.jsonValue(), (value) => {
        fc.pre(typeof value !== "string" && !Array.isArray(value));
        expect(read(value, declared)).toMatchObject({
          ok: false,
          issues: [{ path: "words", reason: "wrong_type" }],
        });
      }),
      { numRuns: 200 },
    );
  });
});
