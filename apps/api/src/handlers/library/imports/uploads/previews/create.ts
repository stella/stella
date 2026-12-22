import { Result } from "better-result";
import * as v from "valibot";

import { LIBRARY_IMPORT_MAX_FILES } from "@stll/api-contract/library-markdown";

import {
  executeInspectLibraryImport,
  libraryImportTargetSchema,
  type ScannedLibraryImportInput,
} from "@/api/handlers/library/imports/previews/create";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import {
  LIBRARY_SOURCE_UPLOAD_MIME_TYPES,
  librarySourceFormatForMimeType,
  readAndScanLibraryImportUpload,
} from "@/api/lib/library/source-upload";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";

export const libraryImportUploadRefSchema = v.strictObject({
  uploadId: resourceIdSchema("libraryImportUpload"),
  fileName: displayNameSchema({ maxLength: 255 }),
  mimeType: v.picklist(LIBRARY_SOURCE_UPLOAD_MIME_TYPES),
});

const bodySchema = v.strictObject({
  uploads: v.pipe(
    v.array(libraryImportUploadRefSchema),
    v.minLength(1),
    v.maxLength(LIBRARY_IMPORT_MAX_FILES),
  ),
  target: v.optional(libraryImportTargetSchema),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Inspect 1 to 100 presigned library import uploads to derive bibliographic metadata, check the links to the law a Markdown book states, detect duplicates, group multi-file parts, and suggest existing works or editions.",
  // Reads, scans and checks up to 100 files in one request.
  requestTimeoutMs: 120_000,
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "file_transport",
    consumesServices: false,
  },
  contentDelivery: {
    type: "none",
    reason:
      "Reads caller-uploaded temporary objects to derive import metadata; returns no file bytes.",
  },
  realtime: noResourceSetUpdates(
    "Read-only inspection of presigned library uploads performs no durable state mutation.",
  ),
  body: bodySchema,
  aggregateMutation: {
    type: "independent",
    reason: "Read-only inspection of temporary library uploads.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ body, safeDb, session }) {
    const organizationId = session.activeOrganizationId;
    const inputs: ScannedLibraryImportInput[] = [];
    for (const upload of body.uploads) {
      const scanned = yield* Result.await(
        readAndScanLibraryImportUpload({
          organizationId,
          uploadId: upload.uploadId,
          fileName: sanitizeFilenamePreservingExtension(upload.fileName),
          mimeType: upload.mimeType,
        }),
      );
      inputs.push({
        format: librarySourceFormatForMimeType(upload.mimeType),
        scanned,
      });
    }

    return Result.ok(
      yield* Result.await(
        executeInspectLibraryImport({
          safeDb,
          organizationId,
          inputs,
          target: body.target,
        }),
      ),
    );
  },
);
