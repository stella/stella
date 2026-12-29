import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { assertProperty } from "@stll/property-testing";

import {
  createChatThirdPartyBoundary,
  prepareMessagesForThirdParty,
  prepareUnknownForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const PEOPLE = ["Tomáš Vrbický", "Klára Hollensteiner", "Harbourline"] as const;

/** Numbers the people in the order it knows them. */
const recognisePeople: typeof anonymizeTextFields = async ({ fields }) => {
  const redactionMap = new Map<string, string>();
  for (const [index, person] of PEOPLE.entries()) {
    if (fields.some((field) => field.includes(person))) {
      redactionMap.set(`[PERSON_${index + 1}]`, person);
    }
  }
  return await Promise.resolve(
    Result.ok({
      entityCount: redactionMap.size,
      fields: fields.map((field) => {
        let text = field;
        for (const [placeholder, person] of redactionMap) {
          text = text.replaceAll(person, () => placeholder);
        }
        return text;
      }),
      redactionMap,
    }),
  );
};

const createBoundary = () =>
  createChatThirdPartyBoundary({
    anonymizationScopeId: "workspace-A",
    anonymizeFields: recognisePeople,
    organizationId: toSafeId<"organization">(
      "11111111-1111-4111-8111-111111111111",
    ),
    scopedDb: createScopedDbMock({}).scopedDb,
    sendMode: CHAT_SEND_MODE.anonymized,
    placeholderStore: { type: "none" },
    threadRestorations: [],
  });

/** Every place a stored message holds a whole value as JSON. */
const JSON_PLACES = {
  "a call's arguments": (json: string): ChatMessage["parts"][number] => ({
    type: "tool-call",
    id: "call-1",
    name: "mcp__crm__read_record",
    arguments: json,
    state: "input-complete",
  }),
  "a result's content": (json: string): ChatMessage["parts"][number] => ({
    type: "tool-result",
    toolCallId: "call-1",
    content: json,
    state: "complete",
  }),
  "a structured output": (json: string): ChatMessage["parts"][number] => ({
    type: "structured-output",
    raw: json,
    data: null,
    status: "complete",
  }),
};

const jsonOf = (part: ChatMessage["parts"][number] | undefined): string => {
  if (part?.type === "tool-call") {
    return part.arguments;
  }
  if (part?.type === "tool-result" && typeof part.content === "string") {
    return part.content;
  }
  if (part?.type === "structured-output") {
    return part.raw;
  }
  return panic("The part holds no JSON");
};

const prepareJson = async (
  partOf: (json: string) => ChatMessage["parts"][number],
  value: unknown,
): Promise<string> => {
  const [message] = Result.unwrap(
    await prepareMessagesForThirdParty({
      boundary: createBoundary(),
      messages: [
        {
          id: "answer",
          role: "assistant",
          parts: [partOf(JSON.stringify(value))],
        },
      ],
      tools: {},
    }),
  );
  return jsonOf(message?.parts.at(0));
};

/** A table of `count` rows, each with an id, a person and a key of its own. */
const rowsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `018f3c5e-7a1b-7c2d-8e3f-${String(index).padStart(12, "0")}`,
    name: PEOPLE[index % PEOPLE.length],
    [`note ${index}`]: "beze změny",
  }));

describe("a value stored as JSON", () => {
  for (const [place, partOf] of Object.entries(JSON_PLACES)) {
    test(`is written once however many texts it holds: ${place}`, async () => {
      const writes = async (count: number) => {
        const stringify = spyOn(JSON, "stringify");
        try {
          await prepareJson(partOf, { rows: rowsOf(count) });
          return stringify.mock.calls.length;
        } finally {
          stringify.mockRestore();
        }
      };

      expect(await writes(300)).toBe(await writes(1));
    });
  }

  test("a value stored as JSON is sent as the value itself is prepared", async () => {
    const text = fc.oneof(
      fc.constantFrom(...PEOPLE),
      fc.constantFrom(...PEOPLE).map((person) => `Spis: ${person}`),
      fc.string({ maxLength: 6 }),
    );
    await assertProperty(
      "a value stored as JSON is sent as the value itself is prepared",
      fc.asyncProperty(
        fc.constantFrom(...Object.values(JSON_PLACES)),
        fc.object({ key: text, maxDepth: 3, values: [text, fc.integer()] }),
        async (partOf, value) => {
          const prepared = Result.unwrap(
            await prepareUnknownForThirdParty({
              boundary: createBoundary(),
              value,
            }),
          );

          expect(await prepareJson(partOf, value)).toBe(
            JSON.stringify(prepared),
          );
        },
      ),
    );
  });
});
