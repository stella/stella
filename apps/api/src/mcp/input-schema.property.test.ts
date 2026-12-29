import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

import { isRuntimeOnlyCheckIssue } from "@/api/lib/json-schema/valibot-to-json-schema";
import { isRecord } from "@/api/lib/type-guards";
import { normalizeObjectInputAtBoundary } from "@/api/mcp/input-normalization";
import { plainRecord } from "@/api/mcp/input-schemas";
import { ALL_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import {
  acceptsEmptyListAsObject,
  blankTextArbitrary,
  compileWireSchema,
  createWireSchemaValidator,
  schemaComparisonArbitrary,
} from "@/api/tests/helpers/wire-json-schema";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isSafeKey = (key: string): boolean => !PROTOTYPE_KEYS.has(key);

describe("MCP input contracts", () => {
  const validator = createWireSchemaValidator();

  test("map inputs retain their declared shape", async () => {
    const schema = plainRecord(v.unknown());
    const mapInput = fc.oneof(
      fc.jsonValue(),
      fc.dictionary(
        fc.oneof(fc.string(), fc.constantFrom(...PROTOTYPE_KEYS)),
        fc.jsonValue({ maxDepth: 1 }),
      ),
    );
    await assertProperty(
      "map inputs retain their declared shape",
      fc.property(mapInput, (input) => {
        const parsed = v.safeParse(schema, input);
        expect(parsed.success).toBe(isRecord(input));
        if (parsed.success && isRecord(input)) {
          // The parser leaves out the names that reach an object's prototype;
          // template fields cannot carry them either (`isSafeFieldPath`).
          expect(parsed.output).toEqual(
            Object.fromEntries(
              Object.entries(input).filter(([key]) => isSafeKey(key)),
            ),
          );
        }
      }),
      { numRuns: 100, seed: propertySeed() },
    );
  });

  const wireRuntimeAgreement = (
    definition: (typeof ALL_MCP_TOOL_DEFINITIONS)[number],
    inputs = schemaComparisonArbitrary([definition.inputSchema]),
  ) => {
    if (!("inputSchemaSource" in definition)) {
      return undefined;
    }
    const acceptsWire = compileWireSchema(validator, definition.inputSchema);
    return fc.property(inputs, (input) => {
      const parsed = v.safeParse(
        definition.inputSchemaSource.advertisedSchema,
        input,
      );
      // Explicit projection waivers and declared runtime-only checks
      // stay at runtime. Every other rejection must agree with the
      // published schema.
      const onlyWaivedIssues =
        !parsed.success &&
        parsed.issues.every(
          (issue) =>
            isRuntimeOnlyCheckIssue(issue) ||
            definition.inputSchemaProjectionWaiver?.ignoreActions.some(
              (action) => action === issue.type,
            ),
        );
      const runtimeAccepts = parsed.success || onlyWaivedIssues;
      const wireAccepts =
        acceptsWire(input) ||
        (runtimeAccepts && acceptsEmptyListAsObject(acceptsWire, input));
      expect(wireAccepts).toBe(runtimeAccepts);

      if (!isRecord(input)) {
        return;
      }
      const unknownKey = "__schema_property_unknown__";
      expect(definition.inputSchema.properties).not.toHaveProperty(unknownKey);
      const normalized = normalizeObjectInputAtBoundary({
        access: definition.access,
        tool: definition,
        value: { ...input, [unknownKey]: true },
      });
      if (!normalized.ok) {
        return;
      }
      expect(normalized.value[unknownKey]).toBe(true);
      expect(acceptsWire(normalized.value)).toBe(false);
      expect(
        v.safeParse(definition.inputSchemaSource, normalized.value).success,
      ).toBe(false);
    });
  };

  for (const [index, definition] of ALL_MCP_TOOL_DEFINITIONS.entries()) {
    describe(`${index}: ${definition.name}`, () => {
      test(
        "wire and runtime acceptance agree",
        async () => {
          const property = wireRuntimeAgreement(definition);
          expect(property).toBeDefined();
          if (property === undefined) {
            return;
          }
          await assertProperty("wire and runtime acceptance agree", property, {
            numRuns: 20,
            seed: propertySeed(),
          });
        },
        propertyTestTimeout(10_000),
      );

      test(
        "wire and runtime agree on a blank text",
        async () => {
          const property = wireRuntimeAgreement(
            definition,
            blankTextArbitrary(definition.inputSchema),
          );
          expect(property).toBeDefined();
          if (property === undefined) {
            return;
          }
          await assertProperty(
            "wire and runtime agree on a blank text",
            property,
            { numRuns: 20, seed: propertySeed() },
          );
        },
        propertyTestTimeout(10_000),
      );
    });
  }

  test(
    "preview_template_conditions replays its recorded counterexample",
    async () => {
      const definition = ALL_MCP_TOOL_DEFINITIONS.find(
        ({ name }) => name === "preview_template_conditions",
      );
      const property =
        definition === undefined ? undefined : wireRuntimeAgreement(definition);
      expect(property).toBeDefined();
      if (property === undefined) {
        return;
      }
      await assertProperty(
        "preview_template_conditions replays its recorded counterexample",
        property,
        {
          seed: -232_809_522,
          path: "19:0:0:0:0:0:0:0:2",
          numRuns: 1,
          endOnFailure: true,
        },
      );
    },
    propertyTestTimeout(10_000),
  );
});
