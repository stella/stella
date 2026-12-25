import { and, asc, eq, lte, min, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";

import { extractionRuns, waitingExtractionStarts } from "@/api/db/schema";
import type { UsageServiceTier } from "@/api/db/schema";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateTransaction,
  withSkipLockedBatch,
} from "@/api/lib/db/aggregate-lock";
import { readExtractionRunPhase } from "@/api/lib/extraction-runs/phase";
import {
  extractionRunScope,
  listOrNull,
} from "@/api/lib/extraction-runs/scope";
import type {
  ExtractionRunDb,
  FailExtractionRunOptions,
} from "@/api/lib/extraction-runs/store";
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

/** What a lease writes on the start it holds. */
type LeaseChange = {
  attempts?: SQL;
  id?: SafeId<"extractionRun">;
  leaseId: string | null;
  nextAttemptAt: SQL;
};

/** Longer than planning a run takes: a start taken by a process that died is due again after it. */
const LEASE = sql`interval '10 minutes'`;
const RETRY_DELAY = sql`interval '1 minute'`;

type Matter = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

type WaitingStartRequest = Matter & {
  userId: SafeId<"user">;
  serviceTier: UsageServiceTier;
  /** In the order to work on them. */
  entityIds: readonly SafeId<"entity">[] | null | undefined;
  propertyIds: readonly SafeId<"property">[] | null | undefined;
  recordAuditEvent: AuditRecorder;
};

export type WaitingStart = Matter & {
  id: SafeId<"extractionRun">;
  /** The lease it was taken with: without it nothing about the start changes. */
  leaseId: string;
  userId: SafeId<"user">;
  serviceTier: UsageServiceTier;
  entityIds: SafeId<"entity">[] | null;
  propertyIds: SafeId<"property">[] | null;
};

type TakenStart =
  | { type: "none" }
  /** `last-try-used`: it had all its tries, and none of them began a run. */
  | { type: "last-try-used" | "taken"; start: WaitingStart };

export type ReleaseMatter = (
  run: Matter & Pick<WaitingStart, "id">,
) => Promise<void>;

/** How a start leaves: its run holds the work, there is none, or it will not run. */
type WaitingStartEnd =
  | { type: "started" | "nothing-to-do" }
  | {
      type: "failed";
      errorCode: string;
      /** Frees the matter where the run of this start still holds it. */
      releaseMatter: ReleaseMatter;
    };

/** What came of it; `lost`: the lease had passed to another process. */
type WaitingStartSettlement = "started" | "nothing-to-do" | "failed" | "lost";

const distinct = <T extends string>(
  ids: readonly T[] | null | undefined,
): T[] | null => {
  const listed = listOrNull(ids);
  return listed === null ? null : [...new Set(listed)];
};

const inMatter = ({ organizationId, workspaceId }: Matter) =>
  and(
    eq(waitingExtractionStarts.organizationId, organizationId),
    eq(waitingExtractionStarts.workspaceId, workspaceId),
  );

const heldBy = (start: WaitingStart) =>
  and(
    inMatter(start),
    eq(waitingExtractionStarts.id, start.id),
    eq(waitingExtractionStarts.leaseId, start.leaseId),
  );

const changeLease = async (
  db: Pick<ExtractionRunDb, "update">,
  where: SQL | undefined,
  change: LeaseChange,
) => {
  // audit: skip - a lease only says which process tries the start next.
  await db.update(waitingExtractionStarts).set(change).where(where);
};

/**
 * Keep a start. The same person asking for the same documents and columns
 * again changes nothing. `full` when the matter keeps no more; the count is
 * read without a lock, so requests at the same moment may pass it by a few.
 */
const keepStart = async (
  db: ExtractionRunDb,
  {
    entityIds,
    organizationId,
    propertyIds,
    recordAuditEvent,
    serviceTier,
    userId,
    workspaceId,
  }: WaitingStartRequest,
): Promise<"kept" | "full"> => {
  const matter = { organizationId, workspaceId };
  const entities = distinct(entityIds);
  const properties = distinct(propertyIds)?.toSorted() ?? null;
  const scopeHash = sha256Hex(
    JSON.stringify([entities?.toSorted() ?? null, properties]),
  );
  return await withAggregateTransaction(db, async (tx) => {
    const waiting = await tx.$count(
      waitingExtractionStarts,
      and(
        inMatter(matter),
        eq(waitingExtractionStarts.requestedBy, userId),
        eq(waitingExtractionStarts.serviceTier, serviceTier),
        eq(waitingExtractionStarts.scopeHash, scopeHash),
      ),
    );
    if (waiting > 0) {
      return "kept";
    }
    const waitingInMatter = await tx.$count(
      waitingExtractionStarts,
      inMatter(matter),
    );
    if (waitingInMatter >= MAX_WAITING_STARTS_PER_MATTER) {
      return "full";
    }
    const [kept] = await tx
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
      .onConflictDoNothing()
      .returning({ id: waitingExtractionStarts.id });
    if (kept !== undefined) {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
        resourceId: kept.id,
        workspaceId,
        changes: {
          waitingStart: {
            old: null,
            new: {
              scope: extractionRunScope({ entityIds, propertyIds }),
              serviceTier,
              documentCount: entities?.length ?? null,
              columnCount: properties?.length ?? null,
            },
          },
        },
      });
    }
    return "kept";
  });
};

type SettleDeps = {
  db: ExtractionRunDb;
  /** The run store's own move to failed. */
  failRun: (options: FailExtractionRunOptions) => Promise<void>;
};

/**
 * The start leaves, recorded with what came of it. One that will not run
 * leaves a failed run behind, where the person finds it; unless its run began
 * in an earlier try, which is then what came of it.
 */
