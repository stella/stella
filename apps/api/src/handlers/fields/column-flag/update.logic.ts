import { REVIEW_FLAG } from "@stll/api-contract";
import type { ReviewFlag } from "@stll/api-contract";
import { compareCodeUnit } from "@stll/collation";

import type { CellMetadata } from "@/api/db/schema-validators";
import { arrayOrEmpty } from "@/api/lib/array";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { carriedCellMetadata } from "@/api/lib/fields/cell-override";

const CELL_METADATA_VERSION = 1;
const VERIFIED_FLAG_ID = REVIEW_FLAG.VERIFIED;

type CellMetadataInsert = {
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
  propertyId: SafeId<"property">;
  metadata: CellMetadata;
  createdBy: string;
  updatedBy: string;
};

export type ColumnFlagTarget = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
};

type ExistingCellMetadataRow = {
  entityVersionId: SafeId<"entityVersion">;
  metadata: CellMetadata;
};

type BuildColumnFlagMutationArgs = {
  workspaceId: SafeId<"workspace">;
  propertyId: SafeId<"property">;
  flag: ReviewFlag;
  set: boolean;
  // When removing (`set: false`), restrict removal to cells whose flag was added
  // by the operation stamped with this timestamp. Powers a precise undo that
  // can't strip flags (or auto-locks) a human set in an earlier operation.
  onlyAddedAt?: string;
  targets: readonly ColumnFlagTarget[];
  existingRows: readonly ExistingCellMetadataRow[];
  userId: string;
  addedAt: string;
};

type BuildColumnLockMutationArgs = Omit<BuildColumnFlagMutationArgs, "flag">;

type ColumnFlagMutation = {
  auditEvents: AuditEvent[];
  insertValues: CellMetadataInsert[];
  updatedCount: number;
};

const normalizeManualFlags = (flags: readonly ReviewFlag[]): ReviewFlag[] =>
  [...new Set(flags)].toSorted();

export const sortColumnFlagTargetsForLocking = (
  targets: readonly ColumnFlagTarget[],
) =>
  // entityVersionId order fixes a deterministic lock-acquisition order
  // (deadlock avoidance), not display text.
  targets.toSorted((a, b) =>
    compareCodeUnit(a.entityVersionId, b.entityVersionId),
  );

type BulkLockMatchOptions = {
  lock: CellMetadata["lockProvenance"];
  userId: string;
  onlyAddedAt: string;
};

// Bulk marks can share a millisecond with another reviewer or a manual edit.
const matchesBulkLock = ({ lock, userId, onlyAddedAt }: BulkLockMatchOptions) =>
  lock?.reason === "explicit" &&
  lock.lockedBy === userId &&
  lock.lockedAt === onlyAddedAt;

