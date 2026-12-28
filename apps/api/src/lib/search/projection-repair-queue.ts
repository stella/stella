import { panic, Result, UnhandledException } from "better-result";
import { and, asc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";

import type { rootDb, Transaction } from "@/api/db/root";
import {
  chatThreads,
  contacts,
  entities,
  SEARCH_PROJECTION_KINDS,
  searchProjectionRepairQueue,
  workspaceContacts,
  workspaces,
} from "@/api/db/schema";
import type { SearchProjectionKind } from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { withOwnerOrganizationScope } from "@/api/lib/db/owner-organization-scope";
import { errorTag } from "@/api/lib/errors/utils";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import { repairChatThreadSearchDocument } from "@/api/lib/search/index-chat";
import {
  type CitationLookup,
  type IndexEntityDependencies,
  repairSearchDocument,
  upsertSearchDocument,
} from "@/api/lib/search/index-entity";
import {
  repairContactSearchDocument,
  repairWorkspaceSearchDocument,
} from "@/api/lib/search/index-global";
import { lockCurrentSearchProjectionRepair } from "@/api/lib/search/projection-repair-fence";
import type { SearchProjectionRepairFence } from "@/api/lib/search/projection-repair-fence";

/**
 * The one path by which the search projection of an edited entity, contact,
 * matter, or chat is brought up to date.
 *
 * A mutation marks its source dirty inside its own transaction, so the mark
 * commits or rolls back with the edit. After the commit the caller flushes
 * that mark (`projection-repair-flush.ts`): the same claim/repair/settle
 * steps the scheduler runs, applied to the rows it just wrote. A flush lost to a restart, a crash, or a deploy
 * changes nothing durable — the row is still there, and the standing drain
 * repairs it on its next pass.
 *
 * Repairs are idempotent. Each upsert helper reads its source and no-ops when
 * the source is gone, so a queued row for a deleted source is dropped rather
 * than resurrected, and repeating a repair rewrites the same projection.
 */

/** Rows a scheduled drain claims per run. */
export const SEARCH_PROJECTION_REPAIR_BATCH_SIZE = 32;

/**
 * Repairs in flight at once. Each one opens its own transaction on the owner
 * pool, so the batch is drained by a fixed number of workers rather than all
 * at once; the bound is what keeps a backlog from crowding out request work.
 */
const SEARCH_PROJECTION_REPAIR_CONCURRENCY = 4;

const REPAIR_RETRY_BASE_SECONDS = 60;
const REPAIR_RETRY_MAX_SECONDS = 6 * 60 * 60;
const RELATED_WORKSPACE_REPAIR_BATCH_SIZE = 100;
/**
 * A repair that fails this many times is parked (`next_attempt_at =
 * infinity`): the claim query never picks it up again, so a permanently
 * failing row cannot loop. A later real edit re-marks the row, which resets
 * the schedule and un-parks it.
 */
const REPAIR_MAX_ATTEMPTS = 8;

export const SEARCH_PROJECTION_KIND = {
  "chat-thread": "chat-thread",
  contact: "contact",
  entity: "entity",
  workspace: "workspace",
} as const satisfies Record<SearchProjectionKind, SearchProjectionKind>;

/** Owner-level handle; the queue is system state, not tenant-scoped work. */
type SearchProjectionRepairDb = Pick<
  typeof rootDb,
  "delete" | "select" | "update"
>;

/**
 * The one connection a drain or flush runs on: the queue claims and
 * settlements, and every projection rebuild they trigger.
 */
type SearchProjectionRepairDatabase = SearchProjectionRepairDb &
  Pick<typeof rootDb, "query" | "transaction">;

export type SearchProjectionRepairOutcome = {
  failed: number;
  repaired: number;
};

export type SearchProjectionRepairClaim = {
  [Kind in SearchProjectionKind]: {
    kind: Kind;
    organizationId: SafeId<"organization">;
    revision: string;
    sourceId: string;
  };
}[SearchProjectionKind];

type SearchProjectionRepairClaimOf<Kind extends SearchProjectionKind> = Extract<
  SearchProjectionRepairClaim,
  { kind: Kind }
>;

type ClaimedRepair = SearchProjectionRepairClaim & { attempts: number };

/**
 * An `unfinished` repair published what it could, and its source still waits
 * for the rest: the mark stays and follows the schedule of a failed repair.
 * A `deferred` one left the rest to the job: its mark stays as it is.
 */
export type SearchProjectionRepairResult =
  "repaired" | "unfinished" | "deferred";

export type SearchProjectionRepairDeps = {
  db: SearchProjectionRepairDb;
  repair: {
    [Kind in SearchProjectionKind]: (
      claim: SearchProjectionRepairClaimOf<Kind>,
      lookup: CitationLookup,
    ) => Promise<SearchProjectionRepairResult>;
  };
};

/**
 * Marks one keyset page of related matters without reading the contact
 * outside its organization scope.
 */
const markContactWorkspacePage = async (
  tx: Transaction,
  claim: SearchProjectionRepairClaimOf<"contact">,
  after: SafeId<"workspace"> | null,
): Promise<SafeId<"workspace">[]> => {
  const contactId = toSafeId<"contact">(claim.sourceId);
  const rows = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .leftJoin(
      workspaceContacts,
      eq(workspaceContacts.workspaceId, workspaces.id),
    )
    .where(
      and(
        eq(workspaces.organizationId, claim.organizationId),
        after ? gt(workspaces.id, after) : undefined,
        or(
          eq(workspaces.clientId, contactId),
          eq(workspaceContacts.contactId, contactId),
        ),
      ),
    )
    .groupBy(workspaces.id)
    .orderBy(asc(workspaces.id))
    .limit(RELATED_WORKSPACE_REPAIR_BATCH_SIZE);
  // Each page commits separately from the contact projection. A worker
  // superseded between pages must not restart a matter's retry schedule.
  if (
    rows.length === 0 ||
    !(await lockCurrentSearchProjectionRepair(tx, claim))
  ) {
    return [];
  }
  const ids = rows.map(({ id }) => id);
  await enqueueWorkspaceSearchRepairs(tx, ids);
  return ids;
};

const enqueueAndFlushContactWorkspaces = async (
  claim: SearchProjectionRepairClaimOf<"contact">,
  database: SearchProjectionRepairDatabase,
): Promise<void> => {
  let after: SafeId<"workspace"> | null = null;
  while (true) {
    const pageAfter = after;
    // db-await-in-loop: keyset walk over the contact's matters, one page per round.
    const workspaceIds = await withAggregateTransaction(
      database,
      async (tx): Promise<SafeId<"workspace">[]> =>
        await markContactWorkspacePage(tx, claim, pageAfter),
    );
    if (workspaceIds.length === 0) {
      return;
    }
    // db-await-in-loop: flush the page just enqueued before reading the next.
    await flushSearchRepairs({
      deps: createSearchProjectionRepairDeps(database),
      kind: SEARCH_PROJECTION_KIND.workspace,
      sourceIds: workspaceIds,
    });
    if (workspaceIds.length < RELATED_WORKSPACE_REPAIR_BATCH_SIZE) {
      return;
    }
    after = workspaceIds.at(-1) ?? panic("Related workspace page was empty");
  }
};

/**
 * Repairing a contact marks every matter its text reaches, then flushes those
 * marks through the workspace repair path. A workspace projection therefore
 * always publishes under its own revision, including contact-driven rebuilds.
 */
const repairContactProjection = async (
  claim: SearchProjectionRepairClaimOf<"contact">,
  database: SearchProjectionRepairDatabase,
): Promise<void> => {
  const { organizationId } = claim;
  await withOwnerOrganizationScope(
    database,
    organizationId,
    async (tx) => await repairContactSearchDocument(claim, tx),
  );
  await enqueueAndFlushContactWorkspaces(claim, database);
};

/** A document whose citations are left to look up stays queued for them. */
export const repairEntityProjection = async (
  claim: SearchProjectionRepairFence<"entity">,
  lookup: CitationLookup,
  dependencies: IndexEntityDependencies,
): Promise<SearchProjectionRepairResult> => {
  const left = await repairSearchDocument(claim, lookup, dependencies);
  switch (left) {
    case "none":
      return "repaired";
    case "failed":
      return "unfinished";
    case "due":
      return "deferred";
    default:
      left satisfies never;
      return panic("Unknown rest of a document repair");
  }
};

/**
 * Claims, settlements and every projection rebuild bound to one connection,
 * so no part of a drain or a flush reaches for a connection of its own.
 * Contact and matter projections read contacts, which the owner connection
 * reaches only inside the organization the queued source belongs to.
 */
export const createSearchProjectionRepairDeps = (
  database: SearchProjectionRepairDatabase,
): SearchProjectionRepairDeps => ({
  db: database,
  repair: {
    "chat-thread": async (claim) => {
      await repairChatThreadSearchDocument(claim, database);
      return "repaired";
    },
    contact: async (claim) => {
      await repairContactProjection(claim, database);
      return "repaired";
    },
    entity: async (claim, lookup) =>
      await repairEntityProjection(claim, lookup, { database }),
    workspace: async (claim) => {
      const { organizationId } = claim;
      await withOwnerOrganizationScope(
        database,
        organizationId,
        async (tx) => await repairWorkspaceSearchDocument(claim, tx),
      );
      return "repaired";
    },
  },
});

const uniqueIds = <T extends string>(ids: readonly T[]): T[] => [
  ...new Set(ids),
];

/**
 * Every mark is written as one `INSERT ... SELECT` over the source table, so
 * the tenant comes from the source row rather than from the caller, and the
 * read runs under the caller's own scope: a session can only mark what it can
 * already see.
 */
const markedFrom = (kind: SearchProjectionKind) => ({
  attempts: sql<number>`0`.as("attempts"),
  enqueuedAt: sql<Date>`now()`.as("enqueued_at"),
  kind: sql<SearchProjectionKind>`${kind}`.as("kind"),
  nextAttemptAt: sql<Date>`now()`.as("next_attempt_at"),
  revision: sql<string>`gen_random_uuid()`.as("revision"),
});

/**
 * A repeat mutation lands on the same key and rewrites its revision, so a
 * burst of edits is one pending repair rather than a queue of them, and the
 * attempt schedule restarts because the new edit deserves a fresh try.
 */
const onRepeatedMark = {
  set: {
    attempts: sql`0`,
    enqueuedAt: sql`excluded.enqueued_at`,
    nextAttemptAt: sql`excluded.next_attempt_at`,
    organizationId: sql`excluded.organization_id`,
    revision: sql`excluded.revision`,
  },
  target: [
    searchProjectionRepairQueue.kind,
    searchProjectionRepairQueue.sourceId,
  ],
};

export const enqueueEntitySearchRepairs = async (
  tx: Transaction,
  entityIds: readonly SafeId<"entity">[],
): Promise<void> => {
  const ids = uniqueIds(entityIds);
  if (ids.length === 0) {
    return;
  }
  await tx
    .insert(searchProjectionRepairQueue)
    .select(
      tx
        .select({
          ...markedFrom(SEARCH_PROJECTION_KIND.entity),
          organizationId: workspaces.organizationId,
          sourceId: entities.id,
        })
        .from(entities)
        .innerJoin(workspaces, eq(workspaces.id, entities.workspaceId))
        .where(inArray(entities.id, ids)),
    )
    .onConflictDoUpdate(onRepeatedMark);
};

type IndexEntityProjectionOptions = {
  entityId: SafeId<"entity">;
  lookup: CitationLookup;
};

/**
 * Rebuilds one entity's projection now, for a caller that holds no mark. The
 * text is published in any case; when citations are left to look up, the mark
 * that repeats or runs the lookup commits with it.
 */
export const indexEntityProjection = async (
  database: NonNullable<IndexEntityDependencies["database"]>,
  { entityId, lookup }: IndexEntityProjectionOptions,
  dependencies: Omit<IndexEntityDependencies, "database"> = {},
): Promise<void> => {
  await upsertSearchDocument(
    entityId,
    { ...dependencies, database },
    {
      type: "queueing",
      lookup,
      queueUnfinished: async (tx) =>
        await enqueueEntitySearchRepairs(tx, [entityId]),
    },
  );
};

/** Whether the queue is going to repeat a document's repair by itself. */
export type EntityRepairOutlook = "pending" | "none";

export const readEntityRepairOutlook = async (
  tx: Pick<Transaction, "select">,
  entityId: SafeId<"entity">,
): Promise<EntityRepairOutlook> => {
  const marks = await tx
    .select({ sourceId: searchProjectionRepairQueue.sourceId })
    .from(searchProjectionRepairQueue)
    .where(
      and(
        eq(searchProjectionRepairQueue.kind, SEARCH_PROJECTION_KIND.entity),
        eq(searchProjectionRepairQueue.sourceId, entityId),
        // A parked repair waits for another change of its document.
        sql`${searchProjectionRepairQueue.nextAttemptAt} < 'infinity'::timestamptz`,
      ),
    )
    .limit(1);
  return marks.length === 0 ? "none" : "pending";
};

const markChatThreads = (
  tx: Transaction,
  ids: readonly SafeId<"chatThread">[],
) =>
  // audit: skip - a work mark; the edit in the same transaction is audited
  tx
    .insert(searchProjectionRepairQueue)
    .select(
      tx
        .select({
          ...markedFrom(SEARCH_PROJECTION_KIND["chat-thread"]),
          organizationId: chatThreads.organizationId,
          sourceId: chatThreads.id,
        })
        .from(chatThreads)
        .where(inArray(chatThreads.id, ids)),
    )
    .onConflictDoUpdate(onRepeatedMark);

/** For a chat's title and for the text of its messages. */
export const enqueueChatThreadSearchRepairs = async (
  tx: Transaction,
  threadIds: readonly SafeId<"chatThread">[],
): Promise<void> => {
  const ids = uniqueIds(threadIds);
  if (ids.length > 0) {
    await markChatThreads(tx, ids);
  }
};

/**
 * The same mark inside the statement that writes the chat, for the paths that
 * run on every message: `tx.with(mark).update(chatThreads)`. It needs no
 * reference in that statement: PostgreSQL always completes it.
 */
export const chatThreadSearchRepairMark = (
  tx: Transaction,
  threadId: SafeId<"chatThread">,
) => tx.$with("marked_chat_thread").as(markChatThreads(tx, [threadId]));

export const enqueueContactSearchRepairs = async (
  tx: Transaction,
  contactIds: readonly SafeId<"contact">[],
): Promise<void> => {
  const ids = uniqueIds(contactIds);
  if (ids.length === 0) {
    return;
  }
  await tx
    .insert(searchProjectionRepairQueue)
    .select(
      tx
        .select({
          ...markedFrom(SEARCH_PROJECTION_KIND.contact),
          organizationId: contacts.organizationId,
          sourceId: contacts.id,
        })
        .from(contacts)
        .where(inArray(contacts.id, ids)),
    )
    .onConflictDoUpdate(onRepeatedMark);
};

export const enqueueWorkspaceSearchRepairs = async (
  tx: Transaction,
  workspaceIds: readonly SafeId<"workspace">[],
): Promise<void> => {
  const ids = uniqueIds(workspaceIds);
  if (ids.length === 0) {
    return;
  }
  await tx
    .insert(searchProjectionRepairQueue)
    .select(
      tx
        .select({
          ...markedFrom(SEARCH_PROJECTION_KIND.workspace),
          organizationId: workspaces.organizationId,
          sourceId: workspaces.id,
        })
        .from(workspaces)
        .where(inArray(workspaces.id, ids)),
    )
    .onConflictDoUpdate(onRepeatedMark);
};

const claimedColumns = {
  attempts: searchProjectionRepairQueue.attempts,
  kind: searchProjectionRepairQueue.kind,
  organizationId: searchProjectionRepairQueue.organizationId,
  revision: searchProjectionRepairQueue.revision,
  sourceId: searchProjectionRepairQueue.sourceId,
};

type ClaimedRepairRow = Pick<
  typeof searchProjectionRepairQueue.$inferSelect,
  keyof typeof claimedColumns
>;

const claimedRepairFromRow = (row: ClaimedRepairRow): ClaimedRepair => {
  switch (row.kind) {
    case SEARCH_PROJECTION_KIND["chat-thread"]:
    case SEARCH_PROJECTION_KIND.contact:
    case SEARCH_PROJECTION_KIND.entity:
    case SEARCH_PROJECTION_KIND.workspace:
      return row;
    default:
      return panic(
        "Unexpected search projection repair kind",
        row.kind satisfies never,
      );
  }
};

// A delayed post-commit flush can arrive after a worker already backed off.
const repairDue = () =>
  lte(searchProjectionRepairQueue.nextAttemptAt, sql`now()`);

/**
 * Servers of two versions share the queue, so a row can carry a kind that only
 * the other one repairs. It stays queued for that version.
 */
const repairKnown = () =>
  inArray(searchProjectionRepairQueue.kind, [...SEARCH_PROJECTION_KINDS]);

const claimQueuedRepairs = async ({
  db,
  kind,
  sourceIds,
}: {
  db: SearchProjectionRepairDb;
  kind: SearchProjectionKind;
  sourceIds: readonly string[];
}): Promise<ClaimedRepair[]> =>
  (
    await db
      .select(claimedColumns)
      .from(searchProjectionRepairQueue)
      .where(
        and(
          repairDue(),
          eq(searchProjectionRepairQueue.kind, kind),
          inArray(searchProjectionRepairQueue.sourceId, [...sourceIds]),
        ),
      )
      .limit(sourceIds.length)
  ).map(claimedRepairFromRow);

/**
 * Due rows, one of each kind in turn and the oldest of a kind first, so a kind
 * with many due rows holds up no other, and what a kind leaves of its share
 * goes to the rest. A row the repair could not fix carries a retry time in the
 * future and is skipped until it arrives, so one unrepairable source cannot
 * hold the head of every batch.
 */
const claimDueRepairs = async ({
  db,
  limit,
}: {
  db: SearchProjectionRepairDb;
  limit: number;
}): Promise<ClaimedRepair[]> => {
  const due = db
    .select({
      ...claimedColumns,
      enqueuedAt: searchProjectionRepairQueue.enqueuedAt,
      turn: sql<number>`row_number() OVER (
        PARTITION BY ${searchProjectionRepairQueue.kind}
        ORDER BY ${searchProjectionRepairQueue.enqueuedAt},
          ${searchProjectionRepairQueue.sourceId}
      )`.as("turn"),
    })
    .from(searchProjectionRepairQueue)
    .where(and(repairDue(), repairKnown()))
    .as("due");
  const rows = await db
    .select({
      attempts: due.attempts,
      kind: due.kind,
      organizationId: due.organizationId,
      revision: due.revision,
      sourceId: due.sourceId,
    })
    .from(due)
    .orderBy(asc(due.turn), asc(due.enqueuedAt), asc(due.kind))
    .limit(limit);
  return rows.map(claimedRepairFromRow);
};

/**
 * Both settlements match on the revision that was claimed. A mutation that
 * lands while the repair is in flight has already rewritten that revision, so
 * neither the delete nor the backoff touches its row and the newer edit stays
 * queued instead of being cleared as handled.
 */
const claimedRow = (claim: ClaimedRepair) =>
  and(
    eq(searchProjectionRepairQueue.kind, claim.kind),
    eq(searchProjectionRepairQueue.sourceId, claim.sourceId),
    eq(searchProjectionRepairQueue.revision, claim.revision),
  );

const settleRepaired = async (
  db: SearchProjectionRepairDb,
  claim: ClaimedRepair,
): Promise<void> => {
  await db.delete(searchProjectionRepairQueue).where(claimedRow(claim));
};

const settleFailed = async (
  db: SearchProjectionRepairDb,
  claim: ClaimedRepair,
): Promise<void> => {
  const updated = await db
    .update(searchProjectionRepairQueue)
    .set({
      attempts: sql`${searchProjectionRepairQueue.attempts} + 1`,
      nextAttemptAt: sql`CASE
        WHEN ${searchProjectionRepairQueue.attempts} + 1 >= ${REPAIR_MAX_ATTEMPTS}
          THEN 'infinity'::timestamptz
        ELSE now() + make_interval(secs => LEAST(
          ${REPAIR_RETRY_BASE_SECONDS}::double precision
            * power(2, ${searchProjectionRepairQueue.attempts}),
          ${REPAIR_RETRY_MAX_SECONDS}::double precision
        ))
      END`,
    })
    // A flush and a drain can both claim the same retry. Only the first
    // failure advances its schedule. A concurrent success still clears it.
    .where(
      and(
        claimedRow(claim),
        eq(searchProjectionRepairQueue.attempts, claim.attempts),
      ),
    )
    .returning({ attempts: searchProjectionRepairQueue.attempts });
  const attempts = updated.at(0)?.attempts ?? 0;
  if (attempts >= REPAIR_MAX_ATTEMPTS) {
    logger.error("search.projection_repair_parked", {
      attempts,
      searchProjectionKind: claim.kind,
      searchProjectionSourceId: claim.sourceId,
    });
  }
};

type RepairRun = {
  deps: SearchProjectionRepairDeps;
  lookup: CitationLookup;
  outcome: SearchProjectionRepairOutcome;
  pending: ClaimedRepair[];
  signal: AbortSignal | undefined;
};

const repairClaim = async (
  claim: ClaimedRepair,
  { deps, lookup, outcome }: Pick<RepairRun, "deps" | "lookup" | "outcome">,
): Promise<void> => {
  const attempt = await Result.tryPromise({
    try: async () => {
      switch (claim.kind) {
        case SEARCH_PROJECTION_KIND["chat-thread"]:
          return await deps.repair["chat-thread"](claim, lookup);
        case SEARCH_PROJECTION_KIND.contact:
          return await deps.repair.contact(claim, lookup);
        case SEARCH_PROJECTION_KIND.entity:
          return await deps.repair.entity(claim, lookup);
        case SEARCH_PROJECTION_KIND.workspace:
          return await deps.repair.workspace(claim, lookup);
        default:
          claim satisfies never;
          return panic("Unknown search projection kind");
      }
    },
    catch: (cause) =>
      cause instanceof Error ? cause : new UnhandledException({ cause }),
  });

  if (Result.isError(attempt)) {
    outcome.failed += 1;
    captureError(
      attempt.error,
      handlerErrorContext("search.repairClaim.attempt_error", {
        searchProjectionKind: claim.kind,
        searchProjectionSourceId: claim.sourceId,
      }),
    );
    logger.error("search.projection_repair_failed", {
      "error.type": errorTag(attempt.error),
      searchProjectionKind: claim.kind,
      searchProjectionSourceId: claim.sourceId,
    });
    await settleFailed(deps.db, claim);
    return;
  }

  switch (attempt.value) {
    case "repaired":
      outcome.repaired += 1;
      await settleRepaired(deps.db, claim);
      return;
    case "unfinished":
      // The part that did not answer reported its own failure.
      outcome.failed += 1;
      await settleFailed(deps.db, claim);
      return;
    case "deferred":
      return;
    default:
      attempt.value satisfies never;
      panic("Unknown repair result");
  }
};

/**
 * One worker chain: takes the next claim and recurses. Recursion rather than a
 * loop keeps every repair's completion a real `await` without serialising the
 * whole batch — the chains run beside each other, each one sequential.
 */
const runRepairWorker = async (run: RepairRun): Promise<void> => {
  if (run.signal?.aborted === true) {
    return;
  }
  const claim = run.pending.shift();
  if (!claim) {
    return;
  }
  await repairClaim(claim, run);
  await runRepairWorker(run);
};

const repairClaimed = async ({
  claims,
  deps,
  lookup,
  signal,
}: {
  claims: ClaimedRepair[];
  deps: SearchProjectionRepairDeps;
  lookup: CitationLookup;
  signal: AbortSignal | undefined;
}): Promise<SearchProjectionRepairOutcome> => {
  const run: RepairRun = {
    deps,
    lookup,
    outcome: { failed: 0, repaired: 0 },
    pending: claims,
    signal,
  };
  const workerCount = Math.min(
    SEARCH_PROJECTION_REPAIR_CONCURRENCY,
    claims.length,
  );
  await Promise.all(
    Array.from({ length: workerCount }, async () => await runRepairWorker(run)),
  );
  return run.outcome;
};

/**
 * Repair the queued marks of exactly these sources, and no others. A
 * request's post-commit flush reaches this through
 * `projection-repair-flush.ts`, so it looks up no citations: a document that
 * needs that keeps its mark for the drain and counts as neither.
 */
export const flushSearchRepairs = async ({
  deps,
  kind,
  sourceIds,
}: {
  deps: SearchProjectionRepairDeps;
  kind: SearchProjectionKind;
  sourceIds: readonly string[];
}): Promise<SearchProjectionRepairOutcome> => {
  const ids = uniqueIds(sourceIds);
  if (ids.length === 0) {
    return { failed: 0, repaired: 0 };
  }
  const claims = await claimQueuedRepairs({
    db: deps.db,
    kind,
    sourceIds: ids,
  });
  return await repairClaimed({
    claims,
    deps,
    lookup: "later",
    signal: undefined,
  });
};

type DrainSearchProjectionRepairOptions = {
  deps: SearchProjectionRepairDeps;
  limit?: number;
  signal?: AbortSignal | undefined;
};

/**
 * Repairs one bounded batch of due rows. Whatever it leaves behind stays
 * queued for the next pass, so the run cost is fixed no matter how far the
 * projections have drifted.
 */
export const drainSearchProjectionRepairQueue = async ({
  deps,
  limit = SEARCH_PROJECTION_REPAIR_BATCH_SIZE,
  signal,
}: DrainSearchProjectionRepairOptions): Promise<SearchProjectionRepairOutcome> => {
  if (signal?.aborted === true) {
    return { failed: 0, repaired: 0 };
  }
  const claims = await claimDueRepairs({ db: deps.db, limit });
  return await repairClaimed({ claims, deps, lookup: "now", signal });
};
