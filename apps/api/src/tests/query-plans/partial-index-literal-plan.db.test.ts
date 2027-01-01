import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { databaseRelations } from "@/api/db/database-relations";
import {
  chatThreads,
  chatTurns,
  desktopEditSessions,
  RUNNING_TIME_TIMER_INDEX_NAME,
  timeEntries,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { reserveChatTurnOnTx } from "@/api/handlers/chat/chat-turn-persistence";
import { loadChatMessagePage } from "@/api/handlers/chat/message-page";
import { hasActiveTurnOnTx } from "@/api/handlers/chat/messages/revisions/has-active-turn";
import { sharedRewriteWaitsForOnTx } from "@/api/handlers/chat/thread-shares/rewrites";
import {
  endInFlightCoworkOnTx,
  refuseFirstShareWhileTurnRunsOnTx,
} from "@/api/handlers/chat/thread-shares/shared";
import { pauseRunningTimers } from "@/api/lib/billing/time-timers";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { readActiveChatTurnStatusOnTx } from "@/api/lib/db/chat-queue-gate";
import {
  readComputerAwayThreadsOfSenderOnTx,
  readDueQueueHeadOnTx,
  sweepComputerAwayThreadsOnTx,
  sweepThreadsWithDueQueueOnTx,
} from "@/api/lib/db/chat-queue-system";
import { openOwnDesktopEditSessionTargetPredicates } from "@/api/lib/desktop-edit-session-predicates";
import { readUnsavedText } from "@/api/lib/entities/unsaved-text";
import { memberOpenApprovals } from "@/api/lib/member-assignment-offboarding";
import { lockLegalHoldOrganization } from "@/api/lib/workspaces/legal-holds/holds";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import {
  explainRoot,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";

/**
 * A stored plan knows no parameter values, so it may use a partial index only
 * when the statement's own text implies the index condition. Each read below
 * runs as the product runs it; its statements are then planned without values
 * while the named indexes are the only ones their table offers.
 */

const threadId = createSafeId<"chatThread">();
const workspaceId = createSafeId<"workspace">();
const entityId = createSafeId<"entity">();
const userId = toSafeId<"user">("plan-user");
const organizationId = toSafeId<"organization">("plan-organization");

const ACTIVE_TURN = {
  table: "chat_turns",
  indexes: ["chat_turns_active_thread_v2_uidx"],
} as const;
const OPEN_EDIT_OF_DOCUMENT = {
  table: "desktop_edit_sessions",
  indexes: ["desktop_edit_sessions_live_entity_created_id_idx"],
} as const;

/** A scan that checks the state row by row; the index condition would imply it. */
const STATE_COLUMN = /\b(?:state|status)\b/u;

type PlannedRead = {
  name: string;
  table: string;
  indexes: readonly string[];
  run: (tx: Transaction) => Promise<unknown>;
};

/** One entry per read; a new read of a partial index adds its own. */
const READS: readonly PlannedRead[] = [
  {
    name: "a thread's active turn status",
    ...ACTIVE_TURN,
    run: async (tx) => await readActiveChatTurnStatusOnTx({ threadId, tx }),
  },
  {
    name: "a thread's message page",
    ...ACTIVE_TURN,
    run: async (tx) => await loadChatMessagePage({ threadId, tx, userId }),
  },
  {
    name: "whether a thread has an active turn",
    ...ACTIVE_TURN,
    run: async (tx) => await hasActiveTurnOnTx({ threadId, tx }),
  },
  {
    name: "whether a thread takes a new turn",
    ...ACTIVE_TURN,
    run: async (tx) =>
      await withChatRunPings(
        async (pings) => await reserveChatTurnOnTx({ pings, threadId, tx }),
      ),
  },
  {
    name: "what a shared rewrite waits for",
    ...ACTIVE_TURN,
    run: async (tx) =>
      await sharedRewriteWaitsForOnTx({ threadId, tx, userId }),
  },
  {
    name: "a leaving co-worker's turn",
    ...ACTIVE_TURN,
    run: async (tx) => {
      await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
      await lockChatThreadForTurnOnTx({ threadId, tx });
      return await withChatRunPings(
        async (pings) =>
          await endInFlightCoworkOnTx({
            of: { type: "member", userId },
            organizationId,
            pings,
            threadId,
            tx,
          }),
      );
    },
  },
  {
    name: "whether a first share waits",
    ...ACTIVE_TURN,
    run: async (tx) =>
      await refuseFirstShareWhileTurnRunsOnTx({ threadId, tx }),
  },
  {
    name: "a queue's due head",
    ...ACTIVE_TURN,
    run: async (tx) => await readDueQueueHeadOnTx({ threadId, tx }),
  },
  {
    name: "the threads with a due queue",
    ...ACTIVE_TURN,
    run: async (tx) => await sweepThreadsWithDueQueueOnTx({ limit: 10, tx }),
  },
  {
    name: "a sender's held threads",
    ...ACTIVE_TURN,
    run: async (tx) =>
      await readComputerAwayThreadsOfSenderOnTx({ organizationId, tx, userId }),
  },
  {
    name: "all held threads",
    ...ACTIVE_TURN,
    run: async (tx) =>
      await sweepComputerAwayThreadsOnTx({
        afterThreadId: threadId,
        limit: 10,
        tx,
      }),
  },
  {
    name: "a member's running timer",
    table: "time_timers",
    indexes: [RUNNING_TIME_TIMER_INDEX_NAME],
    run: async (tx) =>
      await pauseRunningTimers({
        now: new Date(0),
        owner: { organizationId, userId },
        recordAuditEvent: async () => {},
        tx,
      }),
  },
  {
    name: "unsaved text of documents",
    ...OPEN_EDIT_OF_DOCUMENT,
    run: async (tx) =>
      await readUnsavedText({
        entityIds: [entityId],
        organizationId,
        savedRooms: [],
        tx,
        userId,
        workspaceId,
      }),
  },
  {
    name: "a person's open edit of a document",
    table: "desktop_edit_sessions",
    indexes: ["desktop_edit_sessions_open_uidx"],
    run: async (tx) =>
      await tx
        .select({ id: desktopEditSessions.id })
        .from(desktopEditSessions)
        .where(
          and(
            ...openOwnDesktopEditSessionTargetPredicates({
              entityId,
              propertyId: createSafeId<"property">(),
              userId,
              workspaceId,
            }),
          ),
        ),
  },
  {
    name: "a member's open approvals",
    table: "time_entries",
    indexes: [
      "time_entries_approval_queue_idx",
      "time_entries_submitted_queue_idx",
    ],
    run: async (tx) =>
      await tx
        .select({ id: timeEntries.id })
        .from(timeEntries)
        .where(
          memberOpenApprovals({
            scope: { type: "organization", organizationId },
            userId,
          }),
        ),
  },
];

let client: PGlite;

// timeout: boots the whole schema.
beforeAll(async () => {
  client = await createTestPglite();
  // Some reads ask for the turn only of a thread that exists.
  await drizzle({ client }).transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.insert(chatThreads).values({
      id: threadId,
      organizationId,
      title: "Plan thread",
      userId,
    });
  });
}, 120_000);

