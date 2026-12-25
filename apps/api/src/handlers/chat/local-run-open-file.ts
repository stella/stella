import { Result } from "better-result";

import { desktopRunnerAttachmentPath } from "@stll/api-contract/desktop-runner";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { IncomingActiveFile } from "@/api/handlers/chat/chat-schema";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { CONTENT_DELIVERY_AUDIT_ACTION } from "@/api/lib/audited-download";
import type { SafeId } from "@/api/lib/branded-types";
import type { LocalRunAttachment } from "@/api/lib/desktop-runner/control";
import { lockLiveVersionField } from "@/api/lib/files/live-version-field";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

/** The file version open beside the chat, as a run on the computer gets it. */
export type LocalRunOpenFile = {
  version: "current" | "historical";
  copy:
    | { type: "in_folder"; attachment: LocalRunAttachment }
    /** Over what a file attached to a chat may be, so it is not copied. */
    | { type: "too_large" };
};

type OpenFileForLocalRunOptions = {
  activeFile: Pick<IncomingActiveFile, "entityId" | "fileFieldId">;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
};

/**
 * Hands the run the version the member has open, as a file attached to the
 * chat is handed over: read with the member's own access, within the same size
 * limit, and recorded as delivered. Its path holds the stored file's id, so a
 * version lands in the chat's folder once and another version lands beside it.
 * Null when the member can open no such version.
 */
export const openFileForLocalRun = async ({
  activeFile: { entityId, fileFieldId },
  organizationId,
  recordAuditEvent,
  safeDb,
  workspaceId,
}: OpenFileForLocalRunOptions): Promise<
  Result<LocalRunOpenFile | null, SafeDbError>
> => {
  if (fileFieldId === undefined) {
    return Result.ok(null);
  }
  return await safeDb(async (tx): Promise<LocalRunOpenFile | null> => {
    // The lock keeps the version from being withdrawn under its delivery.
    const live = await lockLiveVersionField(tx, fileFieldId, workspaceId);
    if (
      live?.content.type !== "file" ||
      live.entityId !== entityId ||
      live.content.encrypted
    ) {
      return null;
    }
    const { content } = live;
    const version =
      live.currentVersionId === live.versionId ? "current" : "historical";
    if (content.sizeBytes > FILE_SIZE_LIMIT_BYTES.chatContextFile) {
      return { version, copy: { type: "too_large" } };
    }
    const fileName = sanitizeFilename(content.fileName);
    await recordAuditEvent(tx, {
      action: CONTENT_DELIVERY_AUDIT_ACTION.attachment,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: live.entityId,
      workspaceId,
      metadata: { fieldId: fileFieldId, fileName, destination: "local_run" },
    });
    return {
      version,
      copy: {
        type: "in_folder",
        attachment: {
          path: desktopRunnerAttachmentPath(content.id, fileName),
          fileId: content.id,
          fileName,
          s3Key: createFileKey({
            organizationId,
            workspaceId,
            fileId: content.id,
            mimeType: content.mimeType,
          }),
        },
      },
    };
  });
};
