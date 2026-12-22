import { and, asc, eq, inArray, lt, not } from "drizzle-orm";

import { Temporal } from "@stll/time";

import { aiMemories } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { isFeatureDeployed } from "@/api/lib/feature-access/deployment";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { drainMemoryLifecyclePhase } from "@/api/lib/memory/drain-lifecycle-phase";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import {
  aiMemoryHeld,
  shareLegalHoldFences,
} from "@/api/lib/workspaces/legal-holds/holds";

export const MEMORY_CURATOR_TASK = "memory.curator" as const;

const HOURS_PER_DAY = 24;
const MS_PER_HOUR = 60 * 60 * 1000;
// These windows measure elapsed inactivity, not calendar boundaries, so a
// fixed 24-hour duration is intentional and must not drift across DST.
const MEMORY_LIFECYCLE_DAY_MS = HOURS_PER_DAY * MS_PER_HOUR;
// Unpinned active memories nobody has used in this window go stale; stale
// ones untouched for the longer window are archived. Unreviewed suggestions
// past their window are deleted rather than archived so unapproved extractions
// never leave the creator-only RLS boundary; one a legal hold retains stays
// until its release.
const STALE_AFTER_DAYS = 30;
const ARCHIVE_AFTER_DAYS = 90;
const SUGGESTION_EXPIRE_AFTER_DAYS = 30;
const CURATION_BATCH_SIZE = 500;
// Ceiling on batches per phase per run (500k rows). A backlog larger than
// this drains across successive runs rather than holding the scheduler slot
// for an unbounded stretch.
const MAX_CURATION_BATCHES_PER_RUN = 1000;
const MEMORY_CURATOR_AUDIT_ACTOR = TENANT_SYSTEM_ACTOR.memoryCurator;

/**
 * Lifecycle sweep for AI memories: active -> stale -> archived, driven by
 * `lastUsedAt`. Pinned memories are exempt at every step. Runs on the root
 * connection (RLS-bypassing), so it operates across every tenant; scoping
 * is by status/pinned/lastUsedAt only, which is correct for a global
 * maintenance pass that never reads tenant content.
 */
export const curateAiMemories: SchedulerTask = async ({
  db,
  logger,
  signal,
}) => {
  if (!isFeatureDeployed(FEATURE_REGISTRY, AI_MEMORY_FEATURE_ID)) {
    return;
  }

  const now = Temporal.Now.instant().epochMilliseconds;
  const staleCutoff = new Date(
    now - STALE_AFTER_DAYS * MEMORY_LIFECYCLE_DAY_MS,
  );
  const archiveCutoff = new Date(
    now - ARCHIVE_AFTER_DAYS * MEMORY_LIFECYCLE_DAY_MS,
  );
  const suggestionCutoff = new Date(
    now - SUGGESTION_EXPIRE_AFTER_DAYS * MEMORY_LIFECYCLE_DAY_MS,
  );

  const staled = await sweepLifecyclePhase({
    db,
    signal,
    fromStatus: "active",
    newStatus: "stale",
    cutoffColumn: aiMemories.lastUsedAt,
    cutoff: staleCutoff,
  });

  const archived = await sweepLifecyclePhase({
    db,
    signal,
    fromStatus: "stale",
    newStatus: "archived",
    cutoffColumn: aiMemories.lastUsedAt,
    cutoff: archiveCutoff,
    archivedAt: new Date(now),
  });

  const expiredSuggestions = await expireUnreviewedSuggestions({
    db,
    signal,
    cutoffColumn: aiMemories.createdAt,
    cutoff: suggestionCutoff,
  });

  logger.info("scheduler.memory_curator", {
    "memory.staled": staled,
    "memory.archived": archived,
    "memory.suggestions_expired": expiredSuggestions,
  });
};

type SweepLifecyclePhaseOptions = {
  db: SchedulerDb;
  signal: AbortSignal;
  fromStatus: "active" | "stale";
  newStatus: "stale" | "archived";
  cutoffColumn: typeof aiMemories.lastUsedAt;
  cutoff: Date;
  archivedAt?: Date;
};

/**
 * Drain every memory past the cutoff, one bounded batch per transaction,
 * until the phase is empty. A single capped batch per nightly run would
 * strand any backlog beyond the cap for weeks.
 *
 * The batch-to-batch control flow (abort checks, the no-progress guard, and
 * the per-run ceiling) lives in `drainMemoryLifecyclePhase` so those
 * termination properties can be tested without the scheduler or a database.
 */
const sweepLifecyclePhase = async ({
  db,
  signal,
  fromStatus,
  newStatus,
  cutoffColumn,
  cutoff,
  archivedAt,
}: SweepLifecyclePhaseOptions): Promise<number> =>
  await drainMemoryLifecyclePhase({
    batchSize: CURATION_BATCH_SIZE,
    maxBatches: MAX_CURATION_BATCHES_PER_RUN,
    signal,
    selectBatch: async () => {
      const page = await readCursorPage(
        db
          .select({ id: aiMemories.id })
          .from(aiMemories)
          .where(
            and(
              eq(aiMemories.status, fromStatus),
              eq(aiMemories.pinned, false),
              lt(cutoffColumn, cutoff),
            ),
          )
          .orderBy(asc(cutoffColumn)),
        { limit: CURATION_BATCH_SIZE, cursorForItem: (row) => row.id },
      );
      return page.items;
    },
    transitionBatch: async (batch) =>
      await withAggregateTransaction(db, async (tx) => {
        const rows = await tx
          .update(aiMemories)
          .set({ status: newStatus, ...(archivedAt && { archivedAt }) })
          .where(
            and(
              eq(aiMemories.status, fromStatus),
              eq(aiMemories.pinned, false),
              lt(cutoffColumn, cutoff),
              inArray(
                aiMemories.id,
                batch.map(({ id }) => id),
              ),
            ),
          )
          .returning(memoryLifecycleReturning);
        await recordMemoryLifecycleAuditEvents(tx, rows, {
          type: "transition",
          oldStatus: fromStatus,
          newStatus,
        });
        return rows;
      }),
  });

