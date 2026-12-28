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
import {
  EMPTY_CHAT_HISTORY_SNAPSHOT,
  readThreadPlaceholders,
} from "@/api/handlers/chat/history-window";
import {
  createChatThirdPartyBoundary,
  deanonymizeFromBoundary,
  prepareTextForThirdParty,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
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

const pidOf = (rows: readonly Record<string, unknown>[]) => {
  const pid = rows.at(0)?.["pid"];
  return typeof pid === "number" ? pid : panic("Missing backend pid");
};

/** Recognises exactly the values it is given. */
const detectorOf =
  (...values: string[]): typeof anonymizeTextFields =>
  async ({ fields }) => {
    const found = values.map(
      (value, index) => [`[PERSON_${index + 1}]`, value] as const,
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

type Turn = { boundary: ChatThirdPartyBoundary; safeDb: SafeDb };

/** Two turns of one thread, each on a connection of its own. */
const withTwoTurns = async (
  detectors: readonly [typeof anonymizeTextFields, typeof anonymizeTextFields],
  run: (fixture: {
    turns: readonly [Turn, Turn];
    /** Opens a turn that starts from what the thread has stored. */
    laterTurn: (detector: typeof anonymizeTextFields) => Promise<Turn>;
    /** Stores `count` values under the first numbers. */
    seed: (count: number) => Promise<void>;
    stored: () => Promise<Map<string, string>>;
    /** Starts `later` while another turn stores `original` under the first
     *  number, and lets that one finish once the second turn waits for it. */
    whileStoring: <T>(original: string, later: () => Promise<T>) => Promise<T>;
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
      const turnOf = (
        index: 0 | 1,
        anonymizeFields: typeof anonymizeTextFields,
        stored: readonly ThreadPlaceholder[] = [],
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
            threadRestorations: [],
          }),
          safeDb,
        };
      };
      await run({
        turns: [turnOf(0, detectors[0]), turnOf(1, detectors[1])],
        laterTurn: async (detector) => {
          const { stored } = Result.unwrap(
            await readThreadPlaceholders({
              history: { messages: [], snapshot: EMPTY_CHAT_HISTORY_SNAPSHOT },
              safeDb: createSafeDb(
                markRlsDatabase(clients[0].db),
                [],
                organizationId,
                userId,
              ),
              threadId,
            }),
          );
          return turnOf(0, detector, stored);
        },
        seed: async (count) => {
          await db.execute(sql`
            INSERT INTO chat_thread_placeholders (thread_id, label, number, original)
            SELECT ${threadId}::uuid, 'PERSON', i, 'Osoba ' || i
            FROM generate_series(1, ${count}::int) AS i
          `);
        },
        stored: async () =>
          new Map(
            (
              await db
                .select()
                .from(chatThreadPlaceholders)
                .where(eq(chatThreadPlaceholders.threadId, threadId))
            ).map(({ label, number, original }) => [
              `[${label}_${number}]`,
              original,
            ]),
          ),
        whileStoring: async (original, later) => {
          const waitingPid = pidOf(
            await clients[1].sql`SELECT pg_backend_pid() AS pid`,
          );
          return await holder.db
            .transaction(async (tx) => {
              await tx
                .insert(chatThreadPlaceholders)
                .values({ label: "PERSON", number: 1, original, threadId });
              const holdingPid = pidOf(
                await tx.execute(sql`SELECT pg_backend_pid() AS pid`),
              );
              const sending = later();
              await waitForBlockedPid(observer.sql, { waitingPid, holdingPid });
              return { sending };
            })
            .then(async ({ sending }) => await sending);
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
            NAME,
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
            NAME,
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
          const refused = await prepareTextForThirdParty({
            boundary: (await laterTurn(detectorOf(OTHER_NAME))).boundary,
            text: OTHER_NAME,
          });
          expect(Result.isError(refused) && refused.error.code).toBe(
            CHAT_TRANSPORT_ERROR_CODE.anonymizationLimitReached,
          );
          expect(
            await send(await laterTurn(detectorOf()), `${NAME} a Osoba 7`),
          ).toBe(`${last} a [PERSON_7]`);
        },
      );
    }, 60_000); // timeout: seeds the most values a thread may have.

    test("a thread that is gone stores nothing", async () => {
      await withTwoTurns(
        [detectorOf(NAME), detectorOf(NAME)],
        async ({ turns: [{ safeDb }] }) => {
          const stored = await storeThreadPlaceholders({
            placeholders: [{ label: "PERSON", number: 1, original: NAME }],
            safeDb,
            threadId: createSafeId<"chatThread">(),
          });

          expect(Result.isError(stored)).toBe(true);
        },
      );
    });
  });
}
