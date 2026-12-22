import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import type { WorkspaceStatus } from "@stll/api-contract/workspace-status";

import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockMatterAccessWorkspaceRows,
  withAggregateRowQuery,
} from "@/api/lib/db/aggregate-lock";
import { defineTransitions, transitionBatch } from "@/api/lib/db/transitions";

// Every matter status change goes through this module. A move out of `active`
// needs the matter rows held FOR UPDATE: a writer holds its matter row FOR KEY
// SHARE (a status read under lock, or the foreign-key check of a row it
// inserts), which the UPDATE alone does not wait for, so without the lock a
// writer that saw the matter active could still write after the move.
// `workspace-status-owner.test.ts` refuses this spec anywhere else.
export const WORKSPACE_TRANSITIONS = defineTransitions(
  workspaces,
  {
    active: [WORKSPACE_STATUS.archived, WORKSPACE_STATUS.deleting],
    archived: [WORKSPACE_STATUS.active, WORKSPACE_STATUS.deleting],
    deleting: [],
  },
  {
    terminal: [WORKSPACE_STATUS.deleting],
    stateIndependentColumns: [
      "externalSource",
      "externalId",
      "externalChangeKey",
      "importedAt",
      "clientId",
      "leadUserId",
      "billingNarrativeLanguage",
      "billingReference",
      "color",
      "visibility",
    ],
  },
);

/**
 * Proof that a transaction holds matter rows FOR UPDATE. Only this module
 * takes one, and every move that closes a matter to writers requires it, so
 * the caller takes the lock once, where its lock order puts it.
 */
class MatterClosingLock {
  readonly #tx: Transaction;
  readonly #organizationId: SafeId<"organization">;
  readonly #workspaceIds: readonly SafeId<"workspace">[];

  constructor(
    tx: Transaction,
    organizationId: SafeId<"organization">,
    workspaceIds: readonly SafeId<"workspace">[],
  ) {
    this.#tx = tx;
    this.#organizationId = organizationId;
    this.#workspaceIds = workspaceIds;
  }

  get tx(): Transaction {
    return this.#tx;
  }

  get organizationId() {
    return this.#organizationId;
  }

  /** The matters the lock found; a missing or foreign one is not among them. */
  get workspaceIds() {
    return this.#workspaceIds;
  }
}

type LockMattersOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceIds: readonly SafeId<"workspace">[];
};

/** Lock the organization's matters for sealing, in matter order. */
export const lockMattersForSealing = async ({
  tx,
  organizationId,
  workspaceIds,
}: LockMattersOptions) => {
  const rows = await lockMatterAccessWorkspaceRows({
    tx,
    organizationId,
    workspaceIds,
    mode: "update",
  });
  return new MatterClosingLock(
    tx,
    organizationId,
    rows.map(({ id }) => id),
  );
};

type LockMatterForArchiveOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/**
 * Lock one matter as the aggregate `workspace` and read its status under the
 * lock. OCR takes the same lock before it claims a run, so an archive that
 * found no running work cannot race a provider dispatch.
 */
export const lockMatterForArchive = async ({
  tx,
  organizationId,
  workspaceId,
}: LockMatterForArchiveOptions) => {
  const acquisition = await withAggregateRowQuery({
    tx,
    aggregate: "workspace",
    id: { id: workspaceId, organizationId },
    mode: "update",
    // The aggregate lock requires its physical and tenant columns projected.
    select: (lockTx) =>
      lockTx
        .select({
          id: workspaces.id,
          organizationId: workspaces.organizationId,
          status: workspaces.status,
        })
        .from(workspaces),
  });
  const matter = acquisition.rows.at(0);
  return {
    lock: new MatterClosingLock(
      tx,
      organizationId,
      matter === undefined ? [] : [matter.id],
    ),
    matter,
  };
};

type MovedMatter = {
  id: SafeId<"workspace">;
  status: WorkspaceStatus;
};
type RecordMatterTransition = (
  tx: Transaction,
  rows: readonly MovedMatter[],
) => void | Promise<void>;

type ArchiveMatterOptions = {
  lock: MatterClosingLock;
  recordTransitionAuditEvent: RecordMatterTransition;
};

/** Move the locked matter to `archived`; empty when it was not active. */
export const archiveMatter = async ({
  lock,
  recordTransitionAuditEvent,
}: ArchiveMatterOptions) => {
  if (lock.workspaceIds.length === 0) {
    return [];
  }
  return await transitionBatch({
    tx: lock.tx,
    spec: WORKSPACE_TRANSITIONS,
    ids: lock.workspaceIds,
    options: {
      from: [WORKSPACE_STATUS.active],
      to: WORKSPACE_STATUS.archived,
      guard: eq(workspaces.organizationId, lock.organizationId),
    },
    recordTransitionAuditEvent,
  });
};

type SealMattersOptions = {
  lock: MatterClosingLock;
  /** `active` for one matter's deletion; every status for the organization's. */
  from: readonly [WorkspaceStatus, ...WorkspaceStatus[]];
  /** Write-time conditions a matter must still meet to be sealed. */
  guard?: SQL | undefined;
};

/**
 * Move the locked matters to `deleting`, the write fence of a deletion. The
 * deletion that seals them answers for it in its own audit event.
 */
export const sealMattersForDeletion = async ({
  lock,
  from,
  guard,
}: SealMattersOptions) => {
  if (lock.workspaceIds.length === 0) {
    return [];
  }
  const inOrganization = eq(workspaces.organizationId, lock.organizationId);
  return await transitionBatch({
    tx: lock.tx,
    spec: WORKSPACE_TRANSITIONS,
    ids: lock.workspaceIds,
    options: {
      from,
      to: WORKSPACE_STATUS.deleting,
      guard:
        guard === undefined
          ? inOrganization
          : sql`${inOrganization} AND (${guard})`,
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