afterAll(async () => {
  await client.close();
});

/**
 * The indexes a read's statements scan `table` through, planned without
 * values: null for a scan by state outside them. A scan that asks nothing of
 * the state, such as a message's own turn, is not one of these reads.
 */
const plannedIndexes = async ({
  indexes,
  run,
  table,
}: Omit<PlannedRead, "name">): Promise<(string | null)[]> => {
  const statements: string[] = [];
  const db = drizzle({
    client,
    relations: databaseRelations,
    logger: {
      logQuery: (query) => {
        statements.push(query);
      },
    },
  });
  await db.transaction(async (tx) => await run(testTransaction(tx)));
  const reads = statements.filter((text) => text.includes(`"${table}"`));
  expect(reads.length).toBeGreaterThan(0);

  return await client.transaction(async (tx) => {
    await tx.exec("SET LOCAL enable_seqscan = off");
    const others = await tx.query(
      `UPDATE pg_catalog.pg_index i SET indisvalid = false
         FROM pg_catalog.pg_class c
        WHERE c.oid = i.indexrelid AND i.indrelid = $1::regclass
          AND c.relname <> ALL ($2::text[])
        RETURNING c.relname`,
      [`public.${table}`, [...indexes]],
    );
    expect(others.rows.length).toBeGreaterThan(0);
    const used: (string | null)[] = [];
    for (const text of reads) {
      // db-await-in-loop: one plan after the other on the one connection.
      const [explained] = await tx.exec(
        `EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${text}`,
      );
      used.push(
        ...scanOccurrences(explainRoot(explained?.rows))
          .filter(
            ({ filter, index, relation }) =>
              relation === table &&
              (index !== null || STATE_COLUMN.test(filter ?? "")),
          )
          .flatMap(({ index }) => index?.split(", ") ?? [null]),
      );
    }
    await tx.rollback();
    return used;
  });
};

describe("a stored plan reads through the partial index", () => {
  test.each(READS)("$name", async ({ indexes, run, table }) => {
    const used = await plannedIndexes({ indexes, run, table });
    expect(new Set(used)).toEqual(new Set(indexes));
  });

  test("a bound state does not reach it", async () => {
    const used = await plannedIndexes({
      ...ACTIVE_TURN,
      run: async (tx) =>
        await tx
          .select({ id: chatTurns.id })
          .from(chatTurns)
          .where(
            and(
              eq(chatTurns.threadId, threadId),
              // The control: a bound state is what the reads above never send.
              inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
            ),
          ),
    });
    expect(used).toEqual([null]);
  });
});
