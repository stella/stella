import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { normalizeCountry } from "./country";
import { AGENT_INPUT_REFUSAL_REASON } from "./normalized";
import { wordSchemaRefusal } from "./refusal";
import {
  AGENT_INPUT_NORMALIZATION_KEY,
  AGENT_INPUT_NORMALIZATION_KIND,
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

describe("wordSchemaRefusal properties", () => {
  test("every enum value listed in a hint is accepted by the schema", () => {
    assertProperty(
      "agent-input.refusal.enum-values-accepted",
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/u), {
          minLength: 1,
          maxLength: 6,
        }),
        (values) => {
          const schema = {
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
          const refusal = wordSchemaRefusal(schema, [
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
            expect(values).toContain(listed);
          }
        },
      ),
    );
  });

  test("every admitted country listed in a hint is accepted by the schema and country reader", () => {
    assertProperty(
      "agent-input.refusal.admitted-countries-accepted",
      fc.property(
        fc.uniqueArray(fc.constantFrom(...ADMITTED_COUNTRY_POOL), {
          minLength: 1,
          maxLength: ADMITTED_COUNTRY_POOL.length,
        }),
        (admitted) => {
          const schema = {
            type: "object",
            properties: {
              country: {
                type: "string",
                maxLength: 64,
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
          const refusal = wordSchemaRefusal(schema, [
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
            expect(typeof code).toBe("string");
            expect(code.length).toBeLessThanOrEqual(64);
            const read = normalizeCountry(code, {
              spelling: "alpha-3",
              admitted,
            });
            expect(read.ok).toBe(true);
          }

          if (admitted.includes("EU")) {
            expect(refusal.hint).toContain("or EU");
          }
        },
      ),
    );
  });

  test("every numeric bound listed in a hint is accepted by the schema", () => {
    assertProperty(
      "agent-input.refusal.numeric-bounds-accepted",
      fc.property(
        fc
          .tuple(
            fc.integer({ min: -1000, max: 1000 }),
            fc.integer({ min: 0, max: 1000 }),
            fc.constantFrom("integer", "number"),
          )
          .map(([min, span, type]) => ({ min, max: min + span, type })),
        ({ min, max, type }) => {
          const schema = {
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
          const refusal = wordSchemaRefusal(schema, [
            { path: "limit", reason: AGENT_INPUT_REFUSAL_REASON.outOfRange },
          ]);

          const rangeMatch = /(-?\d+)\.\.(-?\d+)/u.exec(refusal.hint);
          expect(rangeMatch).not.toBeNull();
          const listedMin = Number(rangeMatch?.[1]);
          const listedMax = Number(rangeMatch?.[2]);
          expect(listedMin).toBeGreaterThanOrEqual(min);
          expect(listedMin).toBeLessThanOrEqual(max);
          expect(listedMax).toBeGreaterThanOrEqual(min);
          expect(listedMax).toBeLessThanOrEqual(max);
        },
      ),
    );
  });

  test("unknown parameter names a clear nearest declared key or lists declared keys", () => {
    assertProperty(
      "agent-input.refusal.unknown-parameter",
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z]{5,12}$/u), {
          minLength: 2,
          maxLength: 5,
        }),
        (declared) => {
          const properties = Object.fromEntries(
            declared.map((name) => [name, { type: "string" }]),
          );
          const schema = { type: "object", properties };

          // Far-away unknown key lists the declared names.
          const farRefusal = wordSchemaRefusal(schema, [
            {
              path: "zzz_unrelated_999",
              reason: AGENT_INPUT_REFUSAL_REASON.unknownParameter,
            },
          ]);
          expect(farRefusal.message).toContain("`zzz_unrelated_999`");
          for (const name of declared) {
            expect(farRefusal.hint).toContain(`\`${name}\``);
          }
        },
      ),
    );
  });
});
