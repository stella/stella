import { and, asc, eq, lte, min, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";

import type { rootDb } from "@/api/db/root";
import { extractionRuns, waitingExtractionStarts } from "@/api/db/schema";
import type { UsageServiceTier } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withSkipLockedBatch } from "@/api/lib/db/aggregate-lock";
import { listOrNull } from "@/api/lib/extraction-runs/scope";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";

/** Starts one matter keeps; the next one is refused. */
export const MAX_WAITING_STARTS_PER_MATTER = 20;

/** Tries a start gets before it is recorded as a failed run. */
export const MAX_WAITING_START_ATTEMPTS = 5;

/** `extraction_runs.error_code` of a start whose tries are used up. */
export const WAITING_START_ABANDONED_ERROR_CODE = "WaitingStartAbandoned";

/** What a waiting start's own bookkeeping writes; its run is the record of the work. */
type WaitingStartChange = {
  attempts?: SQL;
  id?: SafeId<"extractionRun">;
  nextAttemptAt: SQL;
};

/** Longer than planning a run takes: a start taken by a process that died is due again after it. */
const LEASE = sql`interval '10 minutes'`;
const RETRY_DELAY = sql`interval '1 minute'`;

type WaitingStartRequest = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  serviceTier: UsageServiceTier;
  entityIds: readonly SafeId<"entity">[] | null | undefined;
  propertyIds: readonly SafeId<"property">[] | null | undefined;
};

export type WaitingStart = {
  id: SafeId<"extractionRun">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  serviceTier: UsageServiceTier;
  entityIds: SafeId<"entity">[] | null;
  propertyIds: SafeId<"property">[] | null;
};

type TakenStart =
  | { type: "none" }
  /** A run had already taken it over before the process that took it died. */
  | { type: "accepted" }
  /** Its tries are used up. */
  | { type: "abandoned"; start: WaitingStart }
  | { type: "taken"; start: WaitingStart };

const sortedIds = <T extends string>(
  ids: readonly T[] | null | undefined,
): T[] | null => {
  const listed = listOrNull(ids);
  return listed === null ? null : [...new Set(listed)].toSorted();
};

const changeStart = async (
  db: Pick<typeof rootDb, "update">,
  id: SafeId<"extractionRun">,
  change: WaitingStartChange,
) => {
  // audit: skip - bookkeeping of a start that its run will record.
  await db
    .update(waitingExtractionStarts)
    .set(change)
    .where(eq(waitingExtractionStarts.id, id));
};

const deleteStart = async (
  db: Pick<typeof rootDb, "delete">,
  id: SafeId<"extractionRun">,
) => {
  // audit: skip - bookkeeping of a start that its run records.
  await db
    .delete(waitingExtractionStarts)
    .where(eq(waitingExtractionStarts.id, id));
};

export type WaitingStartStore = ReturnType<typeof createWaitingStartStore>;

/**
 * Extractions asked for while another run held the matter, kept as they were
 * asked until a run takes them over.
 *
 * A start keeps one id for all its tries. That id is the run's id and its
 * charge's identity, so a process that dies between starting the run and
 * forgetting the start neither runs nor charges it twice.
 */
