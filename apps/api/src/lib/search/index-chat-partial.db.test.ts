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
import * as fc from "fast-check";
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
  CHAT_SEARCH_PAGE_STORED_MAX,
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
const OTHER_THREAD_ID = toSafeId<"chatThread">(
  "00000000-0000-4000-8000-000000000002",
);
const NUM_RUNS = 25;
/** More messages than one page has rows. */
const LONG_CHAT_MESSAGES = 205;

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
  await db.insert(chatThreads).values(
    [THREAD_ID, OTHER_THREAD_ID].map((id) => ({
      createdAt: SEED_AT,
      id,
      organizationId: ORGANIZATION_ID,
      title: "Lease questions",
      updatedAt: SEED_AT,
      userId: USER_ID,
    })),
  );
};

beforeEach(reset);

type MessageBody = { text: string; tool: "none" | "large" };
type Message = MessageBody & { index: number };

/** Hashes do not compress: one such message is a whole read. */
const LARGE_TOOL_OUTPUT = Array.from(
  { length: Math.ceil((CHAT_SEARCH_PAGE_STORED_MAX * 1.2) / 16) },
  (_, index) => Bun.hash.xxHash64(String(index)).toString(16).padStart(16, "0"),
).join("");

const contentOf = ({ text, tool }: MessageBody) =>
  toPersistedChatMessageContentV3({
    data: [
      { type: "text", content: text },
      ...(tool === "large"
        ? [
            {
              type: "tool-result" as const,
              content: JSON.stringify({ output: LARGE_TOOL_OUTPUT }),
              state: "complete" as const,
              toolCallId: "call-1",
            },
          ]
        : []),
    ],
  });

// Pairs share a time, so the id decides their order.
const timeOf = (index: number) =>
  new Date(SEED_AT.getTime() + Math.floor(index / 2));

const addMessages = async (messages: readonly Message[]) => {
  if (messages.length === 0) {
    return;
  }
  await db.insert(chatMessages).values(
    messages.map(({ index, ...body }) => ({
      content: contentOf(body),
      createdAt: timeOf(index),
      id: messageId(index),
      role: "user" as const,
      threadId: THREAD_ID,
      userId: USER_ID,
    })),
  );
};

type Observation = {
  /** The texts of each indexed page. */
  pages: string[][];
  /** How many messages each read returned. */
  reads: number[];
};

type ObservedDatabaseOptions = {
  observation: Observation;
  /** Runs once, between this many steps and the next. */
  interruption?: { afterSteps: number; run: () => Promise<void> } | undefined;
};

const observedDatabase = ({
  interruption,
  observation: { pages, reads },
}: ObservedDatabaseOptions): Parameters<typeof refreshRun>[0] => {
  const database = executeRowsDatabase(db);
  let steps = 0;
  return {
    transaction: async (run) => {
      if (interruption?.afterSteps === steps) {
        await interruption.run();
      }
      steps += 1;
      return await database.transaction(
        async (tx) =>
          await run(
            observedTransaction(
              tx,
              async ({ params, sql: statement }, rowCount) => {
                if (
                  statement.includes(
                    "INSERT INTO chat_message_search_documents",
                  )
                ) {
                  pages.push(pageTexts(params));
                }
                if (statement.includes("message_window")) {
                  reads.push(rowCount);
                }
                await Promise.resolve();
              },
            ),
          ),
      );
    },
  };
};

const pagePayloadSchema = v.array(v.object({ searchable_text: v.string() }));

const pageTexts = (params: readonly unknown[]): string[] => {
  const payload =
    params.find(
      (param): param is string =>
        typeof param === "string" && param.startsWith("["),
    ) ?? panic("The page has no payload");
  return v
    .parse(pagePayloadSchema, JSON.parse(payload))
    .map(({ searchable_text: text }) => text);
};

const mark = async () =>
  await transactionScopedDb(db)(
    async (tx) => await enqueueChatThreadSearchRepairs(tx, [THREAD_ID]),
  );

/** A repair; `supersededAfter` steps, a newer edit marks the chat again. */
const repair = async (supersededAfter?: number): Promise<Observation> => {
  await mark();
  const marks = await db
    .select({ revision: searchProjectionRepairQueue.revision })
    .from(searchProjectionRepairQueue)
    .where(eq(searchProjectionRepairQueue.sourceId, THREAD_ID));
  const { revision } = marks.at(0) ?? panic("The chat was not marked");
  const observation: Observation = { pages: [], reads: [] };
  await repairChatThreadSearchDocument(
    { kind: "chat-thread", revision, sourceId: THREAD_ID },
    observedDatabase({
      interruption:
        supersededAfter === undefined
          ? undefined
          : { afterSteps: supersededAfter, run: mark },
      observation,
    }),
  );
  return observation;
};

const refresh = async (): Promise<Observation> => {
  const observation: Observation = { pages: [], reads: [] };
  await upsertChatThreadSearchDocument(
    THREAD_ID,
    refreshRun(observedDatabase({ observation })),
  );
  return observation;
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

const bodyArbitrary = fc.record({
  text: textArbitrary,
  tool: fc.oneof(
    { weight: 4, arbitrary: fc.constant("none" as const) },
    { weight: 1, arbitrary: fc.constant("large" as const) },
  ),
});

const changeArbitrary = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ type: "keep" } as const) },
  {
    weight: 2,
    arbitrary: bodyArbitrary.map((body) => ({ type: "edit", body }) as const),
  },
  { weight: 1, arbitrary: fc.constant({ type: "remove" } as const) },
  { weight: 1, arbitrary: fc.constant({ type: "role" } as const) },
  {
    weight: 1,
    // Up to the end of a long chat, so a message can change its page.
    arbitrary: fc
      .integer({ min: 0, max: LONG_CHAT_MESSAGES })
      .map((index) => ({ type: "time", createdAt: timeOf(index) }) as const),
  },
  // Its document names another chat, or has no vector.
  { weight: 1, arbitrary: fc.constant({ type: "misfiled" } as const) },
  { weight: 1, arbitrary: fc.constant({ type: "no-vector" } as const) },
);

