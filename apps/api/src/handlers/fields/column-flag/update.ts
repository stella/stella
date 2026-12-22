import { Result } from "better-result";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  notInArray,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { REVIEW_FLAG } from "@stll/api-contract";
import type { ConditionNode } from "@stll/conditions";
import { Temporal } from "@stll/time";

import { allOf } from "@/api/db/predicates";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { cellMetadata, entities, properties } from "@/api/db/schema";
import type { EntityKind } from "@/api/db/schema-validators";
import { fieldRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { acquireCellLock } from "@/api/lib/cell-lock";
import { tConditionNode } from "@/api/lib/conditions/contract";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateEntityBatch } from "@/api/lib/db/aggregate-lock";
import {
  buildKanbanGroupCondition,
  tGroupByPropertyId,
} from "@/api/lib/entities/kanban-group-condition";
import { buildFilterConditions } from "@/api/lib/entity-filters";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

import {
  buildColumnFlagMutation,
  buildColumnLockMutation,
  sortColumnFlagTargetsForLocking,
} from "./update.logic";

const TABLE_COLUMN_FLAG_EXCLUDED_ENTITY_KINDS = [
  "folder",
  "task",
] satisfies EntityKind[];
const COLUMN_FLAG_TARGET_BATCH_SIZE = 500;
// `verified` is one of the shared reviewer flags; `locked` is the cell's own
// state, which this endpoint sets through the same gesture.
const COLUMN_METADATA_FLAG = {
  locked: "locked",
  verified: REVIEW_FLAG.VERIFIED,
} as const;

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Set or clear the verified or locked flag on one column's cells across " +
    "every editable document a filter selects in a matter, in batches until " +
    "the whole selection is covered. Folders and tasks are never touched. " +
    "Returns how many cells changed plus an addedAt stamp: pass that stamp " +
    "back as onlyAddedAt with set false to undo exactly this mark and leave " +
    "flags from other marks alone. Pass groupByPropertyId and groupValue to " +
    "restrict the batch to one group of a grouped view.",
  permissions: {
    entity: ["update"],
  },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: fieldRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: v.object({
    propertyId: resourceIdSchema("property"),
    flag: v.picklist([
      COLUMN_METADATA_FLAG.verified,
      COLUMN_METADATA_FLAG.locked,
    ]),
    filters: v.pipe(
      v.array(tConditionNode),
      v.maxLength(LIMITS.viewFiltersCount),
    ),
    set: v.optional(v.boolean()),
    onlyAddedAt: v.optional(v.pipe(v.string(), v.maxLength(64))),
    groupByPropertyId: v.optional(tGroupByPropertyId),
    groupValue: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(1000)))),
    optionValues: v.optional(
      v.pipe(v.array(v.pipe(v.string(), v.maxLength(1000))), v.maxLength(500)),
    ),
  }),
} satisfies WorkspaceHandlerConfig;

type MarkColumnFlagBatchResult =
  | {
      status: "ok";
      updatedCount: number;
      hasMore: boolean;
      nextCursor: SafeId<"entity"> | null;
    }
  | {
      status: "property-not-found";
    };

type ProcessColumnFlagBatchArgs = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  propertyId: SafeId<"property">;
  flag: (typeof COLUMN_METADATA_FLAG)[keyof typeof COLUMN_METADATA_FLAG];
  set: boolean;
  onlyAddedAt: string | undefined;
  filters: ConditionNode[];
  groupCondition: SQL | null;
  userId: SafeId<"user">;
  cursor: SafeId<"entity"> | null;
  addedAt: string;
  recordAuditEvent: AuditRecorder;
};

const processColumnFlagBatch = async ({
  safeDb,
  workspaceId,
  propertyId,
  flag,
  set,
  onlyAddedAt,
  filters,
  groupCondition,
  userId,
  cursor,
  addedAt,
  recordAuditEvent,
}: ProcessColumnFlagBatchArgs): Promise<
  Result<MarkColumnFlagBatchResult, SafeDbError>
