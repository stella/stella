import { UNSAVED_COPY_MIME_TYPES } from "@/api/db/schema";
import type { UnsavedCopyFormat } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";

type UnsavedCopyObjectKeyOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  fileId: SafeId<"userFile">;
  format: UnsavedCopyFormat;
};

/** Where one kept state of an unsaved copy is stored. */
export const unsavedCopyObjectKey = ({
  organizationId,
  workspaceId,
  fileId,
  format,
}: UnsavedCopyObjectKeyOptions) =>
  createFileKey({
    organizationId,
    workspaceId,
    fileId,
    mimeType: UNSAVED_COPY_MIME_TYPES[format],
  });
