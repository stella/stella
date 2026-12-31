import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { lifecycleIs } from "@/api/db/literal-comparison";
import { desktopEditSessions as drafts } from "@/api/db/schema";
import { UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";

/** Drafts kept for recovery after their author lost access to the matter. */
export const retainedRecoveryDraft = () =>
  and(
    lifecycleIs(drafts.status, "revoked"),
    isNull(drafts.finalizedVersionId),
    isNotNull(drafts.checkpointUpdatedAt),
    isNotNull(drafts.checkpointSha256Hex),
    isNotNull(drafts.checkpointSizeBytes),
    sql`${drafts.closedAt} > statement_timestamp() - (${UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS} * interval '1 millisecond')`,
  );

type StoredObject = {
  objectKey: SQLWrapper;
  workspaceId: SQLWrapper;
};

/**
 * Whether an edit still needs the object: it is open and saved its text there,
 * or it ended and its draft is kept. An ended edit goes on naming its file, so
 * the name alone keeps nothing.
 */
export const objectNeededByEdit = ({ objectKey, workspaceId }: StoredObject) =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${drafts} WHERE ${and(
    eq(drafts.workspaceId, workspaceId),
    sql`${drafts.checkpointFileId}::text = split_part(split_part(${objectKey}, '/', 3), '.', 1)`,
    or(
      and(
        lifecycleIs(drafts.status, "open"),
        isNotNull(drafts.checkpointSizeBytes),
      ),
      retainedRecoveryDraft(),
    ),
  )})`;

export const recoveryDraftExpiresAt = (closedAt: Date) =>
  new Date(closedAt.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS);
