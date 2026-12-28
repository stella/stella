import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import {
  CHAT_SEND_MODE,
  CHAT_TRANSPORT_ERROR_CODE,
} from "@stll/anonymize-chat";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { chatThreadPlaceholders, chatThreads } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { readThreadPlaceholders } from "@/api/handlers/chat/history-window";
import {
  createChatThirdPartyBoundary,
  deanonymizeFromBoundary,
  prepareTextForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import type { ChatAnonRestoration } from "@/api/handlers/chat/types";
import { createSafeId } from "@/api/lib/branded-types";
import { storeThreadPlaceholders } from "@/api/lib/chat/thread-placeholders";
import type { ThreadPlaceholder } from "@/api/lib/chat/thread-placeholders";
import { LIMITS } from "@/api/lib/limits";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

/** A window that starts later than its thread, so the thread is asked. */
const LATER_WINDOW: Parameters<typeof readThreadPlaceholders>[0]["history"] = {
  messages: [],
  snapshot: {
    rows: [],
    scope: { messageId: createSafeId<"chatMessage">(), type: "from-message" },
  },
};

const pidOf = (rows: readonly Record<string, unknown>[]) => {
  const pid = rows.at(0)?.["pid"];
  return typeof pid === "number" ? pid : panic("Missing backend pid");
};

/** Recognises exactly the values it is given, as what `label` says. */
const labelledDetectorOf =
  (label: string, ...values: string[]): typeof anonymizeTextFields =>
  async ({ fields }) => {
    const found = values.map(
      (value, index) => [`[${label}_${index + 1}]`, value] as const,
    );
    return await Promise.resolve(
      Result.ok({
        entityCount: found.length,
        fields: fields.map((field) => {
          let text = field;
          for (const [placeholder, value] of found) {
            text = text.replaceAll(value, () => placeholder);
          }
          return text;
        }),
        redactionMap: new Map(found),
      }),
    );
  };

const detectorOf = (...values: string[]) =>
  labelledDetectorOf("PERSON", ...values);

type Turn = { boundary: ChatThirdPartyBoundary; safeDb: SafeDb };

/** Two turns of one thread, each on a connection of its own. */
const withTwoTurns = async (
  detectors: readonly [typeof anonymizeTextFields, typeof anonymizeTextFields],
  run: (fixture: {
    turns: readonly [Turn, Turn];
    /** Opens a turn that starts from what the thread has stored. */
    laterTurn: (
      detector: typeof anonymizeTextFields,
      connection?: 0 | 1,
    ) => Promise<Turn>;
    /** Stores `count` values under the first numbers. */
    seed: (count: number) => Promise<void>;
    /** Adds a message that lists `count` values under the first numbers. */
    seedList: (count: number) => Promise<void>;
    stored: () => Promise<Map<string, string>>;
    /** Starts `later` on the second connection while another turn stores
     *  `row`, and lets that one finish once the second turn waits for it. */
    whileStoring: <T>(
      row: ThreadPlaceholder,
      later: () => Promise<T>,
    ) => Promise<T>;
  }) => Promise<void>,
) => {
  const url = databaseUrl ?? panic("DATABASE_URL required");
  await withGatedTestClients(url, async ({ openClient }) => {
    const { db } = openClient();
    const holder = openClient();
    const observer = openClient();
    const clients = [openClient(), openClient()] as const;
    const organizationId = mintAuthProviderId<"organization">();
    const userId = mintAuthProviderId<"user">();
    const threadId = createSafeId<"chatThread">();
    await db.insert(user).values({
      id: userId,
      name: "Placeholder member",
      email: `${userId}@example.test`,
    });
    try {
      await db.insert(organization).values({
        id: organizationId,
        name: "Placeholder organization",
        slug: organizationId,
        createdAt: new Date(clock.now()),
      });
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId,
        userId,
        role: "member",
        createdAt: new Date(clock.now()),
      });
      await db.insert(chatThreads).values({
        id: threadId,
        organizationId,
        title: "Two turns",
        userId,
      });
      // The table takes rows from a member of the thread only.
      const asMemberOn = ({ db: connection }: typeof holder) =>
        createScopedDb(markRlsDatabase(connection), [], organizationId, userId);
      const asMember = asMemberOn(observer);
      const turnOf = (
        index: 0 | 1,
        anonymizeFields: typeof anonymizeTextFields,
        {
          listed,
          stored,
        }: {
          listed: ChatAnonRestoration[];
          stored: readonly ThreadPlaceholder[];
        },
      ): Turn => {
        const rls = markRlsDatabase(clients[index].db);
        const safeDb = createSafeDb(rls, [], organizationId, userId);
        return {
          boundary: createChatThirdPartyBoundary({
            anonymizationScopeId: threadId,
            anonymizeFields,
            organizationId,
            placeholderStore: { type: "thread", safeDb, stored, threadId },
            scopedDb: createScopedDb(rls, [], organizationId, userId),
            sendMode: CHAT_SEND_MODE.anonymized,
            threadRestorations: listed,
          }),
          safeDb,
        };
      };
      await run({
        turns: [
          turnOf(0, detectors[0], { listed: [], stored: [] }),
          turnOf(1, detectors[1], { listed: [], stored: [] }),
        ],
        laterTurn: async (detector, connection = 0) => {
          const placeholders = Result.unwrap(
            await readThreadPlaceholders({
              history: LATER_WINDOW,
              safeDb: createSafeDb(
                markRlsDatabase(clients[connection].db),
                [],
                organizationId,
                userId,
              ),
              threadId,
            }),
          );
          return turnOf(connection, detector, placeholders);
        },
        seed: async (count) => {
          await asMember(
            async (tx) =>
              await tx.execute(sql`
                INSERT INTO chat_thread_placeholders (thread_id, label, number, original)
                SELECT ${threadId}::uuid, 'PERSON', i, 'Osoba ' || i
                FROM generate_series(1, ${count}::int) AS i
              `),
          );
        },
        seedList: async (count) => {
          await db.execute(sql`
            INSERT INTO chat_messages (id, thread_id, user_id, role, content)
            SELECT ${createSafeId<"chatMessage">()}::uuid, ${threadId}::uuid, ${userId}, 'assistant',
              jsonb_build_object('version', 3, 'data', '[]'::jsonb, 'metadata',
                jsonb_build_object('anonRestorations', jsonb_build_object('pairs',
                  jsonb_agg(jsonb_build_object('original', 'Osoba ' || i, 'placeholder', '[PERSON_' || i || ']')))))
            FROM generate_series(1, ${count}::int) AS i
          `);
        },
        stored: async () =>
          new Map(
            (
              await asMember(
                async (tx) =>
                  await tx
                    .select()
                    .from(chatThreadPlaceholders)
                    .where(eq(chatThreadPlaceholders.threadId, threadId)),
              )
            ).map(({ label, number, original }) => [
              `[${label}_${number}]`,
              original,
            ]),
          ),
        whileStoring: async (row, later) => {
          const waitingPid = pidOf(
            await clients[1].sql`SELECT pg_backend_pid() AS pid`,
          );
          const { sending } = await asMemberOn(holder)(async (tx) => {
            await tx
              .insert(chatThreadPlaceholders)
              .values({ ...row, threadId });
            const holdingPid = pidOf(
              await tx.execute(sql`SELECT pg_backend_pid() AS pid`),
            );
            const started = later();
            await waitForBlockedPid(observer.sql, { waitingPid, holdingPid });
            return { sending: started };
          });
          return await sending;
        },
      });
    } finally {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    }
  });
};

