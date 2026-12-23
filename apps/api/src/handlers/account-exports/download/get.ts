import { Result } from "better-result";

import { buildVersionedApiUrl } from "@stll/api-contract";

import { accountExportParams } from "@/api/handlers/account-exports/params";
import {
  accountExportStatus,
  readAccountExport,
} from "@/api/lib/account-export/store";
import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { describeFileDelivery } from "@/api/lib/file-delivery/delivery";
import { SELF_CHECKED_DELIVERY } from "@/api/lib/file-delivery/grant";
import { readDownloadFileMetadata } from "@/api/lib/files/existing-object";
import { getMcpBaseUrl } from "@/api/mcp/constants";

/** Where a ready export downloads: the session-checked download route. */
export const personalDataExportDownloadUrl = (
  apiBaseUrl: string,
  exportId: string,
): string =>
  buildVersionedApiUrl(
    apiBaseUrl,
    `/me/data-exports/${encodeURIComponent(exportId)}/download`,
  );

const personalDataExportDownloadLink = createSafeSessionHandler(
  {
    effect: "unverified",
    accountScope: "stella:account_export_read",
    accountAccess: ACCOUNT_ACCESS.accountControl,
    contract: "patch",
    access: "read",
    mcp: {
      type: "capability",
      reason: "reporting_export",
      consumesServices: false,
      readClass: "tenant",
    },
    params: accountExportParams,
    description:
      "Get the file delivery for your ready personal data export. Open its expiring URL in a browser signed in to the same account, or fetch it with an OAuth token that has stella:account_export_read consent. Poll account-exports.status.get while building; call account-exports.create for an expired or failed export.",
  },
  async function* ({ user, request, params: { exportId } }) {
    const row = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readAccountExport({
            id: exportId,
            userId: user.id,
            // Agents reach this capability under account-export consent.
            reader: "delegated",
          }),
      ),
    );
    const status = row === null ? null : accountExportStatus(row);
    if (status?.status !== "ready" || !row?.objectKey) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "account_export_download_unavailable",
          message: "Export is unavailable or expired.",
          hint: "Poll account-exports.status.get while building; call account-exports.create if failed or expired.",
        }),
      );
    }
    const metadata = yield* Result.await(
      readDownloadFileMetadata({
        key: row.objectKey,
        signal: request.signal,
        message: "Failed to verify the account export.",
      }),
    );
    if (metadata === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "account_export_download_unavailable",
          message: "Export is unavailable or expired.",
          hint: "Call account-exports.create to request a replacement.",
        }),
      );
    }
    return Result.ok({
      id: status.id,
      download: yield* Result.await(
        describeFileDelivery({
          ...metadata,
          fileName: `personal-data-${status.id}.zip`,
          contentType: "application/zip",
          downloadUrl: personalDataExportDownloadUrl(
            getMcpBaseUrl(),
            status.id,
          ),
          expiresAt: status.expiresAt.toISOString(),
          owner: SELF_CHECKED_DELIVERY,
        }),
      ),
    });
  },
);

export default personalDataExportDownloadLink;
