import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { asc, eq, inArray, sql } from "drizzle-orm";
import * as fc from "fast-check";

import {
  CHAT_SEND_MODE,
  CHAT_TRANSPORT_ERROR_CODE,
} from "@stll/anonymize-chat";
import { assertProperty } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreadPlaceholders,
  chatThreads,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  EMPTY_CHAT_HISTORY_SNAPSHOT,
  readThreadPlaceholders,
} from "@/api/handlers/chat/history-window";
import {
  createChatThirdPartyBoundary,
  deanonymizeFromBoundary,
  deanonymizeUnknownStringsFromBoundary,
  prepareMessagesForThirdParty,
  prepareTextForThirdParty,
  prepareUnknownForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const PEOPLE = [
  "Tomáš Vrbický",
  "Klára Hollensteiner",
  "Harbourline",
  "Friedrich Hollensteiner",
] as const;

const scoped = () => {
  const { ids, testDb } = fixture;
  return driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
};

const seedThread = async () => {
  const { ids, testDb } = fixture;
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Kept placeholders",
    userId: ids.userA1,
  });
  return threadId;
};

const storedOf = async (threadId: SafeId<"chatThread">) =>
  await fixture.testDb
    .select({
      label: chatThreadPlaceholders.label,
      number: chatThreadPlaceholders.number,
      original: chatThreadPlaceholders.original,
    })
    .from(chatThreadPlaceholders)
    .where(eq(chatThreadPlaceholders.threadId, threadId));

/** Recognises what it is told to, numbered from one in each batch. */
const createDetector = () => {
  let recognised: readonly string[] = [];
  const detect: typeof anonymizeTextFields = async ({ fields }) => {
    const redactionMap = new Map<string, string>();
    for (const value of recognised) {
      if (fields.some((field) => field.includes(value))) {
        redactionMap.set(`[PERSON_${redactionMap.size + 1}]`, value);
      }
    }
    return await Promise.resolve(
      Result.ok({
        entityCount: redactionMap.size,
        fields: fields.map((field) => {
          let text = field;
          for (const [placeholder, value] of redactionMap) {
            text = text.replaceAll(value, () => placeholder);
          }
          return text;
        }),
        redactionMap,
      }),
    );
  };
  return {
    detect,
    recognise: (...values: string[]) => {
      recognised = values;
    },
  };
};

type Anonymized = Extract<ChatThirdPartyBoundary, { type: "anonymized" }>;
type History = Parameters<typeof readThreadPlaceholders>[0]["history"];

/** A request of the thread, as a send opens it. */
const openRequest = async ({
  detect,
  history = { messages: [], snapshot: EMPTY_CHAT_HISTORY_SNAPSHOT },
  safeDb = toSafeDbMock(scoped()),
  threadId,
}: {
  detect: typeof anonymizeTextFields;
  history?: History;
  safeDb?: SafeDb;
  threadId: SafeId<"chatThread">;
}): Promise<Anonymized> => {
  const { listed, stored } = Result.unwrap(
    await readThreadPlaceholders({
      history,
      safeDb: toSafeDbMock(scoped()),
      threadId,
    }),
  );
  const boundary = createChatThirdPartyBoundary({
    anonymizationScopeId: threadId,
    anonymizeFields: detect,
    organizationId: fixture.ids.orgA,
    placeholderStore: { type: "thread", safeDb, stored, threadId },
    scopedDb: scoped(),
    sendMode: CHAT_SEND_MODE.anonymized,
    threadRestorations: listed,
  });
  return boundary.type === "anonymized"
    ? boundary
    : panic("Expected an anonymized boundary");
};

const sendText = async (boundary: Anonymized, text: string) =>
  Result.unwrap(await prepareTextForThirdParty({ boundary, text }));

const PLACE_NAMES = ["a text", "a name of a field", "a tool's result"] as const;

