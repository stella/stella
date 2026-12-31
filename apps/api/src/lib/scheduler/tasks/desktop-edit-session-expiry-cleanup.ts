import { KEPT_DRAFT_DAYS } from "@stll/api-contract/desktop-edit-file-types";
import { DAY_IN_MS } from "@stll/time";

import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { insertInChunks } from "@/api/lib/db/bulk-write";
import {
  type DesktopEditFileType,
  desktopEditMimeTypeForFileType,
} from "@/api/lib/desktop-edit-file-types";
import { createFileKey } from "@/api/lib/file-key";

/** How long a checkpoint that became no version outlives its session. */
export const UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS =
  KEPT_DRAFT_DAYS * DAY_IN_MS;

type UnlandedDesktopEditCheckpoint = {
  checkpointFileId: SafeId<"userFile">;
  checkpointSizeBytes: number | null;
  fileType: DesktopEditFileType;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

type BuildDesktopEditCheckpointCleanupIntentsOptions = {
  now: Date;
  sessions: readonly UnlandedDesktopEditCheckpoint[];
};

export const buildDesktopEditCheckpointCleanupIntents = ({
  now,
  sessions,
}: BuildDesktopEditCheckpointCleanupIntentsOptions) => {
  const nextAttemptAt = new Date(
    now.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
  );
  return sessions
    .filter(({ checkpointSizeBytes }) => checkpointSizeBytes !== null)
    .map((session) => ({
      id: createSafeId<"pendingUpload">(),
      nextAttemptAt,
      objectKey: createFileKey({
        fileId: session.checkpointFileId,
        mimeType: desktopEditMimeTypeForFileType(session.fileType),
        organizationId: session.organizationId,
        workspaceId: session.workspaceId,
      }),
      organizationId: session.organizationId,
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
      workspaceId: session.workspaceId,
    }));
};

/** Records the cleanup of the checkpoints; answers the ids of its records. */
export const scheduleDesktopEditCheckpointCleanup = async (
  tx: Transaction,
  options: BuildDesktopEditCheckpointCleanupIntentsOptions,
): Promise<SafeId<"pendingUpload">[]> => {
  const intents = buildDesktopEditCheckpointCleanupIntents(options);
  await insertInChunks(intents, (batch) =>
    // audit: skip - the audited expiry or revocation owns this exact-key cleanup in the same transaction.
    tx.insert(bufferObjectCleanupIntents).values(batch),
  );
  return intents.map(({ id }) => id);
};
