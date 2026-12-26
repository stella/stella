/**
 * A rebuild writes only the messages that are new or changed. Whatever a turn
 * or an edit did to the messages, the index it leaves is the index a rebuild
 * from nothing leaves, and the documents of untouched messages stay the rows
 * they were.
 */

import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";
import * as v from "valibot";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { organization, user } from "@/api/db/auth-schema";
import {
  chatMessages,
  chatMessageSearchDocuments,
  chatThreads,
  chatThreadSearchDocuments,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CHAT_SEARCH_PAGE_TEXT_MAX,
  refreshRun,
  repairChatThreadSearchDocument,
  upsertChatThreadSearchDocument,
} from "@/api/lib/search/index-chat";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { observedTransaction } from "@/api/tests/helpers/observed-transaction";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const SEED_AT = new Date("2026-01-01T00:00:00.000Z");
const ORGANIZATION_ID = toSafeId<"organization">("org-chat-partial-index");
const USER_ID = toSafeId<"user">("user-chat-partial-index");
const THREAD_ID = toSafeId<"chatThread">(
  "00000000-0000-4000-8000-000000000001",
);
const NUM_RUNS = 25;

const messageId = (index: number) =>
  toSafeId<"chatMessage">(
    `00000000-0000-4000-8000-${String(index + 1000).padStart(12, "0")}`,
  );

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

// timeout: the first PGlite of a run builds the whole schema.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
}, 300_000);

afterAll(async () => {
  await client.close();
});

const reset = async () => {
  await db.execute(
    sql.raw(
      'TRUNCATE TABLE "organization", "user", "search_projection_repair_queue" CASCADE',
    ),
  );
  await db.insert(organization).values({
    createdAt: SEED_AT,
    id: ORGANIZATION_ID,
    name: "Partial index",
    slug: ORGANIZATION_ID,
  });
  await db.insert(user).values({
    id: USER_ID,
    name: "Partial index",
    email: "partial-index@example.invalid",
  });
  await db.insert(chatThreads).values({
    createdAt: SEED_AT,
    id: THREAD_ID,
    organizationId: ORGANIZATION_ID,
    title: "Lease questions",
    updatedAt: SEED_AT,
    userId: USER_ID,
  });
};

beforeEach(reset);

type Message = { index: number; text: string };

const contentOf = (text: string) =>
  toPersistedChatMessageContentV3({ data: [{ type: "text", content: text }] });

const addMessages = async (messages: readonly Message[]) => {
  if (messages.length === 0) {
    return;
  }
  await db.insert(chatMessages).values(
    messages.map(({ index, text }) => ({
      content: contentOf(text),
      // Pairs share a time, so the id decides their order.
      createdAt: new Date(SEED_AT.getTime() + Math.floor(index / 2)),
      id: messageId(index),
      role: "user" as const,
      threadId: THREAD_ID,
      userId: USER_ID,
    })),
  );
};

/** The rebuild's database, with the texts of each indexed page collected. */
const pagingDatabase = (
  pages: string[][],
): Parameters<typeof refreshRun>[0] => {
  const database = executeRowsDatabase(db);
  return {
    transaction: async (run) =>
      await database.transaction(
        async (tx) =>
          await run(
            observedTransaction(tx, async ({ params, sql: statement }) => {
              if (
                statement.includes("INSERT INTO chat_message_search_documents")
              ) {
                pages.push(pageTexts(params));
              }
              await Promise.resolve();
            }),
          ),
      ),
  };
};

const pagePayloadSchema = v.array(v.object({ searchable_text: v.string() }));

const pageTexts = (params: readonly unknown[]): string[] => {
  const payload =
    params.find(
      (param) => typeof param === "string" && param.startsWith("["),
    ) ?? panic("The page has no payload");
  return v
    .parse(pagePayloadSchema, JSON.parse(String(payload)))
    .map(({ searchable_text: text }) => text);
};

const repair = async (): Promise<string[][]> => {
  await transactionScopedDb(db)(
    async (tx) => await enqueueChatThreadSearchRepairs(tx, [THREAD_ID]),
  );
  const marks = await db
    .select({ revision: searchProjectionRepairQueue.revision })
    .from(searchProjectionRepairQueue)
    .where(eq(searchProjectionRepairQueue.sourceId, THREAD_ID));
  const { revision } = marks.at(0) ?? panic("The chat was not marked");
  const pages: string[][] = [];
  await repairChatThreadSearchDocument(
    { kind: "chat-thread", revision, sourceId: THREAD_ID },
    pagingDatabase(pages),
  );
  return pages;
};

const refresh = async (): Promise<string[][]> => {
  const pages: string[][] = [];
  await upsertChatThreadSearchDocument(
    THREAD_ID,
    refreshRun(pagingDatabase(pages)),
  );
  return pages;
};

/** Everything a search reads, vectors included. */
const indexed = async () => ({
  messages: await db
    .select({
      createdAt: chatMessageSearchDocuments.createdAt,
      id: chatMessageSearchDocuments.messageId,
      role: chatMessageSearchDocuments.role,
      text: chatMessageSearchDocuments.searchableText,
      threadId: chatMessageSearchDocuments.threadId,
      tsv: sql<string>`${chatMessageSearchDocuments.tsv}::text`,
    })
    .from(chatMessageSearchDocuments)
    .orderBy(asc(chatMessageSearchDocuments.messageId)),
  thread: await db
    .select({
      generation: chatThreadSearchDocuments.previewGeneration,
      text: chatThreadSearchDocuments.searchableText,
      title: chatThreadSearchDocuments.title,
      tsv: sql<string>`${chatThreadSearchDocuments.tsv}::text`,
      updatedAt: chatThreadSearchDocuments.updatedAt,
    })
    .from(chatThreadSearchDocuments),
});