> =>
  await safeDb(async (tx): Promise<MarkColumnFlagBatchResult> => {
    const propertyRows = await tx
      .select({ id: properties.id })
      .from(properties)
      .where(
        and(
          eq(properties.id, propertyId),
          eq(properties.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    const property = propertyRows.at(0);

    if (!property) {
      return { status: "property-not-found" };
    }

    const cursorCondition = cursor ? gt(entities.id, cursor) : undefined;
    const eligibility = allOf([
      eq(entities.workspaceId, workspaceId),
      eq(entities.readOnly, false),
      isNotNull(entities.currentVersionId),
      notInArray(entities.kind, TABLE_COLUMN_FLAG_EXCLUDED_ENTITY_KINDS),
      ...buildFilterConditions(filters),
      groupCondition ?? undefined,
    ]);
    const candidates = await tx
      .select({ id: entities.id })
      .from(entities)
      .where(and(eligibility, cursorCondition))
      .orderBy(asc(entities.id))
      .limit(COLUMN_FLAG_TARGET_BATCH_SIZE);
    // Advance by candidates even when they become ineligible before locking.
    const nextCursor = candidates.at(-1)?.id ?? null;
    const hasMore = candidates.length === COLUMN_FLAG_TARGET_BATCH_SIZE;
    const locked = await withAggregateEntityBatch({
      tx,
      ids: candidates.map(({ id }) => ({ id, workspaceId })),
      eligibility,
      mode: "update",
      limit: COLUMN_FLAG_TARGET_BATCH_SIZE,
    });
    const targets = sortColumnFlagTargetsForLocking(
      locked.flatMap(({ id, currentVersionId }) =>
        currentVersionId
          ? [{ entityId: id, entityVersionId: currentVersionId }]
          : [],
      ),
    );

    if (targets.length === 0) {
      return {
        status: "ok",
        updatedCount: 0,
        hasMore,
        nextCursor,
      };
    }

    for (const target of targets) {
      // db-await-in-loop: ordered advisory-lock acquisition; a single statement guarantees no evaluation order
      await acquireCellLock({
        tx,
        entityVersionId: target.entityVersionId,
        propertyId: property.id,
      });
    }

    const existingRows = await tx
      .select({
        entityVersionId: cellMetadata.entityVersionId,
        metadata: cellMetadata.metadata,
      })
      .from(cellMetadata)
      .where(
        and(
          eq(cellMetadata.workspaceId, workspaceId),
          eq(cellMetadata.propertyId, property.id),
          inArray(
            cellMetadata.entityVersionId,
            targets.map((target) => target.entityVersionId),
          ),
        ),
      )
      .for("update");

    const mutationArgs = {
      workspaceId,
      propertyId: property.id,
      set,
      ...(onlyAddedAt !== undefined && { onlyAddedAt }),
      targets,
      existingRows,
      userId,
      addedAt,
    };
    const mutation =
      flag === COLUMN_METADATA_FLAG.locked
        ? buildColumnLockMutation(mutationArgs)
        : buildColumnFlagMutation({
            ...mutationArgs,
            flag,
          });

    if (mutation.insertValues.length > 0) {
      await tx
        .insert(cellMetadata)
        .values(mutation.insertValues)
        .onConflictDoUpdate({
          target: [cellMetadata.entityVersionId, cellMetadata.propertyId],
          set: {
            metadata: sql`excluded.metadata`,
            updatedBy: userId,
            updatedAt: new Date(),
          },
        });
    }

    if (mutation.auditEvents.length > 0) {
      await recordAuditEvent(tx, mutation.auditEvents);
    }

    return {
      status: "ok",
      updatedCount: mutation.updatedCount,
      hasMore,
      nextCursor,
    };
  });

const markColumnFlag = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, body, user, recordAuditEvent }) {
    let groupCondition: SQL | null = null;
    if (body.groupByPropertyId !== undefined) {
      const conditionResult = buildKanbanGroupCondition({
        groupByPropertyId: body.groupByPropertyId,
        groupValue: body.groupValue ?? null,
        optionValues: body.optionValues,
      });
      if (Result.isError(conditionResult)) {
        return Result.err(conditionResult.error);
      }
      groupCondition = conditionResult.value;
    }

    let updatedCount = 0;
    let cursor: SafeId<"entity"> | null = null;
    const addedAt = Temporal.Now.instant().toString({
      fractionalSecondDigits: 3,
    });

    while (true) {
      // db-await-in-loop: cursor page loop: each batch's nextCursor is the next iteration's input
      const txResult: MarkColumnFlagBatchResult = yield* Result.await<
        MarkColumnFlagBatchResult,
        SafeDbError
      >(
        processColumnFlagBatch({
          safeDb,
          workspaceId,
          propertyId: body.propertyId,
          flag: body.flag,
          set: body.set ?? true,
          onlyAddedAt: body.onlyAddedAt,
          filters: body.filters,
          groupCondition,
          userId: user.id,
          cursor,
          addedAt,
          recordAuditEvent,
        }),
      );

      if (txResult.status === "property-not-found") {
        return Result.err(
          new HandlerError({
            status: 404,
            message: "Property not found in workspace",
          }),
        );
      }

      updatedCount += txResult.updatedCount;

      if (!txResult.hasMore || !txResult.nextCursor) {
        break;
      }

      cursor = txResult.nextCursor;
    }

    // `addedAt` stamps every flag this mark added; the client passes it back as
    // `onlyAddedAt` to undo precisely.
    return Result.ok({ success: true, updatedCount, addedAt });
  },
);

export default markColumnFlag;
