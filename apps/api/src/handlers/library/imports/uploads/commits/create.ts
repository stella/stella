import { Result } from "better-result";
import * as v from "valibot";

import { LIBRARY_IMPORT_MAX_FILES } from "@stll/api-contract/library-markdown";

import {
  executeCommitLibraryImport,
  importCommitManifestSchema,
} from "@/api/handlers/library/imports/create";
import type { ScannedLibraryImportInput } from "@/api/handlers/library/imports/previews/create";
import { libraryImportUploadRefSchema } from "@/api/handlers/library/imports/uploads/previews/create";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  librarySourceFormatForMimeType,
  readAndScanLibraryImportUpload,
} from "@/api/lib/library/source-upload";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";

const bodySchema = v.strictObject({
  manifest: importCommitManifestSchema,
  uploads: v.pipe(
    v.array(libraryImportUploadRefSchema),
    v.minLength(1),
    v.maxLength(LIBRARY_IMPORT_MAX_FILES),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Commit 1 to 100 presigned library import uploads into a new work, a new edition, or additional parts assembled into an existing edition.",
  // Scans, stores and parses up to 100 files in one request.
  requestTimeoutMs: 300_000,
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "file_transport",
    consumesServices: true,
  },
  contentDelivery: {
    type: "none",
    reason:
      "Reads caller-uploaded temporary objects to store and parse a library edition; returns no file bytes.",
  },
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  body: bodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Commits staged presigned library uploads into new or appended edition revisions.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ body, safeDb, session, user, recordAuditEvent }) {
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
        executeCommitLibraryImport({
          safeDb,
          organizationId,
          user,
          manifest: body.manifest,
          inputs,
          recordAuditEvent,
        }),
      ),
    );
  },
);
