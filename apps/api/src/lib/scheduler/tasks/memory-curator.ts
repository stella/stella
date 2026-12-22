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
// This window measures elapsed time, not calendar boundaries, so a
// fixed 24-hour duration is intentional and must not drift across DST.
const MEMORY_LIFECYCLE_DAY_MS = HOURS_PER_DAY * MS_PER_HOUR;
// Unreviewed suggestions past their window are deleted rather than archived so
// unapproved extractions never leave the creator-only RLS boundary; one a legal
// hold retains stays until its release.
const SUGGESTION_EXPIRE_AFTER_DAYS = 30;
const CURATION_BATCH_SIZE = 500;
// Ceiling on batches per phase per run (500k rows). A backlog larger than
// this drains across successive runs rather than holding the scheduler slot
// for an unbounded stretch.
const MAX_CURATION_BATCHES_PER_RUN = 1000;
const MEMORY_CURATOR_AUDIT_ACTOR = TENANT_SYSTEM_ACTOR.memoryCurator;

/**
 * Nightly sweep for AI memories. A memory a person wrote or approved never
 * ages: only they archive or delete it. The sweep expires suggestions nobody
 * reviewed, and returns `stale` rows, which an earlier release aged by disuse,
 * to `active`. Runs on the root connection (RLS-bypassing), so it operates
 * across every tenant; scoping is by status only, which is correct for a global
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
  const suggestionCutoff = new Date(
    now - SUGGESTION_EXPIRE_AFTER_DAYS * MEMORY_LIFECYCLE_DAY_MS,
  );

  const restored = await restoreStaleMemories({ db, signal });

  const expiredSuggestions = await expireUnreviewedSuggestions({
    db,
    signal,
    cutoffColumn: aiMemories.createdAt,
    cutoff: suggestionCutoff,
  });

  logger.info("scheduler.memory_curator", {
    "memory.restored": restored,
    "memory.suggestions_expired": expiredSuggestions,
  });
};

type RestoreStaleMemoriesOptions = {
  db: SchedulerDb;
  signal: AbortSignal;
};

/**
 * Return every `stale` memory to `active`, one bounded batch per transaction.
 * Nothing writes `stale` any more, so this drains once and then finds nothing;
 * remove it together with the `stale` status and `last_used_at`, once no
 * running release can write either.
 */
const restoreStaleMemories = async ({
  db,
  signal,
}: RestoreStaleMemoriesOptions): Promise<number> =>
  await drainMemoryLifecyclePhase({
    batchSize: CURATION_BATCH_SIZE,
    maxBatches: MAX_CURATION_BATCHES_PER_RUN,
    signal,
    selectBatch: async () => {
      const page = await readCursorPage(
        db
          .select({ id: aiMemories.id })
          .from(aiMemories)
          .where(eq(aiMemories.status, "stale"))
          .orderBy(asc(aiMemories.id)),
        { limit: CURATION_BATCH_SIZE, cursorForItem: (row) => row.id },
      );
      return page.items;
    },
    transitionBatch: async (batch) =>
      await withAggregateTransaction(db, async (tx) => {
        const rows = await tx
          .update(aiMemories)
          .set({ status: "active" })
          .where(
            and(
              eq(aiMemories.status, "stale"),
              inArray(
                aiMemories.id,
                batch.map(({ id }) => id),
              ),
            ),
          )
          .returning(memoryLifecycleReturning);
        await recordRestoredMemoryAuditEvents(tx, rows);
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

const recordRestoredMemoryAuditEvents = async (
  tx: Transaction,
  rows: readonly MemoryLifecycleRow[],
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
            status: { old: "stale", new: "active" },
          },
          metadata: { source: MEMORY_CURATOR_TASK },
        })),
      }),
    ),
  });
};
