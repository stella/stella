import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockOrganizationObjectIntentFence } from "@/api/lib/db/aggregate-lock";

// Production CopyObject calls abort after 30 seconds. Renewal before and after
// every bounded storage batch keeps the live-writer lease far beyond that
// request bound while recovery retries retain the exact key for late delivery.
export const PREPUBLICATION_COPY_INTENT_LEASE_MS = 10 * 60_000;

type WritingObjectCleanupIntent = {
  chatThreadId: SafeId<"chatThread"> | null;
  id: SafeId<"pendingUpload">;
  nextAttemptAt: Date;
  objectKey: string;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace"> | null;
  writerUserId?: SafeId<"user"> | null | undefined;
};

const insertObjectCleanupIntents = async (
  tx: Transaction,
  intents: (typeof bufferObjectCleanupIntents.$inferInsert)[],
  known: "refuse" | "keep" = "refuse",
): Promise<void> => {
  if (intents.length === 0) {
    return;
  }
  // audit: skip - recovery ownership of an exact key; no domain record changes.
  const insert = tx.insert(bufferObjectCleanupIntents).values(intents);
  if (known === "keep") {
    await insert.onConflictDoNothing();
    return;
  }
  await insert;
};

/** Persist crash-recovery ownership before an object writer starts. */
export const insertWritingObjectCleanupIntents = async (
  tx: Transaction,
  intents: readonly WritingObjectCleanupIntent[],
): Promise<void> => {
  await insertObjectCleanupIntents(
    tx,
    intents.map((intent) => ({
      ...intent,
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
    })),
  );
};

type OwedObjectDeletion = {
  /** Given where the write may be repeated: the same deletion is owed once. */
  id?: SafeId<"pendingUpload">;
  objectKey: string;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/** Leave the deletion of an object nobody writes any more to the cleanup. */
export const insertOwedObjectDeletion = async (
  tx: Transaction,
  { id, ...owed }: OwedObjectDeletion,
): Promise<void> => {
  await insertObjectCleanupIntents(
    tx,
    [
      {
        ...owed,
        id: id ?? createSafeId<"pendingUpload">(),
        status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
      },
    ],
    id === undefined ? "refuse" : "keep",
  );
};

type ReplacedDraftRemoval = Required<OwedObjectDeletion> & {
  /** Not before then; at the next cleanup without it. */
  nextAttemptAt: Date | undefined;
};

/**
 * Leave the removal of an open edit's older automatic save to the cleanup, in
 * the transaction in which the edit names the newer one. A legal hold does not
 * keep such a file, so no other object may be recorded here.
 */
export const insertReplacedDraftRemoval = async (
  tx: Transaction,
  removal: ReplacedDraftRemoval,
): Promise<void> => {
  await insertObjectCleanupIntents(tx, [
    { ...removal, status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.REPLACED_DRAFT },
  ]);
};

/** Serialize an exact-key writer with organization lifecycle teardown. */
export const lockOrganizationObjectIntentsForWriter = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<void> => {
  await lockOrganizationObjectIntentFence(tx, organizationId, "shared");
};
