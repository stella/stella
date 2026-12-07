import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import type { WorkspaceStatus } from "@stll/api-contract/workspace-status";

import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockMatterAccessWorkspaceRows } from "@/api/lib/db/aggregate-lock";
import { defineTransitions, transitionBatch } from "@/api/lib/db/transitions";

// Every matter status change goes through this module. A move out of `active`
// takes the matter rows FOR UPDATE before it writes: a writer holds its matter
// row FOR KEY SHARE (a status read under lock, or the foreign-key check of a
// row it inserts), which the UPDATE alone does not wait for, so without the
// lock a writer that saw the matter active could still write after the move.
// `workspace-status-owner.test.ts` refuses this spec anywhere else.
export const WORKSPACE_TRANSITIONS = defineTransitions(
  workspaces,
  {
    active: [WORKSPACE_STATUS.archived, WORKSPACE_STATUS.deleting],
    archived: [WORKSPACE_STATUS.active, WORKSPACE_STATUS.deleting],
    deleting: [],
  },
  { terminal: [WORKSPACE_STATUS.deleting] },
);

type MovedMatter = {
  id: SafeId<"workspace">;
  status: WorkspaceStatus;
};
type RecordMatterTransition = (
  tx: Transaction,
  rows: readonly MovedMatter[],
) => void | Promise<void>;

type LockMattersOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceIds: readonly SafeId<"workspace">[];
};

// Re-entrant: a caller that already holds the rows loses nothing.
const lockMattersForClosing = async ({
  tx,
  organizationId,
  workspaceIds,
}: LockMattersOptions) =>
  await lockMatterAccessWorkspaceRows({
    tx,
    organizationId,
    workspaceIds,
    mode: "update",
  });

type ArchiveMatterOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  recordTransitionAuditEvent: RecordMatterTransition;
};

/** Move an active matter to `archived`; empty when it was not active. */
export const archiveMatter = async ({
  tx,
  organizationId,
  workspaceId,
  recordTransitionAuditEvent,
}: ArchiveMatterOptions) => {
  await lockMattersForClosing({
    tx,
    organizationId,
    workspaceIds: [workspaceId],
  });
  return await transitionBatch({
    tx,
    spec: WORKSPACE_TRANSITIONS,
    ids: [workspaceId],
    options: {
      from: [WORKSPACE_STATUS.active],
      to: WORKSPACE_STATUS.archived,
      guard: eq(workspaces.organizationId, organizationId),
    },
    recordTransitionAuditEvent,
  });
};

type SealMattersOptions = LockMattersOptions & {
  /** `active` for one matter's deletion; every status for the organization's. */
  from: readonly [WorkspaceStatus, ...WorkspaceStatus[]];
  /** Write-time conditions a matter must still meet to be sealed. */
  guard?: SQL | undefined;
};

/**
 * Move matters to `deleting`, the write fence of a deletion. The deletion
 * that seals them answers for it in its own audit event.
 */
export const sealMattersForDeletion = async ({
  tx,
  organizationId,
  workspaceIds,
  from,
  guard,
}: SealMattersOptions) => {
  if (workspaceIds.length === 0) {
    return [];
  }
  await lockMattersForClosing({ tx, organizationId, workspaceIds });
  return await transitionBatch({
    tx,
    spec: WORKSPACE_TRANSITIONS,
    ids: workspaceIds,
    options: {
      from,
      to: WORKSPACE_STATUS.deleting,
      guard:
        guard === undefined
          ? eq(workspaces.organizationId, organizationId)
          : sql`${eq(workspaces.organizationId, organizationId)} AND (${guard})`,
    },
    // The deletion records the matter's DELETE event in its place.
    recordTransitionAuditEvent: () => undefined,
  });
};

type ReopenMatterOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  recordTransitionAuditEvent: RecordMatterTransition;
};

/**
 * Move an archived matter back to `active`. It takes no row lock: reopening
 * admits writers rather than excluding them, so there is no writer to wait out.
 */
export const reopenArchivedMatter = async ({
  tx,
  workspaceId,
  recordTransitionAuditEvent,
}: ReopenMatterOptions) =>
  await transitionBatch({
    tx,
    spec: WORKSPACE_TRANSITIONS,
    ids: [workspaceId],
    options: {
      from: [WORKSPACE_STATUS.archived],
      to: WORKSPACE_STATUS.active,
    },
    recordTransitionAuditEvent,
  });
