import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { COUNTRY_INPUT_MAX_CHARS } from "./country";
import { AGENT_INPUT_REFUSAL_REASON } from "./normalized";
import { wordSchemaRefusal } from "./refusal";
import {
  AGENT_INPUT_NORMALIZATION_KEY,
  AGENT_INPUT_NORMALIZATION_KIND,
  normalizeAgentInput,
} from "./schema";

const ADMITTED_COUNTRY_POOL = [
  "CZE",
  "SVK",
  "POL",
  "HUN",
  "AUT",
  "DEU",
  "EU",
] as const;

const FORBIDDEN_VALIDATOR_WORDS = [
  "Invalid key",
  "Invalid type",
  "Expected",
  "received",
  "undefined",
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validate a normalized object against a simple property JSON Schema. */
const matchesJsonSchema = (
  schema: Record<string, unknown>,
  value: unknown,
): boolean => {
  if (!isRecord(value)) {
    return false;
  }
  const props = schema["properties"];
  if (typeof props !== "object" || props === null) {
    return true;
  }
  for (const [key, prop] of Object.entries(props)) {
    if (!isRecord(prop)) {
      continue;
    }
    const entry = value[key];
    if (Array.isArray(prop["enum"]) && !prop["enum"].includes(entry)) {
      return false;
    }
    if (prop["type"] === "string") {
      if (typeof entry !== "string") {
        return false;
      }
      if (
        typeof prop["maxLength"] === "number" &&
        entry.length > prop["maxLength"]
      ) {
        return false;
      }
      if (
        typeof prop["minLength"] === "number" &&
        entry.length < prop["minLength"]
      ) {
        return false;
      }
    }
    if (prop["type"] === "integer" || prop["type"] === "number") {
      if (typeof entry !== "number" || !Number.isFinite(entry)) {
        return false;
      }
      if (prop["type"] === "integer" && !Number.isInteger(entry)) {
        return false;
      }
      if (typeof prop["minimum"] === "number" && entry < prop["minimum"]) {
        return false;
      }
      if (typeof prop["maximum"] === "number" && entry > prop["maximum"]) {
        return false;
      }
    }
  }
  return true;
};

describe("wordSchemaRefusal properties", () => {
  test("every enum value listed in a hint passes normalizeAgentInput and the schema", async () => {
    await assertProperty(
      "every enum value listed in a hint passes normalizeAgentInput and the schema",
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/u), {
          minLength: 1,
          maxLength: 6,
        }),
        (values) => {
          const jsonSchema = {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: values,
                description: "Item kind",
              },
            },
            required: ["kind"],
          };
          const refusal = wordSchemaRefusal(jsonSchema, [
            { path: "kind", reason: AGENT_INPUT_REFUSAL_REASON.unrecognized },
          ]);

          for (const forbidden of FORBIDDEN_VALIDATOR_WORDS) {
            expect(refusal.message).not.toContain(forbidden);
            expect(refusal.hint).not.toContain(forbidden);
          }

          const listedMatches = [
            ...refusal.hint.matchAll(/"([^"]+)"/gu),
          ].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
          expect(listedMatches.length).toBeGreaterThan(0);

          for (const listed of listedMatches) {
            const normalized = normalizeAgentInput({
              schema: jsonSchema,
              value: { kind: listed },
            });
            expect(normalized.ok).toBe(true);
            if (normalized.ok) {
              expect(matchesJsonSchema(jsonSchema, normalized.value)).toBe(
                true,
              );
            }
          }
        },
      ),
    );
  });

  test("every admitted country and example in a hint passes normalizeAgentInput and the schema", async () => {
    await assertProperty(
      "every admitted country and example in a hint passes normalizeAgentInput and the schema",
      fc.property(
        fc.uniqueArray(fc.constantFrom(...ADMITTED_COUNTRY_POOL), {
          minLength: 1,
          maxLength: ADMITTED_COUNTRY_POOL.length,
        }),
        (admitted) => {
          const jsonSchema = {
            type: "object",
            properties: {
              country: {
                type: "string",
                maxLength: COUNTRY_INPUT_MAX_CHARS,
                description: "Corpus country",
                [AGENT_INPUT_NORMALIZATION_KEY]: {
                  kind: AGENT_INPUT_NORMALIZATION_KIND.country,
                  country: {
                    spelling: "alpha-3",
                    admitted,
                  },
                },
              },
            },
            required: ["country"],
          };
          const refusal = wordSchemaRefusal(jsonSchema, [
            { path: "country", reason: AGENT_INPUT_REFUSAL_REASON.missing },
          ]);

          const supportedMatch = /Supported:\s*([A-Z, ]+)\./u.exec(
            refusal.hint,
          );
          expect(supportedMatch).not.toBeNull();
          const listedCodes = (supportedMatch?.[1] ?? "")
            .split(",")
            .map((code) => code.trim())
            .filter((code) => code.length > 0);
          expect(listedCodes).toEqual(admitted);

          for (const code of listedCodes) {
            const normalized = normalizeAgentInput({
              schema: jsonSchema,
              value: { country: code },
            });
            expect(normalized.ok).toBe(true);
            if (normalized.ok) {
              expect(matchesJsonSchema(jsonSchema, normalized.value)).toBe(
                true,
              );
              expect<readonly unknown[]>(admitted).toContain(
                isRecord(normalized.value)
                  ? normalized.value["country"]
                  : undefined,
              );
            }
          }

          const quotedExamples = [
            ...refusal.hint.matchAll(/"([^"]+)"/gu),
          ].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
          for (const example of quotedExamples) {
            const normalized = normalizeAgentInput({
              schema: jsonSchema,
              value: { country: example },
            });
            expect(normalized.ok).toBe(true);
            if (normalized.ok) {
              expect(matchesJsonSchema(jsonSchema, normalized.value)).toBe(
                true,
              );
              expect<readonly unknown[]>(admitted).toContain(
                isRecord(normalized.value)
                  ? normalized.value["country"]
                  : undefined,
              );
            }
          }

          if (admitted.includes("EU") && admitted.length > 1) {
            expect(refusal.hint).toContain("or EU");
          }
        },
      ),
    );
  });

  test("every numeric bound listed in a hint passes normalizeAgentInput and the schema", async () => {
    await assertProperty(
      "every numeric bound listed in a hint passes normalizeAgentInput and the schema",
      fc.property(
        fc
          .tuple(
            fc.integer({ min: -1000, max: 1000 }),
            fc.integer({ min: 0, max: 1000 }),
            fc.constantFrom("integer", "number"),
          )
          .map(([min, span, type]) => ({ min, max: min + span, type })),
        ({ min, max, type }) => {
          const jsonSchema = {
            type: "object",
            properties: {
              limit: {
                type,
                minimum: min,
                maximum: max,
                description: "Page size",
              },
            },
            required: ["limit"],
          };
          const refusal = wordSchemaRefusal(jsonSchema, [
            { path: "limit", reason: AGENT_INPUT_REFUSAL_REASON.outOfRange },
          ]);

          const rangeMatch = /(-?\d+)\.\.(-?\d+)/u.exec(refusal.hint);
          expect(rangeMatch).not.toBeNull();
          for (const bound of [
            Number(rangeMatch?.[1]),
            Number(rangeMatch?.[2]),
          ]) {
            const normalized = normalizeAgentInput({
              schema: jsonSchema,
              value: { limit: bound },
            });
            expect(normalized.ok).toBe(true);
            if (normalized.ok) {
              expect(matchesJsonSchema(jsonSchema, normalized.value)).toBe(
                true,
              );
            }
          }
        },
      ),
    );
  });

  test("unknown parameter names a clear nearest declared key, lists declared keys, and preserves dotted keys whole", async () => {
    await assertProperty(
      "unknown parameter names a clear nearest declared key, lists declared keys, and preserves dotted keys whole",
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z]{6,12}$/u), {
          minLength: 2,
          maxLength: 5,
        }),
        (declared) => {
          const properties = Object.fromEntries(
            declared.map((name) => [name, { type: "string" }]),
          );
          const schema = { type: "object", properties };

          const farRefusal = wordSchemaRefusal(schema, [
            {
              path: "zzz_unrelated_999",
              unknownKey: "zzz_unrelated_999",
              parentPath: "",
              reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
            },
          ]);
          expect(farRefusal.message).toContain("`zzz_unrelated_999`");
          for (const name of declared) {
            expect(farRefusal.hint).toContain(`\`${name}\``);
          }

          const dottedRefusal = wordSchemaRefusal(schema, [
            {
              path: "foo.bar",
              unknownKey: "foo.bar",
              parentPath: "",
              reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
            },
          ]);
          expect(dottedRefusal.message).toBe("Unknown parameter: `foo.bar`.");
          expect(dottedRefusal.issues[0].message).toContain("`foo.bar`");
          expect(dottedRefusal.hint).toContain("`foo.bar`:");
        },
      ),
    );

    const schema = {
      type: "object",
      properties: {
        country: { type: "string" },
        queries: { type: "array", items: { type: "string" } },
      },
    };
    const nearMiss = wordSchemaRefusal(schema, [
      {
        path: "contry",
        unknownKey: "contry",
        parentPath: "",
        reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
      },
    ]);
    expect(nearMiss.message).toBe("Unknown parameter: `contry`.");
    expect(nearMiss.issues[0].message).toBe(
      "Unknown parameter `contry`; did you mean `country`?",
    );
    expect(nearMiss.hint).toBe(
      "`contry`: unknown parameter; did you mean `country`?",
    );
  });

  test("annotated string with minLength 1 and maxLength states the limit once and caps long hints", () => {
    const schema = {
      type: "object",
      properties: {
        eli: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Statute ELI, e.g. eli/cz/sb/2012/89.",
          [AGENT_INPUT_NORMALIZATION_KEY]: {
            kind: AGENT_INPUT_NORMALIZATION_KIND.eli,
          },
        },
      },
      required: ["eli"],
    };
    const refusal = wordSchemaRefusal(schema, [
      { path: "eli", reason: AGENT_INPUT_REFUSAL_REASON.wrongType },
    ]);
    expect(refusal.hint).toBe(
      "`eli`: Statute ELI, e.g. eli/cz/sb/2012/89. Type: statute ELI string, 1..256 chars.",
    );
    expect(refusal.hint.match(/256/gu)?.length).toBe(1);

    const manyNames = Array.from({ length: 20 }, (_, i) => `field_${i}`);
    const manySchema = {
      type: "object",
      properties: Object.fromEntries(
        manyNames.map((name) => [
          name,
          {
            type: "string",
            description:
              "A detailed description of this argument that explains what callers should pass.",
          },
        ]),
      ),
      required: manyNames,
    };
    const [first, ...rest] = manyNames.map((name) => ({
      path: name,
      reason: AGENT_INPUT_REFUSAL_REASON.missing,
    }));
    if (first === undefined) {
      throw new Error("expected issues");
    }
    const capped = wordSchemaRefusal(manySchema, [first, ...rest]);
    for (const name of manyNames) {
      expect(capped.message).toContain(`\`${name}\``);
    }
    expect(capped.hint).toContain("more arguments; see issues[]).");
    expect(capped.hint.length).toBeLessThan(1400);
  });
});
