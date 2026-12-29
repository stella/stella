/**
 * A rebuild of a chat's search documents meets the two writers whose cascades
 * remove those documents: the deletion of the chat, and an edit that removes
 * messages. Both hold the chat's row before the cascade, so the rebuild takes
 * the row first and either side waits there, holding nothing the other needs.
 */

import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { withTimeout } from "@stll/concurrency/with-timeout";

import { member, organization, user } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  chatMessages,
  chatMessageSearchDocuments,
  chatThreads,
  chatThreadSearchDocuments,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockChatThreadAgainstDeletionOnTx,
  lockChatThreadForTurnOnTx,
} from "@/api/lib/db/aggregate-lock";
import {
  refreshRun,
  repairChatThreadSearchDocument,
  upsertChatThreadSearchDocument,
} from "@/api/lib/search/index-chat";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { observedTransaction } from "@/api/tests/helpers/observed-transaction";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  type InterleavingToken,
  withInterleaving,
} from "@/api/tests/helpers/transaction-interleaving";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

// timeout: two PostgreSQL sessions meet at a lock barrier.
setDefaultTimeout(60_000);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const SEED_AT = new Date("2026-06-06T08:00:00.000Z");
const BARRIER_TIMEOUT_MS = 10_000;

type Client = ReturnType<GatedTestClientScope["openClient"]>;
type RebuildDatabase = Pick<typeof rootDb, "transaction">;

type Scene = {
  organizationId: SafeId<"organization">;
  removedMessageId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

const seedOwner = async ({ db }: Client, scene: Scene) => {
  await db.insert(organization).values({
    id: scene.organizationId,
    name: "Chat search order",
    slug: scene.organizationId,
    createdAt: SEED_AT,
  });
  await db.insert(user).values({
    id: scene.userId,
    name: "Chat member",
    email: `${scene.userId}@example.test`,
  });
  await db.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId: scene.organizationId,
    userId: scene.userId,
    role: "owner",
    createdAt: SEED_AT,
  });
};

/**
 * A chat of two messages whose search documents exist, as after a first turn,
 * and whose messages have changed since, so a rebuild writes every document.
 */
const seedChat = async ({ db }: Client, scene: Scene) => {
  const { organizationId, removedMessageId, threadId, userId } = scene;
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId,
    title: "Lease questions",
    userId,
    createdAt: SEED_AT,
    updatedAt: SEED_AT,
  });
  await db.insert(chatMessages).values(
    [createSafeId<"chatMessage">(), removedMessageId].map((id, index) => ({
      id,
      threadId,
      userId,
      role: "user" as const,
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: `Lease question ${index}` }],
      }),
      createdAt: new Date(SEED_AT.getTime() + index),
    })),
  );
  await upsertChatThreadSearchDocument(threadId, refreshRun(db));
  await db
    .update(chatMessages)
    .set({
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Rent question" }],
      }),
    })
    .where(eq(chatMessages.threadId, threadId));
};

const withScene = async (
  run: (
    scene: Scene,
    setup: Client,
    openClient: GatedTestClientScope["openClient"],
  ) => Promise<void>,
) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const setup = openClient();
      const scene: Scene = {
        organizationId: mintAuthProviderId<"organization">(),
        removedMessageId: createSafeId<"chatMessage">(),
        threadId: createSafeId<"chatThread">(),
        userId: mintAuthProviderId<"user">(),
      };
      try {
        await seedOwner(setup, scene);
        await run(scene, setup, openClient);
      } finally {
        await setup.db
          .delete(chatThreads)
          .where(eq(chatThreads.organizationId, scene.organizationId));
        await setup.db
          .delete(searchProjectionRepairQueue)
          .where(eq(searchProjectionRepairQueue.sourceId, scene.threadId));
        await deleteOrganizationsForTest(setup.db, [scene.organizationId]);
        await setup.db.delete(user).where(eq(user.id, scene.userId));
      }
    },
  );
};

const pidOf = async ({ db }: Client) => {
  const rows = await db
    .select({ pid: sql<number>`pg_backend_pid()` })
    .from(sql`(SELECT 1) AS backend_identity`);
  return rows.at(0)?.pid ?? panic("Backend identity missing");
};