/** The stored version of each message document: a write gives a new one. */
const versions = async () => {
  const rows = await db
    .select({
      id: chatMessageSearchDocuments.messageId,
      version: sql<string>`${chatMessageSearchDocuments}.xmin::text`,
    })
    .from(chatMessageSearchDocuments);
  return new Map(rows.map(({ id, version }) => [id, version]));
};

const textArbitrary = fc.oneof(
  { weight: 8, arbitrary: fc.lorem({ maxCount: 6 }) },
  { weight: 1, arbitrary: fc.constant("") },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom(0.4, 0.7, 1.2)
      .map((share) =>
        "lease rent ".repeat(
          Math.ceil((CHAT_SEARCH_PAGE_TEXT_MAX * share) / 11),
        ),
      ),
  },
);

const changeArbitrary = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ type: "keep" } as const) },
  {
    weight: 1,
    arbitrary: textArbitrary.map((text) => ({ type: "edit", text }) as const),
  },
  { weight: 1, arbitrary: fc.constant({ type: "remove" } as const) },
);

test(
  "a rebuild after any change leaves the index of a rebuild from nothing",
  async () => {
    await assertProperty(
      "a partial chat index rebuild equals a full one and writes only changed messages",
      fc.asyncProperty(
        fc.array(fc.record({ text: textArbitrary, change: changeArbitrary }), {
          maxLength: 8,
        }),
        fc.array(textArbitrary, { maxLength: 3 }),
        fc.constantFrom("repair", "refresh"),
        async (stored, added, type) => {
          await reset();
          await addMessages(stored.map(({ text }, index) => ({ index, text })));
          await repair();
          const before = await versions();

          const written = new Set<SafeId<"chatMessage">>();
          for (const [index, { change, text }] of stored.entries()) {
            const id = messageId(index);
            switch (change.type) {
              case "keep":
                break;
              case "edit":
                await db
                  .update(chatMessages)
                  .set({ content: contentOf(change.text) })
                  .where(eq(chatMessages.id, id));
                if (change.text.trim() !== text.trim()) {
                  written.add(id);
                }
                break;
              case "remove":
                await db.delete(chatMessages).where(eq(chatMessages.id, id));
                break;
              default:
                change satisfies never;
                panic("Unknown change");
            }
          }
          await addMessages(
            added.map((text, offset) => {
              written.add(messageId(stored.length + offset));
              return { index: stored.length + offset, text };
            }),
          );
          await db
            .update(chatThreads)
            .set({ updatedAt: new Date(SEED_AT.getTime() + 1000) })
            .where(eq(chatThreads.id, THREAD_ID));

          const pages = type === "repair" ? await repair() : await refresh();
          for (const page of pages) {
            const length = page.reduce((sum, text) => sum + text.length, 0);
            expect(
              page.length === 1 || length <= CHAT_SEARCH_PAGE_TEXT_MAX,
            ).toBe(true);
          }
          const after = await versions();
          expect(
            new Set(
              [...after]
                .filter(([id, version]) => before.get(id) !== version)
                .map(([id]) => id),
            ),
          ).toEqual(written);

          const partial = await indexed();
          await db
            .delete(chatMessageSearchDocuments)
            .where(eq(chatMessageSearchDocuments.threadId, THREAD_ID));
          await db
            .delete(chatThreadSearchDocuments)
            .where(eq(chatThreadSearchDocuments.threadId, THREAD_ID));
          await repair();
          expect(partial).toEqual(await indexed());
          expect(partial.thread).toHaveLength(1);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  },
  propertyTestTimeout(120_000),
);

test("documents of an earlier form are all written again", async () => {
  await addMessages([
    { index: 0, text: "When does the lease end" },
    { index: 1, text: "At the end of the year" },
  ]);
  await repair();
  const current = await indexed();
  await db
    .update(chatMessageSearchDocuments)
    .set({ tsv: sql`''::tsvector` })
    .where(eq(chatMessageSearchDocuments.threadId, THREAD_ID));
  await db
    .update(chatThreadSearchDocuments)
    .set({ previewGeneration: null, tsv: sql`''::tsvector` })
    .where(eq(chatThreadSearchDocuments.threadId, THREAD_ID));

  await refresh();

  expect(await indexed()).toEqual(current);
});

test("a rebuild that finds nothing new keeps the chat's document current", async () => {
  await addMessages([{ index: 0, text: "When does the lease end" }]);
  await repair();
  const before = await versions();
  const later = new Date(SEED_AT.getTime() + 5000);
  await db
    .update(chatThreads)
    .set({ updatedAt: later })
    .where(eq(chatThreads.id, THREAD_ID));

  await repair();

  expect(await versions()).toEqual(before);
  const [thread] = (await indexed()).thread;
  expect(thread?.updatedAt).toEqual(later);
  expect(thread?.generation).not.toBeNull();
});