export const createWaitingStartStore = (db: typeof rootDb) => ({
  /**
   * Keep a start. The same person asking for the same documents and columns
   * again changes nothing. `full` when the matter keeps no more; the count is
   * read without a lock, so requests at the same moment may pass it by a few.
   */
  keep: async ({
    entityIds,
    organizationId,
    propertyIds,
    serviceTier,
    userId,
    workspaceId,
  }: WaitingStartRequest): Promise<"kept" | "full"> => {
    const entities = sortedIds(entityIds);
    const properties = sortedIds(propertyIds);
    const scopeHash = sha256Hex(JSON.stringify([entities, properties]));
    const waiting = await db.$count(
      waitingExtractionStarts,
      and(
        eq(waitingExtractionStarts.workspaceId, workspaceId),
        eq(waitingExtractionStarts.requestedBy, userId),
        eq(waitingExtractionStarts.serviceTier, serviceTier),
        eq(waitingExtractionStarts.scopeHash, scopeHash),
      ),
    );
    if (waiting > 0) {
      return "kept";
    }
    const waitingInMatter = await db.$count(
      waitingExtractionStarts,
      eq(waitingExtractionStarts.workspaceId, workspaceId),
    );
    if (waitingInMatter >= MAX_WAITING_STARTS_PER_MATTER) {
      return "full";
    }
    // audit: skip - bookkeeping of a start that its run will record.
    await db
      .insert(waitingExtractionStarts)
      .values({
        organizationId,
        workspaceId,
        requestedBy: userId,
        serviceTier,
        entityIds: entities,
        propertyIds: properties,
        scopeHash,
      })
      .onConflictDoNothing();
    return "kept";
  },

  /**
   * Take the matter's oldest due start for one try; no other process gets it
   * until the lease ends.
   */
  take: async (workspaceId: SafeId<"workspace">): Promise<TakenStart> => {
    const row = await withSkipLockedBatch({
      database: db,
      limit: 1,
      order: asc(waitingExtractionStarts.createdAt),
      select: (tx) =>
        tx
          .select()
          .from(waitingExtractionStarts)
          .where(
            and(
              eq(waitingExtractionStarts.workspaceId, workspaceId),
              lte(waitingExtractionStarts.nextAttemptAt, sql`now()`),
            ),
          )
          .$dynamic(),
      run: async (tx, rows) => {
        const due = rows.at(0);
        if (due !== undefined) {
          await changeStart(tx, due.id, {
            attempts: sql`${waitingExtractionStarts.attempts} + 1`,
            nextAttemptAt: sql`now() + ${LEASE}`,
          });
        }
        return due;
      },
    });
    if (row === undefined) {
      return { type: "none" };
    }
    const start = {
      id: row.id,
      organizationId: brandPersistedOrganizationId(row.organizationId),
      workspaceId,
      userId: brandPersistedUserId(row.requestedBy),
      serviceTier: row.serviceTier,
      entityIds: row.entityIds,
      propertyIds: row.propertyIds,
    };
    const run = (
      await db
        .select({
          startedAt: extractionRuns.startedAt,
          status: extractionRuns.status,
        })
        .from(extractionRuns)
        .where(eq(extractionRuns.id, row.id))
        .limit(1)
    ).at(0);
    if (
      run !== undefined &&
      (run.startedAt !== null || run.status === "skipped")
    ) {
      await deleteStart(db, row.id);
      return { type: "accepted" };
    }
    return row.attempts >= MAX_WAITING_START_ATTEMPTS
      ? { type: "abandoned", start }
      : { type: "taken", start };
  },

  /** A run took the start over, or nobody may start it any more. */
  forget: async (id: SafeId<"extractionRun">): Promise<void> => {
    await deleteStart(db, id);
  },

  /** Another run holds the matter: due again at once, and no try is used up. */
  postpone: async (id: SafeId<"extractionRun">): Promise<void> => {
    await changeStart(db, id, {
      attempts: sql`GREATEST(${waitingExtractionStarts.attempts} - 1, 0)`,
      nextAttemptAt: sql`now()`,
    });
  },

  /**
   * The try failed. A run that had begun stays in the history as failed, so
   * the next try is a new run; one that never began keeps its id.
   */
  retryLater: async (id: SafeId<"extractionRun">): Promise<void> => {
    const run = (
      await db
        .select({ startedAt: extractionRuns.startedAt })
        .from(extractionRuns)
        .where(eq(extractionRuns.id, id))
        .limit(1)
    ).at(0);
    const begun = run !== undefined && run.startedAt !== null;
    await changeStart(db, id, {
      nextAttemptAt: sql`now() + ${RETRY_DELAY}`,
      ...(begun && { id: createSafeId<"extractionRun">() }),
    });
  },

  /** Matters with a due start, the longest due first. */
  listDueWorkspaceIds: async (
    limit: number,
  ): Promise<SafeId<"workspace">[]> => {
    const rows = await db
      .select({ workspaceId: waitingExtractionStarts.workspaceId })
      .from(waitingExtractionStarts)
      .where(lte(waitingExtractionStarts.nextAttemptAt, sql`now()`))
      .groupBy(waitingExtractionStarts.workspaceId)
      .orderBy(asc(min(waitingExtractionStarts.nextAttemptAt)))
      .limit(limit);
    return rows.map((row) => brandPersistedWorkspaceId(row.workspaceId));
  },
});