const documentCounts = async ({ db }: Client, { threadId }: Scene) => ({
  messages: await db.$count(
    chatMessageSearchDocuments,
    eq(chatMessageSearchDocuments.threadId, threadId),
  ),
  threads: await db.$count(
    chatThreadSearchDocuments,
    eq(chatThreadSearchDocuments.threadId, threadId),
  ),
});

const REBUILDS = ["repair", "refresh"] as const;

type RebuildOptions = {
  database: RebuildDatabase;
  rebuild: (typeof REBUILDS)[number];
  scene: Scene;
  setup: Client;
};

/** The production rebuild on `database`; a repair gets a current mark first. */
const prepareRebuild = async ({
  database,
  rebuild,
  scene: { threadId },
  setup: { db },
}: RebuildOptions): Promise<() => Promise<void>> => {
  switch (rebuild) {
    case "refresh":
      return async () =>
        await upsertChatThreadSearchDocument(threadId, refreshRun(database));
    case "repair": {
      await db.transaction(
        async (tx) => await enqueueChatThreadSearchRepairs(tx, [threadId]),
      );
      const marks = await db
        .select({ revision: searchProjectionRepairQueue.revision })
        .from(searchProjectionRepairQueue)
        .where(eq(searchProjectionRepairQueue.sourceId, threadId));
      const { revision } = marks.at(0) ?? panic("The chat was not marked");
      return async () =>
        await repairChatThreadSearchDocument(
          { kind: "chat-thread", revision, sourceId: threadId },
          database,
        );
    }
    default:
      rebuild satisfies never;
      return panic("Unknown rebuild");
  }
};

/** The rebuild's database: `after` runs behind each statement of its steps. */
const observedDatabase = (
  { db }: Client,
  after: Parameters<typeof observedTransaction>[1],
): RebuildDatabase => ({
  transaction: async (run) =>
    await db.transaction(
      async (tx) => await run(observedTransaction(tx, after)),
    ),
});

const REMOVALS = ["chat deletion", "message removal"] as const;

const removeOnTx = async (
  tx: Transaction,
  removal: (typeof REMOVALS)[number],
  { removedMessageId, threadId }: Scene,
) => {
  switch (removal) {
    case "chat deletion":
      await tx.delete(chatThreads).where(eq(chatThreads.id, threadId));
      return;
    case "message removal":
      await lockChatThreadForTurnOnTx({ threadId, tx });
      await tx
        .delete(chatMessages)
        .where(eq(chatMessages.id, removedMessageId));
      return;
    default:
      removal satisfies never;
      panic("Unknown removal");
  }
};

const PAUSES = [
  "INSERT INTO chat_message_search_documents",
  "INSERT INTO chat_thread_search_documents",
] as const;

const rebuildFirst = REBUILDS.flatMap((rebuild) =>
  REMOVALS.flatMap((removal) =>
    PAUSES.map((pause) => ({ pause, rebuild, removal })),
  ),
);