/** Every way a text reaches the model, and what is sent of it. */
const PLACES = {
  "a text": sendText,
  "a name of a field": async (boundary: Anonymized, text: string) =>
    Object.keys(
      Result.unwrap(
        await prepareUnknownForThirdParty({ boundary, value: { [text]: 1 } }),
      ) ?? {},
    ).join(""),
  "a tool's result": async (boundary: Anonymized, text: string) => {
    const messages = Result.unwrap(
      await prepareMessagesForThirdParty({
        boundary,
        messages: [
          {
            id: "answer",
            role: "assistant",
            parts: [
              {
                type: "tool-result",
                toolCallId: "call-1",
                content: JSON.stringify({ note: text }),
                state: "complete",
              },
            ],
          },
        ],
        tools: {},
      }),
    );
    return JSON.stringify(messages);
  },
} as const satisfies Record<
  (typeof PLACE_NAMES)[number],
  (boundary: Anonymized, text: string) => Promise<string>
>;

type Step = {
  opens: boolean;
  person: (typeof PEOPLE)[number];
  place: keyof typeof PLACES;
  recognised: boolean;
  request: 0 | 1;
};

const step: fc.Arbitrary<Step> = fc.record({
  opens: fc.boolean(),
  person: fc.constantFrom(...PEOPLE),
  place: fc.constantFrom(...PLACE_NAMES),
  recognised: fc.boolean(),
  request: fc.constantFrom(0 as const, 1 as const),
});

