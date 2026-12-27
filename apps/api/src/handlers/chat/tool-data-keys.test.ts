import { toolDefinition } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { createPipelineContext } from "@stll/anonymize";
import { assertProperty } from "@stll/property-testing";

import {
  deanonymizeUnknownStringsFromBoundary,
  declaredPlacesOf,
  prepareMessagesForThirdParty,
  prepareTextForThirdParty,
  prepareToolsForThirdParty,
  prepareUnknownForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import {
  applyChatToolPolicy,
  CHAT_TOOL_POLICY_KIND,
} from "@/api/handlers/chat/tools/tool-policy";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { isRecord } from "@/api/lib/type-guards";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import {
  asTestExecutable,
  asTestToolSet,
} from "@/api/tests/helpers/test-tool-set";

const NAME = "Tomáš Vrbický";
const ADDRESS = "tomas.vrbicky@harbourline.example";

const TOOL = "list_templates";

type Detector = typeof anonymizeTextFields;

/** Recognises nothing, so only what the thread knows is replaced. */
const recogniseNothing: Detector = async ({ fields }) =>
  await Promise.resolve(
    Result.ok({ entityCount: 0, fields, redactionMap: new Map() }),
  );

/** Gives every spelling of a name one placeholder, and, like the real
 *  detector, never a number written in what it reads. */
const recogniseNames =
  (names: readonly string[]): Detector =>
  async ({ fields }) => {
    const redactionMap = new Map<string, string>();
    const placeholders = new Map<string, string>();
    const text = fields.join("\n");
    let index = 0;
    const prepared = fields.map((field) => {
      const name = field.toLowerCase();
      if (!names.includes(name)) {
        return field;
      }
      let placeholder = placeholders.get(name);
      while (placeholder === undefined || text.includes(placeholder)) {
        index += 1;
        placeholder = `[PERSON_${String(index)}]`;
      }
      if (!redactionMap.has(placeholder)) {
        redactionMap.set(placeholder, field);
      }
      placeholders.set(name, placeholder);
      return placeholder;
    });
    return await Promise.resolve(
      Result.ok({
        entityCount: redactionMap.size,
        fields: prepared,
        redactionMap,
      }),
    );
  };

/** Without `anonymizeFields` the boundary runs the real detector. */
const boundaryOf = (
  anonymizeFields?: Detector,
  earlier: readonly (readonly [placeholder: string, original: string])[] = [],
): Extract<ChatThirdPartyBoundary, { type: "anonymized" }> => ({
  anonymizationScopeId: "workspace-A",
  anonymizeFields,
  excludedCanonicals: Promise.resolve([]),
  gazetteerEntries: Promise.resolve([]),
  historicalRedactionMap: new Map(earlier),
  literalPlaceholderAliases: new Map(),
  organizationId: toSafeId<"organization">(
    "11111111-1111-4111-8111-111111111111",
  ),
  pipelineContext: createPipelineContext(),
  placeholderOffsets: new Map(),
  redactionMap: new Map(),
  sourcePlaceholders: new Set(),
  type: "anonymized",
});

const known = [["[PERSON_1]", NAME]] as const;

const valuesSchema = toTanStackToolSchema(
  v.strictObject({
    party: v.string(),
    values: v.record(v.string(), v.unknown()),
  }),
);

describe("the keys of a value sent to a provider", () => {
  test("are prepared as its values are, at every depth", async () => {
    const boundary = boundaryOf();
    const value = {
      [NAME]: { role: "buyer", contacts: [{ [ADDRESS]: "primary" }] },
    };

    const prepared = Result.unwrap(
      await prepareUnknownForThirdParty({ boundary, value }),
    );

    const sent = JSON.stringify(prepared);
    expect(sent).not.toContain(NAME);
    expect(sent).not.toContain(ADDRESS);
    expect(sent).toContain('"role"');
    expect(sent).toContain('"contacts"');
    expect(deanonymizeUnknownStringsFromBoundary(boundary, prepared)).toEqual(
      value,
    );
  });

  test("use the thread's placeholder for a value it knows", async () => {
    const boundary = boundaryOf(recogniseNothing, known);

    const prepared = await prepareUnknownForThirdParty({
      boundary,
      value: [{ [`Share of ${NAME}`]: 1, status: NAME }],
    });

    expect(Result.unwrap(prepared)).toEqual([
      { "Share of [PERSON_1]": 1, status: "[PERSON_1]" },
    ]);
  });

  test("are a record's id, unless the boundary hides it", async () => {
    const boundary = boundaryOf(recogniseNothing);
    const recordId = "0198f3e8-75f2-7c11-8af0-222222222222";
    const detected: string[][] = [];
    boundary.anonymizeFields = async (options) => {
      detected.push(options.fields);
      return await recogniseNothing(options);
    };

    await prepareUnknownForThirdParty({
      boundary,
      value: { [recordId]: 1, [boundary.organizationId]: 2 },
    });

    expect(detected).toEqual([[boundary.organizationId]]);
  });

  test("stay as the schema names them, and only where it does", async () => {
    // The thread knows a value spelled like a field.
    const boundary = boundaryOf(recogniseNothing, [["[PERSON_1]", "party"]]);

    const prepared = await prepareUnknownForThirdParty({
      boundary,
      places: declaredPlacesOf(valuesSchema),
      value: { party: "party", values: { party: "party" } },
    });

    expect(Result.unwrap(prepared)).toEqual({
      party: "[PERSON_1]",
      values: { "[PERSON_1]": "[PERSON_1]" },
    });
  });

  test("stay two when they get one placeholder", async () => {
    const upper = ADDRESS.toUpperCase();
    const boundary = boundaryOf();
    const value = { first: 0, [ADDRESS]: 1, [upper]: 2, last: 3 };

    const prepared = Result.unwrap(
      await prepareUnknownForThirdParty({ boundary, value }),
    );

    expect(Object.values(isRecord(prepared) ? prepared : {})).toEqual([
      0, 1, 2, 3,
    ]);
    expect(JSON.stringify(prepared).toLowerCase()).not.toContain(ADDRESS);
    expect(deanonymizeUnknownStringsFromBoundary(boundary, prepared)).toEqual(
      value,
    );
  });

  test("restore entry by entry, in order", async () => {
    const spellings = [
      "Vrbický",
      "VRBICKÝ",
      "vrbický",
      "Harbourline",
      "HARBOURLINE",
    ];
    const detector = recogniseNames(["vrbický", "harbourline"]);
    await assertProperty(
      "restore entry by entry, in order",
      fc.asyncProperty(
        fc.dictionary(
          fc.constantFrom(...spellings, "status", "[PERSON_1]"),
          fc.oneof(
            fc.integer(),
            fc.dictionary(fc.constantFrom(...spellings), fc.integer()),
            fc.array(
              fc.dictionary(fc.constantFrom(...spellings), fc.integer()),
            ),
          ),
        ),
        async (value) => {
          const boundary = boundaryOf(detector);
          const prepared = Result.unwrap(
            await prepareUnknownForThirdParty({
              boundary,
              encodeClaimedPlaceholders: true,
              value,
            }),
          );
          const sent = JSON.stringify(prepared);
          for (const spelling of spellings) {
            expect(sent).not.toContain(spelling);
          }
          const restored = deanonymizeUnknownStringsFromBoundary(
            boundary,
            prepared,
          );
          // Spellings of one name share a placeholder outside a key that
          // another key would replace, so they are compared as one.
          expect(JSON.stringify(restored).toLowerCase()).toBe(
            JSON.stringify(value).toLowerCase(),
          );
        },
      ),
    );
  });
});

describe("the keys of a tool call", () => {
  const createTools = (received: unknown[]) =>
    asTestToolSet({
      [TOOL]: applyChatToolPolicy(
        toolDefinition({
          name: TOOL,
          description: "Fill the values",
          inputSchema: valuesSchema,
          outputSchema: valuesSchema,
        }).server(async (input) => {
          received.push(input);
          return await Promise.resolve(input);
        }),
        CHAT_TOOL_POLICY_KIND.internal,
      ),
    });

  test("reach the tool restored, and its result prepared", async () => {
    const boundary = boundaryOf(recogniseNothing, [
      ...known,
      ["[PERSON_2]", "party"],
    ]);
    await prepareTextForThirdParty({ boundary, text: `Write to ${NAME}` });
    const received: unknown[] = [];
    const tools = prepareToolsForThirdParty({
      boundary,
      tools: createTools(received),
    });

    const output = await asTestExecutable<unknown, unknown>(
      tools[TOOL],
    )?.execute?.({
      party: "[PERSON_1]",
      values: { "[PERSON_1]": "buyer" },
    });

    expect(received).toEqual([{ party: NAME, values: { [NAME]: "buyer" } }]);
    expect(output).toEqual({
      party: "[PERSON_1]",
      values: { "[PERSON_1]": "buyer" },
    });
  });

  test("are data where a connector declares them", async () => {
    const name = "mcp__registry__lookup";
    const boundary = boundaryOf(recogniseNothing, [["[PERSON_1]", "party"]]);
    const tools = prepareToolsForThirdParty({
      boundary,
      tools: asTestToolSet({
        [name]: applyChatToolPolicy(
          toolDefinition({
            name,
            description: "Look a party up",
            inputSchema: valuesSchema,
            outputSchema: valuesSchema,
          }).server(async (input) => await Promise.resolve(input)),
          CHAT_TOOL_POLICY_KIND.external,
        ),
      }),
    });

    expect(
      await asTestExecutable<unknown, unknown>(tools[name])?.execute?.({
        party: "buyer",
        values: {},
      }),
    ).toEqual({ "[PERSON_1]": "buyer", values: {} });
  });

  test("are prepared in the stored call as in the live one", async () => {
    const boundary = boundaryOf(recogniseNothing, [
      ...known,
      ["[PERSON_2]", "party"],
    ]);
    const value = { party: NAME, values: { [NAME]: "buyer" } };
    const sent = { party: "[PERSON_1]", values: { "[PERSON_1]": "buyer" } };
    const messages: ChatMessage[] = [
      {
        id: "message-1",
        role: "assistant",
        parts: [
          {
            type: "tool-call",
            id: "call-1",
            name: TOOL,
            arguments: JSON.stringify(value),
            input: value,
            output: value,
            state: "complete",
          },
          {
            type: "tool-result",
            toolCallId: "call-1",
            content: JSON.stringify(value),
            state: "complete",
          },
        ],
      },
    ];

    const prepared = Result.unwrap(
      await prepareMessagesForThirdParty({
        boundary,
        messages,
        tools: createTools([]),
      }),
    );

    expect(prepared.at(0)?.parts).toMatchObject([
      { arguments: JSON.stringify(sent), input: sent, output: sent },
      { content: JSON.stringify(sent) },
    ]);
  });
});