type Change = typeof changeArbitrary extends fc.Arbitrary<infer T> ? T : never;

type ApplyChangeOptions = { change: Change; message: Message };

/** Applies the change and says whether the message's document must follow. */
const applyChange = async ({
  change,
  message,
}: ApplyChangeOptions): Promise<"same" | "written"> => {
  const id = messageId(message.index);
  switch (change.type) {
    case "keep":
      return "same";
    case "edit":
      await db
        .update(chatMessages)
        .set({ content: contentOf(change.body) })
        .where(eq(chatMessages.id, id));
      return change.body.text.trim() === message.text.trim()
        ? "same"
        : "written";
    case "remove":
      await db.delete(chatMessages).where(eq(chatMessages.id, id));
      return "same";
    case "role":
      await db
        .update(chatMessages)
        .set({ role: "assistant" })
        .where(eq(chatMessages.id, id));
      return "written";
    case "time":
      await db
        .update(chatMessages)
        .set({ createdAt: change.createdAt })
        .where(eq(chatMessages.id, id));
      return change.createdAt.getTime() === timeOf(message.index).getTime()
        ? "same"
        : "written";
    case "misfiled":
      await db
        .update(chatMessageSearchDocuments)
        .set({ threadId: OTHER_THREAD_ID })
        .where(eq(chatMessageSearchDocuments.messageId, id));
      return "written";
    case "no-vector":
      await db
        .update(chatMessageSearchDocuments)
        .set({ tsv: null })
        .where(eq(chatMessageSearchDocuments.messageId, id));
      return "written";
    default:
      change satisfies never;
      return panic("Unknown change");
  }
};

test(
  "a partial chat index rebuild equals a full one and writes only changed messages",
  async () => {
    await assertProperty(
      "a partial chat index rebuild equals a full one and writes only changed messages",
      fc.asyncProperty(
        fc.record({
          added: fc.array(bodyArbitrary, { maxLength: 3 }),
          length: fc.constantFrom("short", "short", "long"),
          stored: fc.array(
            fc.record({ body: bodyArbitrary, change: changeArbitrary }),
            { maxLength: 8 },
          ),
          // A repair of the changes that a newer edit stops midway.
          supersededAfter: fc.option(fc.integer({ min: 1, max: 4 }), {
            nil: undefined,
          }),
          title: fc.constantFrom("Lease questions", "Rent questions"),
          type: fc.constantFrom("repair", "refresh"),
        }),
        async ({ added, length, stored, supersededAfter, title, type }) => {
          await reset();
          const messages = stored.map(({ body }, index) => ({
            index,
            ...body,
          }));
          const total = length === "long" ? LONG_CHAT_MESSAGES : stored.length;
          for (let index = stored.length; index < total; index += 1) {
            messages.push({ index, text: `Note ${index}`, tool: "none" });
          }
          await addMessages(messages);
          await repair();
          const before = await versions();

          const written = new Set<SafeId<"chatMessage">>();
          for (const [index, { body, change }] of stored.entries()) {
            const outcome = await applyChange({
              change,
              message: { index, ...body },
            });
            if (outcome === "written") {
              written.add(messageId(index));
            }
          }
          await db
            .update(chatThreads)
            .set({ title, updatedAt: new Date(SEED_AT.getTime() + 1000) })
            .where(eq(chatThreads.id, THREAD_ID));
          if (supersededAfter !== undefined) {
            await repair(supersededAfter);
          }
          await addMessages(
            added.map((body, offset) => {
              const index = messages.length + offset;
              written.add(messageId(index));
              return { index, ...body };
            }),
          );
          await db
            .update(chatThreads)
            .set({ updatedAt: new Date(SEED_AT.getTime() + 2000) })
            .where(eq(chatThreads.id, THREAD_ID));

          const { pages } =
            type === "repair" ? await repair() : await refresh();
          for (const page of pages) {
            const textLength = page.reduce((sum, text) => sum + text.length, 0);
            expect(
              page.length === 1 || textLength <= CHAT_SEARCH_PAGE_TEXT_MAX,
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
          expect(partial.messages).toHaveLength(
            await db.$count(chatMessages, eq(chatMessages.threadId, THREAD_ID)),
          );
        },
      ),
      { numRuns: NUM_RUNS },
    );
  },
  propertyTestTimeout(120_000),
);

test("a page cut by its text does not read the rest of the chat again", async () => {
  const text = "lease rent ".repeat(
    Math.floor((CHAT_SEARCH_PAGE_TEXT_MAX * 0.4) / 11),
  );
  await addMessages(
    Array.from({ length: 40 }, (_, index) => ({ index, text, tool: "none" })),
  );

  const { pages, reads } = await repair();

  expect(pages.map((page) => page.length)).toEqual(
    Array.from({ length: 20 }, () => 2),
  );
  expect(reads.slice(0, 3)).toEqual([40, 3, 3]);
  expect(Math.max(...reads.slice(1))).toBe(3);
});

test("documents of an earlier form are all written again", async () => {
  await addMessages([
    { index: 0, text: "When does the lease end", tool: "none" },
    { index: 1, text: "At the end of the year", tool: "none" },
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
  await addMessages([
    { index: 0, text: "When does the lease end", tool: "none" },
  ]);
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
