import { panic, Result } from "better-result";

import {
  LINK_DELIVERY,
  type LinkDelivery,
  linkDeliveryQuerySchema,
  type StorageLink,
} from "@stll/api-contract/storage-link";

import { status } from "@/api/http/status";
import type { HttpStatusResponse } from "@/api/http/status";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type {
  SafeHandlerGenerator,
  WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { auditedDownloadLink } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { THUMBNAIL_MIME_TYPE } from "@/api/lib/files/image-derivative";
import { lockLiveVersionField } from "@/api/lib/files/live-version-field";
import { deliverStorageLink } from "@/api/lib/files/storage-link-delivery";
import { createFileKey } from "@/api/lib/files/utils";
import {
  callerDownloadSource,
  MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS,
} from "@/api/lib/s3-presign";

/**
 * How long a thumbnail's signed link works. Each link is authorized and
 * audited against the current session. A redirect is never cached and the
 * browser follows it at once, so its link only has to outlive that hop and
 * stops working shortly after its version does. A link answered as JSON is
 * kept by the page and reused while it works (the web on another origin than
 * the API, whose image requests carry no cookie), so it gets the same window
 * as every other storage link a client keeps.
 */
const thumbnailLinkSeconds = (delivery: LinkDelivery): number => {
  switch (delivery) {
    case LINK_DELIVERY.redirect:
      return 60;
    case LINK_DELIVERY.link:
      return MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS;
    default:
      delivery satisfies never;
      return panic("Unhandled thumbnail link delivery");
  }
};

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: { type: "audited" },
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "upload_mechanics" },
  access: "read",
  params: workspaceParams({ fieldId: resourceIdSchema("field") }),
  query: linkDeliveryQuerySchema,
} satisfies WorkspaceHandlerConfig;

/**
 * Redirect to the WebP thumbnail of a matter image file, or answer its link
 * as JSON (`?delivery=link`).
 *
 * The field is resolved through the same workspace-bound, tombstone-excluding
 * lookup as the file itself, so a field from another matter answers 404, and
 * stays locked against a tombstone until the link is signed. A file without a
 * generated thumbnail, or an encrypted one, answers 404 too.
 *
 * @yields Structured errors from thumbnail lookup or URL signing.
 */
export default createSafeHandler(
  config,
  async function* ({
    params: { fieldId },
    query: { delivery },
    session,
    user,
    recordAuditEvent,
    scopedDb,
    workspaceId,
  }): SafeHandlerGenerator<
    Response | StorageLink | HttpStatusResponse<404, string>
  > {
    const organizationId = session.activeOrganizationId;
    const expiresInSeconds = thumbnailLinkSeconds(delivery);
    // The lookup holds the version's share lock through the signature, so a
    // tombstone either commits before the lookup (404) or waits until the
    // link is signed and audited.
    const link = yield* Result.await(
      Result.tryPromise(
        async () =>
          await scopedDb(async (tx) => {
            const row = await lockLiveVersionField(tx, fieldId, workspaceId);
            if (row?.content.type !== "file") {
              return null;
            }
            const { thumbnailFileId, encrypted } = row.content;
            if (!thumbnailFileId || encrypted) {
              return null;
            }
            return await auditedDownloadLink({
              readSessionAuthority: ownerSyntheticSessionAuthorityReader,
              versionLock: row.lock,
              recordAuditEvent,
              resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
              userId: user.id,
              source: callerDownloadSource(session),
              s3Key: createFileKey({
                organizationId,
                workspaceId,
                fileId: thumbnailFileId,
                mimeType: THUMBNAIL_MIME_TYPE,
              }),
              expiresInSeconds,
              organizationId,
              workspaceId,
              metadata: { fieldId, variant: "thumbnail" },
            });
          }),
      ),
    );
    if (link === null) {
      return Result.ok(status(404));
    }

    return Result.ok(deliverStorageLink(delivery, link));
  },
);