const settleStart = async (
  { db, failRun }: SettleDeps,
  start: WaitingStart,
  end: WaitingStartEnd,
): Promise<WaitingStartSettlement> => {
  const { id, organizationId, userId, workspaceId } = start;
  const recordAuditEvent = createBackgroundAuditRecorder({
    organizationId,
    workspaceId,
    userId,
    execution: {
      performer: {
        id: "waiting-extraction-starts",
        name: "Waiting extraction starts",
        type: "service",
      },
      trigger: { type: "user_dispatch", source: "action", userId },
    },
  });
  return await withAggregateTransaction(db, async (tx) => {
    const [left] = await tx
      .delete(waitingExtractionStarts)
      .where(heldBy(start))
      .returning({ askedAt: waitingExtractionStarts.createdAt });
    if (left === undefined) {
      return "lost";
    }
    const phase = await readExtractionRunPhase(tx, {
      id,
      organizationId,
      workspaceId,
    });
    const settlement =
      end.type === "failed" && phase === "begun" ? "started" : end.type;
    if (end.type === "failed" && settlement === "failed") {
      // Before the start is gone: where this fails, the start is still there
      // and the next try gives up again.
      await end.releaseMatter({ id, organizationId, workspaceId });
      if (phase === undefined) {
        await tx.insert(extractionRuns).values({
          id,
          organizationId,
          workspaceId,
          requestedBy: userId,
          scope: extractionRunScope(start),
          errorCode: end.errorCode,
          finishedAt: new Date(),
          status: "failed",
        });
      } else {
        await failRun({
          tx,
          errorCode: end.errorCode,
          id,
          organizationId,
          workspaceId,
        });
      }
    }
    await recordAuditEvent(tx, {
      action:
        settlement === "failed" ? AUDIT_ACTION.CANCEL : AUDIT_ACTION.EXECUTE,
      resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
      resourceId: id,
      metadata: {
        waitingStart: settlement,
        askedAt: left.askedAt.toISOString(),
        ...(end.type === "failed" &&
          settlement === "failed" && { errorCode: end.errorCode }),
      },
    });
    return settlement;
  });
};

export type WaitingStartStore = ReturnType<typeof createWaitingStartStore>;

/**
 * Extractions asked for while another run held the matter, kept as they were
 * asked until a run takes them over.
 *
 * A start's id is the id of the run it becomes and the identity of its charge,
 * so a process that dies between starting the run and settling the start
 * neither runs nor charges it twice. Only a failed run is followed by a new id.
 */
export const createWaitingStartStore = (
  db: ExtractionRunDb,
  { failRun }: Pick<SettleDeps, "failRun">,
) => ({
  keep: async (request: WaitingStartRequest) => await keepStart(db, request),

  /**
   * Take the matter's oldest due start for one try; no other process gets it
   * until the lease ends.
   */
  take: async (matter: Matter): Promise<TakenStart> => {
    const leaseId = Bun.randomUUIDv7();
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
              inMatter(matter),
              lte(waitingExtractionStarts.nextAttemptAt, sql`now()`),
            ),
          )
          .$dynamic(),
      run: async (tx, rows) => {
        const due = rows.at(0);
        if (due !== undefined) {
          await changeLease(
            tx,
            and(inMatter(matter), eq(waitingExtractionStarts.id, due.id)),
            {
              attempts: sql`${waitingExtractionStarts.attempts} + 1`,
              leaseId,
              nextAttemptAt: sql`now() + ${LEASE}`,
            },
          );
        }
        return due;
      },
    });
    if (row === undefined) {
      return { type: "none" };
    }
    return {
      type:
        row.attempts >= MAX_WAITING_START_ATTEMPTS ? "last-try-used" : "taken",
      start: {
        organizationId: matter.organizationId,
        workspaceId: matter.workspaceId,
        id: row.id,
        leaseId,
        userId: brandPersistedUserId(row.requestedBy),
        serviceTier: row.serviceTier,
        entityIds: row.entityIds,
        propertyIds: row.propertyIds,
      },
    };
  },

  settle: async (start: WaitingStart, end: WaitingStartEnd) =>
    await settleStart({ db, failRun }, start, end),

  /** Another run holds the matter: due again at once, and no try is used up. */
  postpone: async (start: WaitingStart): Promise<void> => {
    await changeLease(db, heldBy(start), {
      attempts: sql`GREATEST(${waitingExtractionStarts.attempts} - 1, 0)`,
      leaseId: null,
      nextAttemptAt: sql`now()`,
    });
  },

  /**
   * The try failed. When its run failed with it, the next try is a new run;
   * one that goes on is continued under its own id.
   */
  retryLater: async (start: WaitingStart): Promise<void> => {
    const phase = await readExtractionRunPhase(db, start);
    await changeLease(db, heldBy(start), {
      ...(phase === "not-begun" && { id: createSafeId<"extractionRun">() }),
      leaseId: null,
      nextAttemptAt: sql`now() + ${RETRY_DELAY}`,
    });
  },

  /** Matters with a due start, the longest due first. */
  listDueMatters: async (limit: number): Promise<Matter[]> => {
    const rows = await db
      .select({
        organizationId: waitingExtractionStarts.organizationId,
        workspaceId: waitingExtractionStarts.workspaceId,
      })
      .from(waitingExtractionStarts)
      .where(lte(waitingExtractionStarts.nextAttemptAt, sql`now()`))
      .groupBy(
        waitingExtractionStarts.organizationId,
        waitingExtractionStarts.workspaceId,
      )
      .orderBy(asc(min(waitingExtractionStarts.nextAttemptAt)))
      .limit(limit);
    return rows.map((row) => ({
      organizationId: brandPersistedOrganizationId(row.organizationId),
      workspaceId: brandPersistedWorkspaceId(row.workspaceId),
    }));
  },
});