if (!databaseUrl || !runPostgresTests) {
  describe.skip("chat search rebuild lock order (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("chat search rebuild lock order (postgres)", () => {
    // The control writes the documents before it holds the chat's row. The
    // second statement rewrites a row its own transaction wrote, so Postgres
    // checks the reference to the chat again and waits for the deletion, which
    // waits for that same document.
    const participants = (scene: Scene, first: "document" | "chat row") => {
      const { threadId } = scene;
      let gone = false;
      const row = {
        name: "row",
        run: async (tx: Transaction) => {
          gone = !(await lockChatThreadAgainstDeletionOnTx({ threadId, tx }));
        },
      };
      const writes = [
        {
          name: "document",
          run: async (tx: Transaction) => {
            if (gone) {
              return;
            }
            await tx
              .insert(chatThreadSearchDocuments)
              .values({ threadId, title: "Rebuilt" })
              .onConflictDoUpdate({
                target: chatThreadSearchDocuments.threadId,
                set: { title: "Rebuilt" },
              });
          },
        },
        {
          name: "generation",
          run: async (tx: Transaction) => {
            if (gone) {
              return;
            }
            await tx
              .update(chatThreadSearchDocuments)
              .set({ previewGeneration: Bun.randomUUIDv7() })
              .where(eq(chatThreadSearchDocuments.threadId, threadId));
          },
        },
      ];
      return {
        a: {
          steps: [
            {
              name: "delete",
              run: async (tx: Transaction) =>
                await removeOnTx(tx, "chat deletion", scene),
            },
          ],
        },
        b: { steps: first === "document" ? writes : [row, ...writes] },
        reset: () => {
          gone = false;
        },
      };
    };

    test("a document written before the chat's row deadlocks with the deletion", async () => {
      await withScene(async (scene, setup) => {
        const { a, b } = participants(scene, "document");
        const results = await withInterleaving({
          databaseUrl,
          a,
          b,
          schedules: [
            ["b.document", "a.delete", "b.generation", "a.commit", "b.commit"],
          ],
          reset: async () => await seedChat(setup, scene),
          readState: async () => await documentCounts(setup, scene),
          invariant: ({ blocked, outcomes }) => {
            expect(blocked).toContain("a.delete");
            expect([outcomes.a.status, outcomes.b.status].toSorted()).toEqual([
              "committed",
              "deadlock",
            ]);
          },
        });
        expect(results).toHaveLength(1);
      });
    });

    test("the chat's row first lets both finish in either order", async () => {
      await withScene(async (scene, setup) => {
        const { a, b, reset } = participants(scene, "chat row");
        const schedules: InterleavingToken[][] = [
          [
            "b.row",
            "a.delete",
            "b.document",
            "b.generation",
            "b.commit",
            "a.commit",
          ],
          [
            "a.delete",
            "b.row",
            "a.commit",
            "b.document",
            "b.generation",
            "b.commit",
          ],
        ];
        const results = await withInterleaving({
          databaseUrl,
          a,
          b,
          schedules,
          reset: async () => {
            reset();
            await seedChat(setup, scene);
          },
          readState: async () => await documentCounts(setup, scene),
          invariant: ({ outcomes, state }) => {
            expect(outcomes).toEqual({
              a: { status: "committed" },
              b: { status: "committed" },
            });
            expect(state).toEqual({ messages: 0, threads: 0 });
          },
        });
        expect(results.map(({ blocked }) => blocked)).toEqual([
          ["a.delete"],
          ["b.row"],
        ]);
      });
    });

    test.each(rebuildFirst)(
      "a $removal waits at the chat's row while a $rebuild is past '$pause'",
      async ({ pause, rebuild, removal }) => {
        await withScene(async (scene, setup, openClient) => {
          await seedChat(setup, scene);
          const rebuilding = openClient();
          const removing = openClient();
          const observer = openClient();
          const paused = Promise.withResolvers<undefined>();
          const release = Promise.withResolvers<undefined>();
          const run = await prepareRebuild({
            database: observedDatabase(
              rebuilding,
              async ({ sql: statement }) => {
                if (statement.includes(pause)) {
                  paused.resolve(undefined);
                  await release.promise;
                }
              },
            ),
            rebuild,
            scene,
            setup,
          });
          const holdingPid = await pidOf(rebuilding);
          const waitingPid = await pidOf(removing);
          const pending: Promise<void>[] = [run()];
          try {
            await withTimeout(async () => await paused.promise, {
              label: "the rebuild to write its documents",
              timeoutMs: BARRIER_TIMEOUT_MS,
            });
            // A plain update of the chat goes through while the step is open.
            await observer.db.transaction(async (tx) => {
              await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
              await tx
                .update(chatThreads)
                .set({ title: "Renamed" })
                .where(eq(chatThreads.id, scene.threadId));
            });
            pending.push(
              removing.db.transaction(
                async (tx) => await removeOnTx(tx, removal, scene),
              ),
            );
            await waitForBlockedPid(observer.sql, { waitingPid, holdingPid });
            // The waiting side does not hold the row the rebuild may still
            // check: NOWAIT raises if it does.
            const free = await observer.db.execute(
              sql`SELECT id FROM chat_threads WHERE id = ${scene.threadId} FOR KEY SHARE NOWAIT`,
            );
            expect(free).toHaveLength(1);
          } finally {
            release.resolve(undefined);
            await Promise.allSettled(pending);
          }
          await Promise.all(pending);
          if (removal === "chat deletion") {
            expect(await documentCounts(setup, scene)).toEqual({
              messages: 0,
              threads: 0,
            });
            return;
          }
          const left = await setup.db
            .select({ id: chatMessageSearchDocuments.messageId })
            .from(chatMessageSearchDocuments)
            .where(eq(chatMessageSearchDocuments.threadId, scene.threadId));
          expect(left).toHaveLength(1);
          expect(left).not.toContainEqual({ id: scene.removedMessageId });
        });
      },
    );

    test("a repair queued behind another holds nothing a turn waits for", async () => {
      await withScene(async (scene, setup, openClient) => {
        await seedChat(setup, scene);
        const first = openClient();
        const second = openClient();
        const turn = openClient();
        const observer = openClient();
        const paused = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const turnDone = Promise.withResolvers<undefined>();
        const stepping = observedDatabase(first, async ({ sql: statement }) => {
          if (statement.includes("INSERT INTO chat_message_search_documents")) {
            paused.resolve(undefined);
            await release.promise;
          }
        });
        let released = false;
        const runFirst = await prepareRebuild({
          database: {
            // Between two steps the first repair holds nothing; its next step
            // stays away until the turn is through.
            transaction: async (run) => {
              if (released) {
                await turnDone.promise;
              }
              return await stepping.transaction(run);
            },
          },
          rebuild: "repair",
          scene,
          setup,
        });
        const marks = await setup.db
          .select({ revision: searchProjectionRepairQueue.revision })
          .from(searchProjectionRepairQueue)
          .where(eq(searchProjectionRepairQueue.sourceId, scene.threadId));
        const { revision } = marks.at(0) ?? panic("The chat was not marked");
        const firstPid = await pidOf(first);
        const secondPid = await pidOf(second);
        const turnPid = await pidOf(turn);
        const pending: Promise<void>[] = [runFirst()];
        try {
          await withTimeout(async () => await paused.promise, {
            label: "the first repair to write its documents",
            timeoutMs: BARRIER_TIMEOUT_MS,
          });
          pending.push(
            repairChatThreadSearchDocument(
              { kind: "chat-thread", revision, sourceId: scene.threadId },
              second.db,
            ),
          );
          await waitForBlockedPid(observer.sql, {
            waitingPid: secondPid,
            holdingPid: firstPid,
          });
          // A row lock gives its transaction an id; the queue lock does not.
          const queued = await observer.db.execute<{ xid: string | null }>(
            sql`SELECT backend_xid::text AS xid FROM pg_stat_activity WHERE pid = ${secondPid}`,
          );
          expect([...queued]).toEqual([{ xid: null }]);
          const taken = turn.db.transaction(
            async (tx) =>
              await lockChatThreadForTurnOnTx({
                threadId: scene.threadId,
                tx,
              }),
          );
          pending.push(
            taken.then((locked) => {
              expect(locked).toBe(true);
              return undefined;
            }),
          );
          await waitForBlockedPid(observer.sql, {
            waitingPid: turnPid,
            holdingPid: firstPid,
          });
          released = true;
          release.resolve(undefined);
          await withTimeout(async () => await taken, {
            label: "the turn to go through after the step under way",
            timeoutMs: BARRIER_TIMEOUT_MS,
          });
        } finally {
          released = true;
          release.resolve(undefined);
          turnDone.resolve(undefined);
          await Promise.allSettled(pending);
        }
        await Promise.all(pending);
        expect(await documentCounts(setup, scene)).toEqual({
          messages: 2,
          threads: 1,
        });
      });
    });

    test.each(REBUILDS)(
      "a %s that waited for the chat's deletion ends without an error or a document",
      async (rebuild) => {
        await withScene(async (scene, setup, openClient) => {
          await seedChat(setup, scene);
          const rebuilding = openClient();
          const removing = openClient();
          const observer = openClient();
          const run = await prepareRebuild({
            database: rebuilding.db,
            rebuild,
            scene,
            setup,
          });
          const waitingPid = await pidOf(rebuilding);
          const holdingPid = await pidOf(removing);
          const waited = await removing.db.transaction(async (tx) => {
            await removeOnTx(tx, "chat deletion", scene);
            const settled = Promise.allSettled([run()]);
            await waitForBlockedPid(observer.sql, { waitingPid, holdingPid });
            return { settled };
          });
          expect(await waited.settled).toEqual([
            { status: "fulfilled", value: undefined },
          ]);
          expect(await documentCounts(setup, scene)).toEqual({
            messages: 0,
            threads: 0,
          });
        });
      },
    );
  });
}