export const buildColumnFlagMutation = ({
  workspaceId,
  propertyId,
  flag,
  set,
  onlyAddedAt,
  targets,
  existingRows,
  userId,
  addedAt,
}: BuildColumnFlagMutationArgs): ColumnFlagMutation => {
  const existingByVersionId = new Map(
    existingRows.map((row) => [row.entityVersionId, row.metadata]),
  );
  const auditEvents: AuditEvent[] = [];
  const insertValues: CellMetadataInsert[] = [];

  for (const target of targets) {
    const existing = existingByVersionId.get(target.entityVersionId);
    const existingFlags = normalizeManualFlags(
      arrayOrEmpty(existing?.manualFlags),
    );
    const existingFlagSet = new Set(existingFlags);

    if (set) {
      if (existingFlagSet.has(flag)) {
        continue;
      }

      // No count guard: flags are a deduplicated set over a closed
      // vocabulary, so the cap is the number of flags that exist. A cell
      // already holding every one is caught by the identity test above, and
      // no other cell can cross the cap by gaining one.
      const manualFlags = normalizeManualFlags([...existingFlags, flag]);
      const existingProvenance = existing?.flagProvenance ?? {};
      const flagProvenance = Object.fromEntries(
        manualFlags.map((manualFlag) => [
          manualFlag,
          existingProvenance[manualFlag] ?? { addedBy: userId, addedAt },
        ]),
      );
      // Adding Verified locks the cell so a subsequent AI sweep can't
      // overwrite the human-confirmed answer. Matches the single-cell
      // behaviour in the frontend toggleFlag handler.
      const willAutoLock =
        flag === VERIFIED_FLAG_ID && existing?.locked !== true;
      const autoLockProvenance = willAutoLock
        ? {
            lockedBy: userId,
            lockedAt: addedAt,
            reason: "explicit" as const,
          }
        : undefined;
      const nextLockProvenance = existing?.lockProvenance ?? autoLockProvenance;
      const metadata: CellMetadata = {
        version: CELL_METADATA_VERSION,
        manualFlags,
        flagProvenance,
        ...((existing?.locked === true || willAutoLock) && { locked: true }),
        ...(nextLockProvenance && { lockProvenance: nextLockProvenance }),
        ...carriedCellMetadata(existing),
      };

      insertValues.push({
        workspaceId,
        entityVersionId: target.entityVersionId,
        propertyId,
        metadata,
        createdBy: userId,
        updatedBy: userId,
      });

      auditEvents.push({
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.FIELD,
        resourceId: `${target.entityVersionId}:${propertyId}`,
        changes: {
          manualFlags: { old: existingFlags, new: manualFlags },
        },
        metadata: {
          entityId: target.entityId,
          entityVersionId: target.entityVersionId,
          propertyId,
          bulk: true,
        },
      });
      continue;
    }

    if (!(existing && existingFlagSet.has(flag))) {
      continue;
    }

    const mark = existing.flagProvenance?.[flag];
    if (
      onlyAddedAt !== undefined &&
      (mark?.addedAt !== onlyAddedAt || mark.addedBy !== userId)
    ) {
      continue;
    }

    const manualFlags = normalizeManualFlags(
      existingFlags.filter((existingFlag) => existingFlag !== flag),
    );
    const existingProvenance = existing.flagProvenance ?? {};
    const flagProvenance = Object.fromEntries(
      manualFlags.map((manualFlag) => [
        manualFlag,
        existingProvenance[manualFlag] ?? { addedBy: userId, addedAt },
      ]),
    );
    const lockAddedByThisOp =
      flag === VERIFIED_FLAG_ID &&
      onlyAddedAt !== undefined &&
      matchesBulkLock({ lock: existing.lockProvenance, userId, onlyAddedAt });
    const keepLock = existing.locked === true && !lockAddedByThisOp;
    const metadata: CellMetadata = {
      version: CELL_METADATA_VERSION,
      manualFlags,
      flagProvenance,
      ...(keepLock && { locked: true }),
      ...(keepLock &&
        existing.lockProvenance && {
          lockProvenance: existing.lockProvenance,
        }),
      ...carriedCellMetadata(existing),
    };

    insertValues.push({
      workspaceId,
      entityVersionId: target.entityVersionId,
      propertyId,
      metadata,
      createdBy: userId,
      updatedBy: userId,
    });

    auditEvents.push({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.FIELD,
      resourceId: `${target.entityVersionId}:${propertyId}`,
      changes: {
        manualFlags: { old: existingFlags, new: manualFlags },
      },
      metadata: {
        entityId: target.entityId,
        entityVersionId: target.entityVersionId,
        propertyId,
        bulk: true,
      },
    });
  }

  return {
    auditEvents,
    insertValues,
    updatedCount: insertValues.length,
  };
};

export const buildColumnLockMutation = ({
  workspaceId,
  propertyId,
  set,
  onlyAddedAt,
  targets,
  existingRows,
  userId,
  addedAt,
}: BuildColumnLockMutationArgs): ColumnFlagMutation => {
  const existingByVersionId = new Map(
    existingRows.map((row) => [row.entityVersionId, row.metadata]),
  );
  const auditEvents: AuditEvent[] = [];
  const insertValues: CellMetadataInsert[] = [];

  for (const target of targets) {
    const existing = existingByVersionId.get(target.entityVersionId);
    const wasLocked = existing?.locked === true;
    if (set === wasLocked) {
      continue;
    }
    if (
      !set &&
      onlyAddedAt !== undefined &&
      !matchesBulkLock({ lock: existing?.lockProvenance, userId, onlyAddedAt })
    ) {
      continue;
    }

    const manualFlags = normalizeManualFlags(
      arrayOrEmpty(existing?.manualFlags),
    );
    const metadata: CellMetadata = {
      version: CELL_METADATA_VERSION,
      manualFlags,
      flagProvenance: existing?.flagProvenance ?? {},
      ...(set && { locked: true }),
      ...(set && {
        lockProvenance: {
          lockedBy: userId,
          lockedAt: addedAt,
          reason: "explicit" as const,
        },
      }),
      ...carriedCellMetadata(existing),
    };

    insertValues.push({
      workspaceId,
      entityVersionId: target.entityVersionId,
      propertyId,
      metadata,
      createdBy: userId,
      updatedBy: userId,
    });
    auditEvents.push({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.FIELD,
      resourceId: `${target.entityVersionId}:${propertyId}`,
      changes: {
        locked: { old: wasLocked, new: set },
      },
      metadata: {
        entityId: target.entityId,
        entityVersionId: target.entityVersionId,
        propertyId,
        bulk: true,
      },
    });
  }

  return {
    auditEvents,
    insertValues,
    updatedCount: insertValues.length,
  };
};
