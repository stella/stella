import { and, isNotNull, isNull, sql } from "drizzle-orm";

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

export const recoveryDraftExpiresAt = (closedAt: Date) =>
  new Date(closedAt.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS);
