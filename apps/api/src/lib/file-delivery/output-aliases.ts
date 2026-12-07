import * as v from "valibot";

import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";
import type { FileDelivery } from "@/api/lib/file-delivery/delivery";
import { projectionPayload } from "@/api/lib/projection-totality";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";

const fileName = v.pick(fileDeliverySchema, ["fileName"]);
const downloadUrl = v.pick(fileDeliverySchema, ["downloadUrl"]);
const flatDownload = v.pick(fileDeliverySchema, [
  "fileName",
  "downloadUrl",
  "expiresAt",
]);
const presignedUrl = v.strictObject({
  presignedUrl: fileDeliverySchema.entries.downloadUrl,
});
const nullableDownloadUrl = v.strictObject({
  downloadUrl: v.nullable(fileDeliverySchema.entries.downloadUrl),
});
const filledDocx = v.strictObject({
  ...fileName.entries,
  text: v.string(),
  truncated: v.boolean(),
  docxBase64: v.string(),
});
/** compare_documents' saved version states its download as a status. */
const availableDownload = v.strictObject({
  status: v.literal("available"),
  ...fileDeliverySchema.entries,
});

/**
 * Old response paths kept through the first stable release with FileDelivery.
 * Deleting them also lowers TOTAL_CONNECT_CHAR_BUDGET in
 * `mcp/connect-tool-budget.test.ts` by their measured share.
 */
export const fileDeliveryOutputAliases = {
  legacyPaths: {
    compareMode: {
      tool: "compare_documents",
      input: "output_mode",
      removeAfter: "next stable release",
      replacement: "compare_documents_download",
    },
    reformat: {
      tool: "reformat_into_template",
      replacement: "reformat_into_template_download",
      removeAfter: "next stable release",
    },
    saveFilledTemplate: {
      tool: "save_filled_template",
      replacement: "save_document",
      removeAfter: "next stable release",
    },
  },
  removeAfter: "next stable release",
  fileName: {
    entries: fileName.entries,
    project: (file: FileDelivery) =>
      projectionPayload(fileName, {
        fileName: sanitizeFilenamePreservingExtension(file.fileName),
      }),
  },
  downloadUrl: {
    project: (file: FileDelivery) =>
      projectionPayload(downloadUrl, { downloadUrl: file.downloadUrl }),
  },
  flatDownload: {
    project: (file: FileDelivery) =>
      projectionPayload(flatDownload, {
        downloadUrl: file.downloadUrl,
        expiresAt: file.expiresAt,
        fileName: sanitizeFilenamePreservingExtension(file.fileName),
      }),
  },
  presignedUrl: {
    project: (file: FileDelivery) =>
      projectionPayload(presignedUrl, { presignedUrl: file.downloadUrl }),
  },
  nullableDownloadUrl: {
    project: (file: FileDelivery | null) =>
      projectionPayload(nullableDownloadUrl, {
        downloadUrl: file?.downloadUrl ?? null,
      }),
  },
  availableDownload: { schema: availableDownload },
  filledDocx: {
    entries: filledDocx.entries,
    project: ({
      file,
      bytes,
      text,
      maxChars,
    }: {
      file: FileDelivery;
      bytes: ArrayBuffer;
      text: string;
      maxChars: number;
    }) =>
      projectionPayload(filledDocx, {
        fileName: sanitizeFilenamePreservingExtension(file.fileName),
        text: text.slice(0, maxChars),
        truncated: text.length > maxChars,
        docxBase64: Buffer.from(bytes).toBase64(),
      }),
  },
} as const;

export const FILE_DELIVERY_LEGACY_PATHS = fileDeliveryOutputAliases.legacyPaths;

/**
 * What the paths above describe a file with outside FileDelivery, as the
 * census in `mcp/surface-consistency.test.ts` reads it: a schema, or an entry
 * spread into a tool's own object. Each goes with its path.
 */
export const FILE_DELIVERY_LEGACY_SHAPES: ReadonlySet<unknown> = new Set([
  availableDownload,
  filledDocx.entries.docxBase64,
]);