describe("a value of an anonymized thread", () => {
  test("a value replaced once is never sent as written by a later request", async () => {
    await assertProperty(
      "a value replaced once is never sent as written by a later request",
      fc.asyncProperty(
        fc.array(step, { maxLength: 14, minLength: 4 }),
        async (steps) => {
          const threadId = await seedThread();
          const { detect, recognise } = createDetector();
          const replaced = new Set<string>();
          const open = async () => ({
            boundary: await openRequest({ detect, threadId }),
            known: new Set(replaced),
          });
          // Two requests of the thread run beside each other.
          const requests = [await open(), await open()] as const;
          const current = [...requests];

          for (const { opens, person, place, recognised, request } of steps) {
            if (opens) {
              // db-await-in-loop: the requests of a thread, one by one.
              current[request] = await open();
            }
            const { boundary, known } =
              current[request] ?? panic("Missing request");
            recognise(...(recognised ? [person] : []));
            const text = `Dopis pro ${person}`;
            // db-await-in-loop: each text is sent after the one before it.
            const sent = await PLACES[place](boundary, text);
            if (recognised) {
              known.add(person);
              replaced.add(person);
            }
            for (const name of known) {
              expect(sent).not.toContain(name);
            }
            expect(deanonymizeFromBoundary({ boundary, text: sent })).toContain(
              text,
            );
          }

          // One number has one value, and each sent one is stored.
          const stored = new Map(
            (await storedOf(threadId)).map(({ label, number, original }) => [
              `[${label}_${number}]`,
              original,
            ]),
          );
          for (const { boundary } of current) {
            for (const [placeholder, original] of boundary.redactionMap) {
              expect(stored.get(placeholder)).toBe(original);
            }
          }
          // One value has one name too, and beside the people themselves only a
          // part of their names is ever one.
          const originals = [...stored.values()];
          expect(new Set(originals).size).toBe(originals.length);
          expect(originals).toEqual(expect.arrayContaining([...replaced]));
          for (const original of originals) {
            expect(
              [...replaced].some((person) => person.includes(original)),
            ).toBe(true);
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  test("texts prepared at once share the names", async () => {
    const threadId = await seedThread();
    const { detect, recognise } = createDetector();
    const boundary = await openRequest({ detect, threadId });
    recognise(...PEOPLE);
    const texts = [...PEOPLE, ...PEOPLE].map((person) => `Dopis pro ${person}`);

    const sent = await Promise.all(
      texts.map(async (text) => await sendText(boundary, text)),
    );

    expect(
      sent.map((text) => deanonymizeFromBoundary({ boundary, text })),
    ).toEqual(texts);
    expect(await storedOf(threadId)).toHaveLength(PEOPLE.length);
  });

  test("a number another request took first names its value only", async () => {
    const threadId = await seedThread();
    const { detect, recognise } = createDetector();
    const first = await openRequest({ detect, threadId });
    const second = await openRequest({ detect, threadId });
    const [mine, theirs, both] = PEOPLE;

    recognise(theirs, both);
    expect(await sendText(second, `${theirs}, ${both}`)).toBe(
      "[PERSON_1], [PERSON_2]",
    );
    recognise(mine, both);
    const sent = await sendText(first, `${mine}, ${both}`);

    expect(sent).toBe("[PERSON_3], [PERSON_2]");
    expect(deanonymizeFromBoundary({ boundary: first, text: sent })).toBe(
      `${mine}, ${both}`,
    );
    // Theirs is known now, and nothing here ever sent it.
    recognise();
    expect(
      deanonymizeFromBoundary({ boundary: first, text: "[PERSON_1]" }),
    ).toBe("[PERSON_1]");
    expect(await sendText(first, theirs)).toBe("[PERSON_1]");
  });

  test("keys of an object that lost their numbers keep their values", async () => {
    const threadId = await seedThread();
    const { detect, recognise } = createDetector();
    const first = await openRequest({ detect, threadId });
    const second = await openRequest({ detect, threadId });
    const [mine, theirs] = PEOPLE;
    recognise(theirs);
    await sendText(second, theirs);
    recognise(mine, mine.toUpperCase());
    const value = {
      [mine]: { note: mine },
      [mine.toUpperCase()]: "b",
      plain: [mine],
    };

    const sent = Result.unwrap(
      await prepareUnknownForThirdParty({ boundary: first, value }),
    );

    expect(JSON.stringify(sent)).not.toContain("[PERSON_1]");
    expect(deanonymizeUnknownStringsFromBoundary(first, sent)).toEqual(value);
  });

  test("a value the database cannot hold as written is still replaced", async () => {
    const threadId = await seedThread();
    const { detect, recognise } = createDetector();
    const boundary = await openRequest({ detect, threadId });
    const written = "Klára\0Hollensteiner";
    recognise(written);

    const sent = await sendText(boundary, `Dopis pro ${written}`);

    expect(sent).toBe("Dopis pro [PERSON_1]");
    expect(deanonymizeFromBoundary({ boundary, text: sent })).toBe(
      `Dopis pro ${written}`,
    );
  });

  test("no text comes back when its names were not stored", async () => {
    const threadId = await seedThread();
    const { detect, recognise } = createDetector();
    const boundary = await openRequest({
      detect,
      safeDb: asTestRaw<SafeDb>(
        async () =>
          await Promise.resolve(
            Result.err(new DatabaseError({ message: "The database is away" })),
          ),
      ),
      threadId,
    });
    recognise(PEOPLE[0]);

    const sent = await prepareTextForThirdParty({ boundary, text: PEOPLE[0] });

    expect(Result.isError(sent) && sent.error.code).toBe(
      CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed,
    );
  });
});

describe("a placeholder a member types", () => {
  const typed = "Kdo je [PERSON_1]?";

  const openTyped = async () => {
    const threadId = await seedThread();
    const { detect, recognise } = createDetector();
    recognise(PEOPLE[0]);
    await sendText(await openRequest({ detect, threadId }), PEOPLE[0]);
    recognise();
    return await openRequest({ detect, threadId });
  };

  test("comes back as typed, whether the request sent its value or not", async () => {
    for (const alsoSent of [[], [PEOPLE[0]]]) {
      // db-await-in-loop: two threads, each with its own request.
      const boundary = await openTyped();
      const sent = Result.unwrap(
        await prepareUnknownForThirdParty({
          boundary,
          encodeClaimedPlaceholders: true,
          value: [typed, ...alsoSent],
        }),
      );
      expect(JSON.stringify(sent)).not.toContain(PEOPLE[0]);
      expect(deanonymizeUnknownStringsFromBoundary(boundary, sent)).toEqual([
        typed,
        ...alsoSent,
      ]);
    }
  });

  test("comes back as typed inside a tool's input", async () => {
    const boundary = await openTyped();
    const sent = await sendText(boundary, typed);

    expect(
      deanonymizeUnknownStringsFromBoundary(boundary, { query: sent }),
    ).toEqual({ query: typed });
  });

  test("names nothing the request did not send", async () => {
    const boundary = await openTyped();

    for (const mode of ["strict", "lenient"] as const) {
      expect(
        deanonymizeUnknownStringsFromBoundary(
          boundary,
          { query: "[PERSON_1] a PERSON_1" },
          mode,
        ),
      ).toEqual({ query: "[PERSON_1] a PERSON_1" });
    }
  });
});

describe("a thread that stored no placeholders yet", () => {
  const WINDOW: History = {
    messages: [],
    snapshot: {
      rows: [],
      scope: {
        messageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        type: "from-message",
      },
    },
  };

  const seedMessages = async (
    threadId: SafeId<"chatThread">,
    lists: unknown[],
    textAt = (index: number) => `Bod ${index}`,
  ) => {
    const ids = lists.map(() => toSafeId<"chatMessage">(Bun.randomUUIDv7()));
    await fixture.testDb.insert(chatMessages).values(
      lists.map((_, index) => ({
        content: toPersistedChatMessageContentV3({
          data: [{ type: "text", content: textAt(index) }],
        }),
        createdAt: new Date(Date.parse("2026-12-01T09:00:00.000Z") + index),
        id: ids[index] ?? panic("Missing id"),
        role: "assistant" as const,
        threadId,
        userId: fixture.ids.userA1,
      })),
    );
    for (const [index, pairs] of lists.entries()) {
      // db-await-in-loop: a list of any shape, which no typed insert writes.
      await fixture.testDb.execute(sql`
        UPDATE chat_messages
        SET content = content || jsonb_build_object('metadata',
          jsonb_build_object('anonRestorations',
            jsonb_build_object('pairs', ${JSON.stringify(pairs)}::text::jsonb)))
        WHERE id = ${ids[index]}
      `);
    }
  };

  const pair = (number: number, original: string) => ({
    original,
    placeholder: `[PERSON_${number}]`,
  });

  test("takes what its messages list, each once and the earliest first", async () => {
    const threadId = await seedThread();
    const [first, second, third] = PEOPLE;
    await seedMessages(threadId, [
      [pair(2, first), pair(1, second)],
      [pair(1, second), pair(2, third)],
    ]);

    const read = Result.unwrap(
      await readThreadPlaceholders({
        history: WINDOW,
        safeDb: toSafeDbMock(scoped()),
        threadId,
      }),
    );
    expect(read).toEqual({
      listed: [pair(2, first), pair(1, second), pair(2, third)],
      stored: [],
    });

    const { detect } = createDetector();
    const boundary = await openRequest({ detect, history: WINDOW, threadId });
    expect(await sendText(boundary, `${first}, ${second}, ${third}`)).toBe(
      "[PERSON_2], [PERSON_1], [PERSON_3]",
    );
    expect(
      new Map(
        (await storedOf(threadId)).map(({ number, original }) => [
          number,
          original,
        ]),
      ),
    ).toEqual(
      new Map([
        [1, second],
        [2, first],
        [3, third],
      ]),
    );
  });

  test("keeps its numbers beside messages that list others", async () => {
    const threadId = await seedThread();
    const [first, second, third, fourth] = PEOPLE;
    const { detect, recognise } = createDetector();
    recognise(first, second);
    expect(
      await sendText(
        await openRequest({ detect, threadId }),
        `${first}, ${second}`,
      ),
    ).toBe("[PERSON_1], [PERSON_2]");
    // One lists a stored number for another value, one a value not stored.
    const texts = [`${third} a ${first}`, `${fourth} a ${second}`];
    await seedMessages(
      threadId,
      [
        [pair(2, third), pair(1, first)],
        [pair(3, fourth), pair(2, second)],
      ],
      (index) => texts[index] ?? panic("Missing text"),
    );
    const messages = await fixture.testDb
      .select({
        content: chatMessages.content,
        id: chatMessages.id,
        role: chatMessages.role,
      })
      .from(chatMessages)
      .where(eq(chatMessages.threadId, threadId))
      .orderBy(asc(chatMessages.createdAt));
    // From here only what is stored or listed is known.
    recognise();
    const sent = ["[PERSON_4] a [PERSON_1]", "[PERSON_3] a [PERSON_2]"];
    const history = { messages, snapshot: EMPTY_CHAT_HISTORY_SNAPSHOT };
    const boundary = await openRequest({ detect, history, threadId });
    const later = async (opened: Anonymized) => {
      for (const [index, text] of texts.entries()) {
        // db-await-in-loop: one text after the other, as a chat sends them.
        const prepared = await sendText(opened, text);
        expect(prepared).toBe(sent[index] ?? panic("Missing text"));
        expect(
          deanonymizeFromBoundary({ boundary: opened, text: prepared }),
        ).toBe(text);
      }
    };
    await later(boundary);
    expect(
      (await storedOf(threadId))
        .toSorted((a, b) => a.number - b.number)
        .map(({ number, original }) => pair(number, original)),
    ).toEqual([
      pair(1, first),
      pair(2, second),
      pair(3, fourth),
      pair(4, third),
    ]);
    // A request that loads none of those messages names them the same.
    await later(await openRequest({ detect, history: WINDOW, threadId }));
  });

  test("gives a value listed under a label it cannot store a new number", async () => {
    const threadId = await seedThread();
    const [first, second] = PEOPLE;
    await seedMessages(threadId, [
      [
        { original: first, placeholder: `[${"L".repeat(65)}_1]` },
        pair(1, second),
      ],
    ]);

    const { detect } = createDetector();
    const boundary = await openRequest({ detect, history: WINDOW, threadId });

    expect(await sendText(boundary, `${first}, ${second}`)).toBe(
      "[PERSON_2], [PERSON_1]",
    );
  });

  test.each([
    ["no list", { placeholder: "[PERSON_1]" }],
    ["an entry that is no pair", [pair(1, PEOPLE[0]), "[PERSON_2]"]],
    ["a pair without its value", [{ placeholder: "[PERSON_1]" }]],
    ...[7, true, { name: "Osoba" }].flatMap((value): [string, unknown[]][] => [
      [
        `a value that is a ${typeof value}`,
        [{ original: value, placeholder: "[PERSON_1]" }],
      ],
      [
        `a placeholder that is a ${typeof value}`,
        [{ original: PEOPLE[0], placeholder: value }],
      ],
    ]),
  ])("refuses the turn where a message has %s", async (_shape, pairs) => {
    const threadId = await seedThread();
    await seedMessages(threadId, [pairs]);
    const loaded = await fixture.testDb
      .select({
        content: chatMessages.content,
        id: chatMessages.id,
        role: chatMessages.role,
      })
      .from(chatMessages)
      .where(eq(chatMessages.threadId, threadId));

    for (const history of [
      WINDOW,
      { messages: loaded, snapshot: EMPTY_CHAT_HISTORY_SNAPSHOT },
    ]) {
      // db-await-in-loop: the two reads a request can make, one by one.
      const read = await readThreadPlaceholders({
        history,
        safeDb: toSafeDbMock(scoped()),
        threadId,
      });
      expect(Result.isError(read) && read.error).toMatchObject({
        code: CHAT_TRANSPORT_ERROR_CODE.anonymizationFailed,
      });
    }
  });
});
