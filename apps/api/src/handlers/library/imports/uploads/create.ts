import { Result } from "better-result";
import * as v from "valibot";

import { classifyFailure } from "@stll/errors";
import { sha256HexToBase64 } from "@stll/sha256";
import { Temporal } from "@stll/time";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  checkLibrarySourceSize,
  LIBRARY_SOURCE_UPLOAD_MIME_TYPES,
  libraryImportUploadKey,
  librarySourceFormatForMimeType,
} from "@/api/lib/library/source-upload";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { presignUploadUrl } from "@/api/lib/s3-presign";
import { PRESIGN_URL_EXPIRY_SECONDS } from "@/api/lib/uploads/runtime";

const bodySchema = v.strictObject({
  mimeType: v.picklist(LIBRARY_SOURCE_UPLOAD_MIME_TYPES),
  size: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(FILE_SIZE_LIMIT_BYTES.document),
  ),
  sha256Hex: v.pipe(v.string(), v.length(64), v.regex(/^[0-9a-f]{64}$/u)),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Open a presigned upload slot for a DOCX, PDF, EPUB, or Markdown file to inspect or commit into the organization library.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "file_transport",
    consumesServices: false,
  },
  realtime: noResourceSetUpdates(
    "Opens a temporary upload slot and mutates no library work until commit.",
  ),
  body: bodySchema,
  aggregateMutation: {
    type: "independent",
    reason: "Signs one temporary object-storage upload URL; writes no DB row.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ body, session, user }) {
    const organizationId = session.activeOrganizationId;
    yield* checkLibrarySourceSize(
      librarySourceFormatForMimeType(body.mimeType),
      body.size,
    );
    const uploadId = createSafeId<"libraryImportUpload">();
    const expiresAt = new Date(
      Temporal.Now.instant().epochMilliseconds +
        PRESIGN_URL_EXPIRY_SECONDS * 1000,
    );
    const presign = yield* Result.await(
      presignUploadUrl({
        userId: user.id,
        key: libraryImportUploadKey({ organizationId, uploadId }),
        expiresIn: PRESIGN_URL_EXPIRY_SECONDS,
        contentType: body.mimeType,
        contentLength: body.size,
        sha256Base64: sha256HexToBase64(body.sha256Hex),
        scope: { organizationId, workspaceId: null },
        tagAsTemporaryUpload: true,
      }).then((result) =>
        Result.isError(result)
          ? Result.err(
              classifyFailure(
                new HandlerError({
                  status: 500,
                  message: "Failed to issue library import upload URL",
                  cause: result.error,
                }),
                "tagged_failure",
              ),
            )
          : Result.ok(result.value),
      ),
    );
    return Result.ok({
      uploadId,
      url: presign.url,
      headers: presign.headers,
      expiresAt: expiresAt.toISOString(),
    });
  },
);
