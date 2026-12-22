import { UPLOAD_DOCUMENT_MAX_BYTES } from "@stll/api-contract/limits";

import type { DroppedFileTree } from "@/hooks/external-file-drop.logic";

/** Official names, the same in every language. */
export const COURT_PORTAL_NAME = "Portal Informacyjny Sądów";
export const E_DELIVERY_NAME = "e-Doręczenia";
export const E_DELIVERY_ARCHIVE_LABEL = `${E_DELIVERY_NAME} · ZIP`;

const MB = 1024 * 1024;
export const DELIVERY_ARCHIVE_MAX_BYTES = Math.min(
  64 * MB,
  UPLOAD_DOCUMENT_MAX_BYTES,
);
export const DELIVERY_ARCHIVE_LIMITS = {
  size: DELIVERY_ARCHIVE_MAX_BYTES / MB,
  entries: 128,
} as const;

export const buildDeliveryTree = (
  folder: string,
  files: readonly File[],
): DroppedFileTree => ({
  directoryPaths: [[folder]],
  files: files.map((file) => ({
    file,
    pathSegments: [folder, file.name],
  })),
});
