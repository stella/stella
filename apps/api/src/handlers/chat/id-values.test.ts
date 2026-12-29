import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_REF_TOKEN_PREFIX } from "@stll/api-contract/chat-ref-token";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { assertProperty } from "@stll/property-testing";

import { valueKey } from "@/api/handlers/chat/same-value";
import {
  createChatThirdPartyBoundary,
  deanonymizeUnknownStringsFromBoundary,
  prepareMessagesForThirdParty,
  prepareUnknownForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type {
  ChatAnonRestoration,
  ChatMessage,
} from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { CHAT_SOURCE_REF_PREFIX } from "@/api/lib/chat/ref-token";
import { anonymizeTextFields } from "@/api/mcp/anonymization";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

type Detector = typeof anonymizeTextFields;

const ORGANIZATION_ID = "11111111-1111-4111-8111-111111111111";
const RECORD_V4 = "3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d";
const RECORD_V7 = "0198f3e8-75f2-7c11-8af0-222222222222";
const KNOWN_RECORD = "0198f3e8-75f2-7c11-8af0-333333333333";
const PERSON = { original: "Tomáš Vrbický", placeholder: "[PERSON_1]" };

const requestOf = (
  threadRestorations: readonly ChatAnonRestoration[],
  anonymizeFields: Detector = anonymizeTextFields,
) => {
  const boundary = createChatThirdPartyBoundary({
    anonymizationScopeId: "workspace-A",
    anonymizeFields,
    organizationId: toSafeId<"organization">(ORGANIZATION_ID),
    scopedDb: createScopedDbMock({}).scopedDb,
    sendMode: CHAT_SEND_MODE.anonymized,
    placeholderStore: { type: "none" },
    threadRestorations,
  });
  return boundary.type === "anonymized"
    ? boundary
    : panic("The boundary is not anonymized");
};

/** Recognises `surfaces` and nothing else, each by one placeholder. */
const recognising =
  (seen: string[], ...surfaces: string[]): Detector =>
  async ({ fields }) => {
    seen.push(...fields);
    const redactionMap = new Map<string, string>();
    const anonymized = fields.map((field) => {
      let text = field;
      for (const [index, surface] of surfaces.entries()) {
        if (text.includes(surface)) {
          redactionMap.set(`[PERSON_${index + 1}]`, surface);
          text = text.replaceAll(surface, () => `[PERSON_${index + 1}]`);
        }
      }
      return text;
    });
    return await Promise.resolve(
      Result.ok({
        entityCount: redactionMap.size,
        fields: anonymized,
        redactionMap,
      }),
    );
  };

/** Recognises `surface` by one placeholder, only where `context` holds it. */
const recognisingIn =
  (seen: string[], context: string, surface: string): Detector =>
  async (options) => {
    const detected = await recognising(seen, context)(options);
    return detected.map(({ entityCount, fields }) => ({
      entityCount,
      fields: fields.map((field) =>
        field.replaceAll("[PERSON_1]", () =>
          context.replace(surface, () => "[PERSON_1]"),
        ),
      ),
      redactionMap: new Map(
        entityCount === 0 ? [] : [["[PERSON_1]", surface] as const],
      ),
    }));
  };

/** Names an id stands under, and names that say nothing of one. */
const NAMES = [
  "id",
  "clientId",
  "record_id",
  "documentIds",
  "uuid",
  "note",
  "reference",
] as const;

describe("a value inside a tool's input or output", () => {
  for (const name of NAMES) {
    test(`is open as a uuid and text otherwise: ${name}`, async () => {
      const seen: string[] = [];
      const request = requestOf(
        [PERSON, { original: KNOWN_RECORD, placeholder: "[MISC_1]" }],
        recognising(seen, "novak_tomas", "doc_123"),
      );
      const value = {
        [name]: [
          RECORD_V4,
          RECORD_V7,
          RECORD_V7.toUpperCase(),
          KNOWN_RECORD,
          KNOWN_RECORD.toUpperCase(),
          ORGANIZATION_ID,
          "novak_tomas",
          "doc_123",
          PERSON.original,
          `call_${RECORD_V7}`,
        ],
      };
      const prepared = Result.unwrap(
        await prepareUnknownForThirdParty({ boundary: request, value }),
      );

      expect(prepared).toEqual({
        [name]: [
          RECORD_V4,
          RECORD_V7,
          RECORD_V7.toUpperCase(),
          "[MISC_1]",
          "[MISC_2]",
          ORGANIZATION_ID,
          "[PERSON_2]",
          "[PERSON_3]",
          "[PERSON_1]",
          `call_${RECORD_V7}`,
        ],
      });
      // What the detector reads; the boundary has it hide the organization.
      expect(seen).toEqual([
        ORGANIZATION_ID,
        "novak_tomas",
        "doc_123",
        PERSON.original,
        `call_${RECORD_V7}`,
        name,
      ]);
      expect(deanonymizeUnknownStringsFromBoundary(request, prepared)).toEqual(
        value,
      );
    });
  }

  test("is open under any name when it is a uuid the request has not hidden", async () => {
    const request = requestOf([], recognising([], RECORD_V4));
    expect(
      Result.unwrap(
        await prepareUnknownForThirdParty({
          boundary: request,
          value: { id: RECORD_V4 },
        }),
      ),
    ).toEqual({ id: RECORD_V4 });
    // The text around it names it, so the uuid alone is hidden from then on.
    await prepareUnknownForThirdParty({
      boundary: request,
      value: `Spis ${RECORD_V4}`,
    });

    expect(
      Result.unwrap(
        await prepareUnknownForThirdParty({
          boundary: request,
          value: { [RECORD_V4]: RECORD_V4, [RECORD_V7]: RECORD_V7 },
        }),
      ),
    ).toEqual({ "[PERSON_1]": "[PERSON_1]", [RECORD_V7]: RECORD_V7 });
  });

  test("is hidden as a uuid the organization lists, as a value and as a key", async () => {
    const request = {
      ...requestOf([]),
      gazetteerEntries: Promise.resolve([
        {
          canonical: RECORD_V4,
          createdAt: 0,
          id: "listed",
          label: "misc",
          source: "manual" as const,
          variants: [RECORD_V7],
          workspaceId: ORGANIZATION_ID,
        },
      ]),
    };
    const value = {
      id: RECORD_V4,
      note: RECORD_V4.toUpperCase(),
      [RECORD_V7]: KNOWN_RECORD,
    };

    const prepared = Result.unwrap(
      await prepareUnknownForThirdParty({ boundary: request, value }),
    );
    const sent = JSON.stringify(prepared).toLowerCase();

    expect(sent).not.toContain(RECORD_V4);
    expect(sent).not.toContain(RECORD_V7);
    expect(sent).toContain(KNOWN_RECORD);
    // The detector gives the spellings of a listed term one placeholder.
    expect(
      JSON.stringify(
        deanonymizeUnknownStringsFromBoundary(request, prepared),
      ).toLowerCase(),
    ).toBe(JSON.stringify(value).toLowerCase());
  });

  test("is refused while the list cannot be read", async () => {
    const unread = Promise.withResolvers<never>();
    unread.reject(new TypeError("unread"));
    const prepared = await prepareUnknownForThirdParty({
      boundary: { ...requestOf([]), gazetteerEntries: unread.promise },
      // An id alone, which the detector would not read.
      value: [RECORD_V4],
    });

    expect(Result.isError(prepared)).toBe(true);
  });

  test("is one value as a uuid, whatever its groups spell", async () => {
    const request = requestOf([
      { original: "8000", placeholder: "[MISC_1]" },
      { original: "Beef Cafe", placeholder: "[PERSON_1]" },
    ]);
    const uuid = "018f3c5e-beef-7afe-8000-0123456789ab";
    const value = { id: uuid, [uuid]: "8000", note: "Beef Cafe" };

    const prepared = Result.unwrap(
      await prepareUnknownForThirdParty({ boundary: request, value }),
    );

    expect(prepared).toEqual({
      id: uuid,
      [uuid]: "[MISC_1]",
      note: "[PERSON_1]",
    });
    expect(deanonymizeUnknownStringsFromBoundary(request, prepared)).toEqual(
      value,
    );
  });

  test("keeps the refs of a thread's records", async () => {
    const prefixes = [
      ...Object.values(CHAT_REF_TOKEN_PREFIX),
      CHAT_SOURCE_REF_PREFIX,
    ];
    const refs = prefixes.flatMap((prefix) =>
      [1, 7, 12, 99, 123, 1980].map((count) => `${prefix}_${count}`),
    );
    const value = refs.map((ref) => ({ id: ref }));

    expect(
      Result.unwrap(
        await prepareUnknownForThirdParty({
          boundary: requestOf([PERSON]),
          value,
        }),
      ),
    ).toEqual(value);
  });

  test("never shows a known value, whatever it is called", async () => {
    const known = fc.constantFrom(
      PERSON.original,
      KNOWN_RECORD,
      "novak_tomas",
      "Harbourline s.r.o.",
      "cus_Vrbicky",
    );
    await assertProperty(
      "never shows a known value, whatever it is called",
      fc.asyncProperty(
        fc.oneof(fc.constantFrom(...NAMES), fc.string({ maxLength: 8 })),
        known,
        fc.constantFrom("", " ", "/"),
        async (name, original, around) => {
          const request = requestOf(
            [{ original, placeholder: "[PERSON_1]" }],
            recognising([]),
          );
          const value = [
            { [name]: original },
            { [name]: [{ id: `${around}${original}${around}` }] },
          ];
          const prepared = Result.unwrap(
            await prepareUnknownForThirdParty({ boundary: request, value }),
          );

          expect(JSON.stringify(prepared)).not.toContain(original);
          expect(
            deanonymizeUnknownStringsFromBoundary(request, prepared),
          ).toEqual(value);
        },
      ),
    );
  });
});

/** A record's id as each spelling of the table writes it. */
const SPELLED_IDS = [
  RECORD_V4,
  RECORD_V4.toUpperCase(),
  RECORD_V4.replaceAll("-", "\u2011"),
  RECORD_V4.replace("-", "\u00AD-"),
  RECORD_V4.replace("4d", "4\u200Bd"),
  RECORD_V4.toUpperCase().replace("-", "\u2011"),
] as const;

/** What a request writes in each place that takes a value of its own. */
const placeOf = (
  place: "argument" | "key" | "result" | "text",
  text: string,
) => {
  switch (place) {
    case "text":
      return { said: [text], called: {}, returned: {} };
    case "argument":
      return { said: [], called: { id: text }, returned: {} };
    case "result":
      return { said: [], called: {}, returned: { rows: [text] } };
    case "key":
      return { said: [], called: {}, returned: { [text]: 1 } };
    default:
      place satisfies never;
      return panic("Unhandled place");
  }
};

test("a uuid with a placeholder is left in no place of a request", async () => {
  const place = fc.constantFrom("text", "argument", "result", "key");
  const written = fc.constantFrom(...SPELLED_IDS);
  await assertProperty(
    "a uuid with a placeholder is left in no place of a request",
    fc.asyncProperty(
      written,
      fc.constantFrom("detector", "thread"),
      fc.array(fc.tuple(place, written), { maxLength: 6, minLength: 1 }),
      fc.tuple(place, fc.nat({ max: 6 })),
      async (known, knownBy, others, [knownPlace, at]) => {
        const request = requestOf(
          knownBy === "thread"
            ? [{ original: known, placeholder: "[PERSON_1]" }]
            : [],
          // The words around it tell the detector what it is.
          recognisingIn([], `Spis ${known}`, known),
        );
        const places = others.map(([name, text]) => placeOf(name, text));
        places.splice(at, 0, placeOf(knownPlace, `Spis ${known}`));
        const messages: ChatMessage[] = places.flatMap(
          ({ called, returned, said }, index) => [
            {
              id: `question-${index}`,
              role: "user",
              parts: [
                { type: "text", content: "Dotaz" },
                ...said.map((content) => ({ type: "text", content }) as const),
              ],
            },
            {
              id: `answer-${index}`,
              role: "assistant",
              parts: [
                {
                  type: "tool-call",
                  id: `call-${index}`,
                  name: "mcp__crm__read_record",
                  arguments: JSON.stringify(called),
                  state: "input-complete",
                },
                {
                  type: "tool-result",
                  toolCallId: `call-${index}`,
                  content: JSON.stringify(returned),
                  state: "complete",
                },
              ],
            },
          ],
        );
        const prepared = Result.unwrap(
          await prepareMessagesForThirdParty({
            boundary: request,
            messages,
            tools: {},
          }),
        );

        expect(valueKey(JSON.stringify(prepared))).not.toContain(RECORD_V4);
        expect(
          deanonymizeUnknownStringsFromBoundary(request, prepared),
        ).toEqual(messages);
      },
    ),
  );
});

/**
 * The places of the protocol that pair a call with its result, an answer with
 * its approval and a message with its parts: the id of a message, the id of a
 * call and of its approval, and the call a result names.
 */
test("the ids the protocol pairs stay, whoever issued them", async () => {
  const MESSAGE_ID = `${RECORD_V7}-segment-1`;
  const CALL_ID = "novak_tomas";
  const request = requestOf(
    [{ original: "novak_tomas", placeholder: "[PERSON_1]" }],
    recognising([], RECORD_V7, "approval_novak"),
  );
  const prepared = Result.unwrap(
    await prepareMessagesForThirdParty({
      boundary: request,
      tools: {},
      messages: [
        {
          id: MESSAGE_ID,
          role: "assistant",
          parts: [
            {
              type: "tool-call",
              id: CALL_ID,
              name: "mcp__crm__read_record",
              arguments: JSON.stringify({ id: "novak_tomas" }),
              state: "approval-responded",
              approval: {
                id: engineApprovalId(CALL_ID),
                needsApproval: true,
                approved: true,
              },
            },
            {
              type: "tool-result",
              toolCallId: CALL_ID,
              content: JSON.stringify({ id: "novak_tomas" }),
              state: "complete",
            },
          ],
        },
      ],
    }),
  );

  expect(prepared).toMatchObject([
    {
      id: MESSAGE_ID,
      parts: [
        {
          id: CALL_ID,
          arguments: JSON.stringify({ id: "[PERSON_1]" }),
          approval: { id: engineApprovalId(CALL_ID) },
        },
        {
          toolCallId: CALL_ID,
          content: JSON.stringify({ id: "[PERSON_1]" }),
        },
      ],
    },
  ]);
});
