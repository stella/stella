import { Result } from "better-result";
import * as v from "valibot";

import { classifyFailure } from "@stll/errors";

import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import type { TokenHandlerConfig } from "@/api/lib/api-handlers";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { markContentDeliveryIntent } from "@/api/lib/files/content-delivery";
import { THUMBNAIL_MIME_TYPE } from "@/api/lib/files/image-derivative";
import {
  LIVE_VERSION_DELIVERY,
  recordLiveVersionDelivery,
} from "@/api/lib/files/live-version-field";
import { readVersionPdfSigningTarget } from "@/api/lib/files/pdf-signing/pdf-target";
import { createFileKey } from "@/api/lib/files/utils";
import { storageFailureReason } from "@/api/lib/s3-presign";

import {
  pdfSigningSessionParamsSchema,
  pdfSigningSessionTokenSchema,
  verifyPdfSigningCaller,
} from "./pdf-signing-credentials";

/** The desktop stops waiting for the picture after a few seconds. */
const PREVIEW_READ_TIMEOUT_MS = 5000;
/** A page picture is tens of kilobytes; the cap bounds what one call holds. */
const PREVIEW_MAX_BYTES = 1024 * 1024;

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  aggregateMutation: {
    type: "independent",
    reason:
      "Appends the audit row of one picture delivery and changes no signing state.",
  },
  contentDelivery: { type: "audited" },
  mcp: { type: "internal", reason: "session_token_exchange" },
  body: v.object({ sessionToken: pdfSigningSessionTokenSchema }),
  params: pdfSigningSessionParamsSchema,
} satisfies TokenHandlerConfig;

type PdfSigningPreview = {
  preview: { base64: string; mimeType: string } | null;
};

const NO_PREVIEW: PdfSigningPreview = { preview: null };

type PdfSigningPreviewDependencies = {
  readFile: typeof readTenantStoredFile;
};

/**
 * The first page of the version being signed, for the signer to recognize it
 * by: the picture stored with the file, never a new render. `null` when the
 * file has none, which leaves the desktop with the document's name.
 */
export const createPdfSigningPreviewHandler = ({
  readFile,
}: PdfSigningPreviewDependencies) =>
  createSafeTokenHandler(
    config,
    verifyPdfSigningCaller,
    async function* ({ caller: session, request, server }) {
      const { organizationId, workspaceId } = session;
      const found = yield* Result.await(
        session.safeDb(
          async (tx) =>
            await readVersionPdfSigningTarget({
              entityVersionId: session.baseVersionId,
              propertyId: session.propertyId,
              tx,
              workspaceId,
            }),
        ),
      );
      if (found?.target.status !== "signable") {
        return Result.ok(NO_PREVIEW);
      }
      const { thumbnailFileId } = found.target.fileContent;
      if (!thumbnailFileId) {
        return Result.ok(NO_PREVIEW);
      }

      const file = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await readFile({
              key: createFileKey({
                organizationId,
                workspaceId,
                fileId: thumbnailFileId,
                mimeType: THUMBNAIL_MIME_TYPE,
              }),
              maxBytes: PREVIEW_MAX_BYTES,
              mimeType: THUMBNAIL_MIME_TYPE,
              scope: { organizationId, workspaceId },
              signal: AbortSignal.timeout(PREVIEW_READ_TIMEOUT_MS),
            }),
          catch: (cause) =>
            classifyFailure(
              new HandlerError({
                status: 500,
                message: "Failed to read the page preview.",
                cause,
              }),
              storageFailureReason(cause),
            ),
        }),
      );

      const recordAuditEvent = createAuditRecorder({
        organizationId,
        workspaceId,
        userId: session.userId,
        request,
        server,
      });
      const delivery = yield* Result.await(
        session.safeDb(
          async (tx) =>
            await recordLiveVersionDelivery({
              scopedDb: async (run) => await run(tx),
              fieldId: found.fieldId,
              workspaceId,
              record: async (deliveryTx) => {
                await recordAuditEvent(deliveryTx, {
                  action: AUDIT_ACTION.ACCESS,
                  resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
                  resourceId: session.entityId,
                  metadata: {
                    fieldId: found.fieldId,
                    pdfSigningSessionId: session.sessionId,
                    variant: "thumbnail",
                  },
                });
              },
            }),
        ),
      );
      if (delivery === LIVE_VERSION_DELIVERY.withdrawn) {
        return Result.ok(NO_PREVIEW);
      }
      // From here the page leaves the server, so the audit row must exist.
      markContentDeliveryIntent();
      return Result.ok({
        preview: {
          base64: Buffer.from(file.bytes).toBase64(),
          mimeType: THUMBNAIL_MIME_TYPE,
        },
      });
    },
  );

export default createPdfSigningPreviewHandler({
  readFile: readTenantStoredFile,
});