type ExpireUnreviewedSuggestionsOptions = {
  db: SchedulerDb;
  signal: AbortSignal;
  cutoffColumn: typeof aiMemories.createdAt;
  cutoff: Date;
};

const expireUnreviewedSuggestions = async ({
  db,
  signal,
  cutoffColumn,
  cutoff,
}: ExpireUnreviewedSuggestionsOptions): Promise<number> =>
  await drainMemoryLifecyclePhase({
    batchSize: CURATION_BATCH_SIZE,
    maxBatches: MAX_CURATION_BATCHES_PER_RUN,
    signal,
    selectBatch: async () => {
      const page = await readCursorPage(
        db
          .select({
            id: aiMemories.id,
            organizationId: aiMemories.organizationId,
          })
          .from(aiMemories)
          .where(
            and(
              eq(aiMemories.status, "suggested"),
              eq(aiMemories.pinned, false),
              lt(cutoffColumn, cutoff),
              not(aiMemoryHeld),
            ),
          )
          .orderBy(asc(cutoffColumn)),
        { limit: CURATION_BATCH_SIZE, cursorForItem: (row) => row.id },
      );
      return page.items;
    },
    transitionBatch: async (batch) =>
      await withAggregateTransaction(db, async (tx) => {
        await shareLegalHoldFences({
          tx,
          organizationIds: batch.map((row) => row.organizationId),
        });
        const rows = await tx
          .delete(aiMemories)
          .where(
            and(
              eq(aiMemories.status, "suggested"),
              eq(aiMemories.pinned, false),
              lt(cutoffColumn, cutoff),
              not(aiMemoryHeld),
              inArray(
                aiMemories.id,
                batch.map(({ id }) => id),
              ),
            ),
          )
          .returning(memoryLifecycleReturning);
        if (rows.length > 0) {
          await recordAuditGroups({
            tx,
            groups: [...groupRowsByOrganization(rows)].map(
              ([organizationId, organizationRows]) => ({
                bindings: {
                  execution: MEMORY_CURATOR_AUDIT_EXECUTION,
                  organizationId,
                  workspaceId: null,
                  userId: MEMORY_CURATOR_AUDIT_ACTOR,
                },
                events: organizationRows.map((row) => ({
                  action: AUDIT_ACTION.DELETE,
                  resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
                  resourceId: row.id,
                  workspaceId: row.workspaceId,
                  changes: { status: { old: "suggested", new: null } },
                  metadata: {
                    source: MEMORY_CURATOR_TASK,
                    reason: "suggestion_expired",
                  },
                })),
              }),
            ),
          });
        }
        return rows;
      }),
  });

const MEMORY_CURATOR_AUDIT_EXECUTION = {
  performer: {
    id: "memory-curator",
    name: "Memory curator",
    type: "service" as const,
  },
  trigger: { source: MEMORY_CURATOR_TASK, type: "system" as const },
};

const memoryLifecycleReturning = {
  id: aiMemories.id,
  organizationId: aiMemories.organizationId,
  workspaceId: aiMemories.workspaceId,
};

type MemoryLifecycleRow = {
  id: SafeId<"aiMemory">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace"> | null;
};

const groupRowsByOrganization = (
  rows: readonly MemoryLifecycleRow[],
): Map<SafeId<"organization">, MemoryLifecycleRow[]> => {
  const rowsByOrganization = new Map<
    SafeId<"organization">,
    MemoryLifecycleRow[]
  >();
  for (const row of rows) {
    const organizationRows = rowsByOrganization.get(row.organizationId);
    if (organizationRows) {
      organizationRows.push(row);
    } else {
      rowsByOrganization.set(row.organizationId, [row]);
    }
  }
  return rowsByOrganization;
};

type MemoryLifecycleAuditKind = {
  type: "transition";
  oldStatus: "active" | "stale";
  newStatus: "stale" | "archived";
};

const recordMemoryLifecycleAuditEvents = async (
  tx: Transaction,
  rows: readonly MemoryLifecycleRow[],
  auditKind: MemoryLifecycleAuditKind,
): Promise<void> => {
  if (rows.length === 0) {
    return;
  }
  await recordAuditGroups({
    tx,
    groups: [...groupRowsByOrganization(rows)].map(
      ([organizationId, organizationRows]) => ({
        bindings: {
          execution: MEMORY_CURATOR_AUDIT_EXECUTION,
          organizationId,
          workspaceId: null,
          userId: MEMORY_CURATOR_AUDIT_ACTOR,
        },
        events: organizationRows.map((row) => ({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
          resourceId: row.id,
          workspaceId: row.workspaceId,
          changes: {
            status: { old: auditKind.oldStatus, new: auditKind.newStatus },
          },
          metadata: { source: MEMORY_CURATOR_TASK },
        })),
      }),
    ),
  });
};
