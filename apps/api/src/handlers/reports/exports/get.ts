/**
 * Report export status.
 *
 * Returns the export's lifecycle state and, for a completed download-mode
 * export, a short-lived presigned URL scoped to the requesting workspace. A
 * save-to-workspace export instead returns the created document entity id. The
 * row is read under RLS (workspace-scoped) AND scoped to the requesting user:
 * only the requester's client polls this endpoint, so least privilege costs
 * nothing and a same-workspace member can never fish another export's
 * download URL by id.
 */

import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import { reportExports } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { DELIVERY_CAPABILITY_SCOPES } from "@/api/lib/file-delivery/capability-scopes";
import { describeFileDelivery } from "@/api/lib/file-delivery/delivery";
import type { FileDelivery } from "@/api/lib/file-delivery/delivery";
import { deliveryRights } from "@/api/lib/file-delivery/grant";
import { fileDeliveryOutputAliases } from "@/api/lib/file-delivery/output-aliases";
import { readDownloadFileMetadata } from "@/api/lib/files/existing-object";
import {
  callerDownloadSource,
  isS3KeyInSigningScope,
  presignDownloadUrl,
} from "@/api/lib/s3-presign";
import type { S3SigningScope } from "@/api/lib/s3-presign";

import { resolvedReportResultFieldId } from "../result-field";

/** Presigned result URLs are short-lived; the client fetches immediately. */
const DOWNLOAD_URL_EXPIRES_SECONDS = 5 * 60;

/** Name the download after the stored key's extension (.docx or .pdf), so the
 *  chosen output format travels via the S3 key with no extra column. */
const downloadFileName = (resultS3Key: string): string =>
  resultS3Key.endsWith(".pdf") ? "report.pdf" : "report.docx";

// permissions-exempt: workspace:read is sufficient even though access is
// "write". The one write here (nulling a stale resultS3Key) is bookkeeping
// on a row the caller already owns (requestedBy = user.id, scoped below),
// not a new grant of capability; creating the export required entity:create
// at export-view.ts, so a caller with nothing to poll could never have
// reached one.
const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.standard,
  contentDelivery: {
    type: "none",
    reason:
      "Returns the export result covered by the report export operation audit.",
  },
  description:
    "Read a report export's status. Completed downloads include a short-lived URL; workspace exports include the created document ID.",
  permissions: { workspace: ["read"] },
  mcp: {
    type: "capability",
    reason: "reporting_export",
    consumesServices: false,
  },
  access: "write",
  params: workspaceParams({ exportId: resourceIdSchema("reportExport") }),
} satisfies WorkspaceHandlerConfig;

const readReportExport = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, session, user, params, request }) {
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            status: reportExports.status,
            error: reportExports.error,
            mode: reportExports.mode,
            resultEntityId: reportExports.resultEntityId,
            resultFieldId: resolvedReportResultFieldId.as(
              "resolved_result_field_id",
            ),
            resultS3Key: reportExports.resultS3Key,
          })
          .from(reportExports)
          .where(
            and(
              eq(reportExports.id, params.exportId),
              eq(reportExports.workspaceId, workspaceId),
              eq(reportExports.requestedBy, user.id),
            ),
          )
          .limit(1),
      ),
    );
    const row = rows.at(0);

    if (!row) {
      return Result.err(
        new HandlerError({ status: 404, message: "Export not found" }),
      );
    }

    let download: FileDelivery | null = null;
    if (
      row.status === "completed" &&
      row.mode === "download" &&
      row.resultS3Key
    ) {
      const resultS3Key = row.resultS3Key;
      const scope = {
        keyspace: "exports",
        organizationId: session.activeOrganizationId,
        workspaceId,
      } satisfies S3SigningScope;
      if (!isS3KeyInSigningScope(resultS3Key, scope)) {
        return Result.err(
          new HandlerError({
            status: 500,
            message: "Failed to verify the report export.",
          }),
        );
      }
      const metadata = yield* Result.await(
        readDownloadFileMetadata({
          key: resultS3Key,
          signal: request.signal,
          message: "Failed to verify the report export.",
        }),
      );
      if (metadata === null) {
        yield* Result.await(
          safeDb(async (tx) => {
            // audit: skip — lifecycle bookkeeping for an already-audited
            // export whose temporary S3 object no longer exists.
            await tx
              .update(reportExports)
              .set({ resultS3Key: null })
              .where(
                and(
                  eq(reportExports.id, params.exportId),
                  eq(reportExports.workspaceId, workspaceId),
                  eq(reportExports.requestedBy, user.id),
                  eq(reportExports.resultS3Key, resultS3Key),
                ),
              );
          }),
        );
      } else {
        const fileName = downloadFileName(resultS3Key);
        const expiresAt = Temporal.Now.instant()
          .add({ seconds: DOWNLOAD_URL_EXPIRES_SECONDS })
          .toString();
        const downloadUrl = yield* Result.await(
          Result.tryPromise({
            try: async () =>
              await presignDownloadUrl(resultS3Key, {
                userId: user.id,
                expiresIn: DOWNLOAD_URL_EXPIRES_SECONDS,
                source: callerDownloadSource(session),
                readSessionAuthority: ownerSyntheticSessionAuthorityReader,
                fileName,
                scope,
              }),
            catch: (cause) =>
              new HandlerError({
                status: 500,
                message: "Failed to sign the download URL.",
                cause,
              }),
          }),
        );
        download = yield* Result.await(
          describeFileDelivery({
            ...metadata,
            fileName,
            contentType: fileName.endsWith(".pdf")
              ? PDF_MIME_TYPE
              : DOCX_MIME_TYPE,
            downloadUrl,
            expiresAt,
            owner: {
              organizationId: scope.organizationId,
              userId: user.id,
              rights: deliveryRights(
                config,
                DELIVERY_CAPABILITY_SCOPES["reports.exports.get"],
              ),
              source: {
                type: "stored",
                workspaceId,
                requiredWorkspaceIds: [],
                key: resultS3Key,
                keyspace: "exports",
              },
            },
          }),
        );
      }
    }

    return Result.ok({
      status: row.status,
      error: row.error,
      resultEntityId: row.resultEntityId,
      resultFieldId: row.resultFieldId,
      download,
      ...fileDeliveryOutputAliases.nullableDownloadUrl.project(download),
    });
  },
);

export default readReportExport;