const send = async ({ boundary }: Turn, text: string) =>
  Result.unwrap(await prepareTextForThirdParty({ boundary, text }));

const expectLimitRefusal = (
  prepared: Awaited<ReturnType<typeof prepareTextForThirdParty>>,
) => {
  expect(Result.isError(prepared) && prepared.error.code).toBe(
    CHAT_TRANSPORT_ERROR_CODE.anonymizationLimitReached,
  );
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("turns of one thread that name values at once (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("turns of one thread that name values at once (postgres)", () => {
    const [NAME, OTHER_NAME] = ["Tomáš Vrbický", "Klára Hollensteiner"];

    test("a taken number is read again and the next free one used", async () => {
      await withTwoTurns(
        [detectorOf(NAME), detectorOf(OTHER_NAME)],
        async ({ stored, turns: [, second], whileStoring }) => {
          const sent = await whileStoring(
            { label: "PERSON", number: 1, original: NAME },
            async () => await send(second, `Dopis pro ${OTHER_NAME}`),
          );

          expect(sent).toBe("Dopis pro [PERSON_2]");
          expect(
            deanonymizeFromBoundary({ boundary: second.boundary, text: sent }),
          ).toBe(`Dopis pro ${OTHER_NAME}`);
          expect(await stored()).toEqual(
            new Map([
              ["[PERSON_1]", NAME],
              ["[PERSON_2]", OTHER_NAME],
            ]),
          );
        },
      );
    });

    test("a value both turns store keeps one number", async () => {
      await withTwoTurns(
        [detectorOf(NAME), detectorOf(OTHER_NAME, NAME)],
        async ({ stored, turns: [, second], whileStoring }) => {
          const sent = await whileStoring(
            { label: "PERSON", number: 1, original: NAME },
            async () => await send(second, `${OTHER_NAME}, ${NAME}`),
          );

          expect(sent).toBe("[PERSON_2], [PERSON_1]");
          expect(await stored()).toEqual(
            new Map([
              ["[PERSON_1]", NAME],
              ["[PERSON_2]", OTHER_NAME],
            ]),
          );
        },
      );
    });

    test("many values stored at once in either order all get a number", async () => {
      const values = Array.from({ length: 40 }, (_, index) => `Osoba${index}x`);
      await withTwoTurns(
        [detectorOf(...values), detectorOf(...values.toReversed())],
        async ({ stored, turns: [first, second] }) => {
          const text = values.join(" ");
          const sent = await Promise.all([
            send(first, text),
            send(second, text),
          ]);

          const named = await stored();
          for (const line of sent) {
            expect(
              line.split(" ").map((placeholder) => named.get(placeholder)),
            ).toEqual(values);
          }
        },
      );
    });

    test("a thread at the limit takes no new value and keeps the ones it has", async () => {
      await withTwoTurns(
        [detectorOf(), detectorOf()],
        async ({ laterTurn, seed }) => {
          await seed(LIMITS.chatThreadPlaceholdersMax - 1);
          const last = `[PERSON_${LIMITS.chatThreadPlaceholdersMax}]`;

          expect(await send(await laterTurn(detectorOf(NAME)), NAME)).toBe(
            last,
          );
          expectLimitRefusal(
            await prepareTextForThirdParty({
              boundary: (await laterTurn(detectorOf(OTHER_NAME))).boundary,
              text: OTHER_NAME,
            }),
          );
          expect(
            await send(await laterTurn(detectorOf()), `${NAME} a Osoba 7`),
          ).toBe(`${last} a [PERSON_7]`);
        },
      );
    }, 60_000); // timeout: seeds the most values a thread may have.

    test("the last free place goes to one of two turns", async () => {
      await withTwoTurns(
        [detectorOf(), detectorOf()],
        async ({ laterTurn, seed, stored, whileStoring }) => {
          await seed(LIMITS.chatThreadPlaceholdersMax - 1);
          const second = await laterTurn(
            labelledDetectorOf("ORGANIZATION", OTHER_NAME),
            1,
          );

          const refused = await whileStoring(
            {
              label: "PERSON",
              number: LIMITS.chatThreadPlaceholdersMax,
              original: NAME,
            },
            async () =>
              await prepareTextForThirdParty({
                boundary: second.boundary,
                text: OTHER_NAME,
              }),
          );

          expectLimitRefusal(refused);
          const kept = await stored();
          expect(kept.size).toBe(LIMITS.chatThreadPlaceholdersMax);
          expect([...kept.values()]).not.toContain(OTHER_NAME);
        },
      );
    }, 60_000); // timeout: seeds the most values a thread may have.

    test.each(["stored", "listed"] as const)(
      "a thread with more %s values than the limit sends the ones it has",
      async (where) => {
        await withTwoTurns(
          [detectorOf(), detectorOf()],
          async ({ laterTurn, seed, seedList, stored }) => {
            const count = LIMITS.chatThreadPlaceholdersMax + 1;
            await (where === "stored" ? seed(count) : seedList(count));

            expectLimitRefusal(
              await prepareTextForThirdParty({
                boundary: (await laterTurn(detectorOf(OTHER_NAME))).boundary,
                text: OTHER_NAME,
              }),
            );
            expect(await send(await laterTurn(detectorOf()), "Osoba 7")).toBe(
              "[PERSON_7]",
            );
            expect(
              await send(
                await laterTurn(labelledDetectorOf("ORGANIZATION", "Osoba 8")),
                "Osoba 8",
              ),
            ).toBe("[ORGANIZATION_1]");
            expect((await stored()).size).toBe(count + 1);
          },
        );
      },
      60_000, // timeout: seeds more values than a thread may add.
    );

    test("a thread that is gone stores nothing", async () => {
      await withTwoTurns(
        [detectorOf(NAME), detectorOf(NAME)],
        async ({ turns: [{ safeDb }] }) => {
          const stored = await storeThreadPlaceholders({
            addsValues: true,
            placeholders: [{ label: "PERSON", number: 1, original: NAME }],
            safeDb,
            threadId: createSafeId<"chatThread">(),
          });

          expect(Result.isError(stored) && stored.error).toMatchObject({
            _tag: "PlaceholderThreadGoneError",
          });
        },
      );
    });
  });
}
