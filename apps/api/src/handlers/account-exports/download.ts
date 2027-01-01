import { Result } from "better-result";

import { accountExportParams } from "@/api/handlers/account-exports/params";
import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import { status } from "@/api/http/status";
import { recordAccountExportDownload } from "@/api/lib/account-export/store";
import type { AccountExportReader } from "@/api/lib/account-export/store";
import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import {
  AI_CLIENT_ACCESS_REJECTION_BODY,
  AUTH_REJECTION_BODY,
  authenticateSession,
  resolveCredentialMemberAuthorization,
} from "@/api/lib/auth";
import type { CallerOutcome, SessionCaller } from "@/api/lib/auth";
import { hasAccountExportAuthority } from "@/api/lib/auth/account-export-policy";
import { mcpCredentialAiClientLookup } from "@/api/lib/auth/ai-client-connection";
import { recordAiClientRefusal } from "@/api/lib/auth/organization-refusal-audit";
import { aiClientRefuses } from "@/api/lib/db/ai-client-access";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import { openS3ObjectStreamIfPresent } from "@/api/lib/s3";
import { parseAuthProviderId } from "@/api/lib/safe-id-boundaries";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { authenticateAccountExportRequest } from "@/api/mcp/auth";
import { McpTokenVerificationError } from "@/api/mcp/errors";

const ACCOUNT_EXPORT_DOWNLOAD_VERIFICATION_UNAVAILABLE = failureSink({
  event: "account_export.download_verification_unavailable",
  expected: [],
});

const ACCOUNT_EXPORT_DOWNLOAD_MEMBERSHIP_UNAVAILABLE = failureSink({
  event: "account_export.download_membership_unavailable",
  expected: [],
});

type DownloadAuthenticationDependencies = {
  authenticateOAuth?: typeof authenticateAccountExportRequest;
  authenticateBrowserSession?: typeof authenticateSession;
  resolveOAuthMembership?: typeof resolveCredentialMemberAuthorization;
  recordAiClientRefusal?: typeof recordAiClientRefusal;
};

/**
 * A bearer credential is an OAuth client acting under account-export consent;
 * without one the caller is the account holder's browser session. The same
 * reading picks the authentication below and the exports the caller may take.
 */
const accountExportReaderOf = (request: Request): AccountExportReader =>
  request.headers.get("authorization") === null
    ? "browser_session"
    : "delegated";

const authenticateAccountExportDownload = async (
  ctx: Parameters<typeof authenticateSession>[0],
  access: Parameters<typeof authenticateSession>[1],
  {
    authenticateOAuth = authenticateAccountExportRequest,
    authenticateBrowserSession = authenticateSession,
    resolveOAuthMembership = resolveCredentialMemberAuthorization,
    recordAiClientRefusal: recordRefusal = recordAiClientRefusal,
  }: DownloadAuthenticationDependencies = {},
): Promise<CallerOutcome<SessionCaller>> => {
  const authorization = ctx.request.headers.get("authorization");
  if (
    authorization === null ||
    accountExportReaderOf(ctx.request) === "browser_session"
  ) {
    return await authenticateBrowserSession(ctx, access);
  }
  if (!authorization.startsWith("Bearer ")) {
    return { ok: false, answer: status(401, AUTH_REJECTION_BODY[401]) };
  }
  const authenticated = await authenticateOAuth(authorization.slice(7));
  if (Result.isError(authenticated)) {
    if (authenticated.error instanceof McpTokenVerificationError) {
      return {
        ok: false,
        answer: observedStatus(
          {
            sink: ACCOUNT_EXPORT_DOWNLOAD_VERIFICATION_UNAVAILABLE,
            cause: authenticated.error,
          },
          500,
          AUTH_REJECTION_BODY[500],
        ),
      };
    }
    return { ok: false, answer: status(403, AUTH_REJECTION_BODY[403]) };
  }
  if (
    !hasAccountExportAuthority(
      {
        credential: authenticated.value.credential,
        grantedScopes: authenticated.value.scopes,
      },
      "read",
    )
  ) {
    return { ok: false, answer: status(403, AUTH_REJECTION_BODY[403]) };
  }
  const userId = parseAuthProviderId<"user">(authenticated.value.userId);
  if (userId === null) {
    return { ok: false, answer: status(401, AUTH_REJECTION_BODY[401]) };
  }
  const organizationId = parseAuthProviderId<"organization">(
    authenticated.value.organizationId,
  );
  if (organizationId === null) {
    return { ok: false, answer: status(403, AUTH_REJECTION_BODY[403]) };
  }
  const membership = await Result.tryPromise(
    async () =>
      await resolveOAuthMembership({
        userId,
        organizationId,
        aiClient: mcpCredentialAiClientLookup(authenticated.value.credential),
      }),
  );
  if (Result.isError(membership)) {
    return {
      ok: false,
      answer: observedStatus(
        {
          sink: ACCOUNT_EXPORT_DOWNLOAD_MEMBERSHIP_UNAVAILABLE,
          cause: membership.error,
        },
        500,
        AUTH_REJECTION_BODY[500],
      ),
    };
  }
  if (
    membership.value === null ||
    membership.value.userDeleted ||
    membership.value.memberId !== authenticated.value.memberId
  ) {
    return { ok: false, answer: status(403, AUTH_REJECTION_BODY[403]) };
  }
  // An AI assistant the organization does not allow this member to connect
  // takes no export either; the member still exports from stella itself.
  if (aiClientRefuses(membership.value.aiClientAccess)) {
    await recordRefusal({
      organizationId,
      userId,
      surface: "route",
      credential: "app_token",
      request: ctx.request,
      server: null,
    });
    return { ok: false, answer: status(403, AI_CLIENT_ACCESS_REJECTION_BODY) };
  }
  return {
    ok: true,
    caller: { user: { id: userId, email: membership.value.email } },
  };
};

type DownloadPersonalDataExportDependencies =
  DownloadAuthenticationDependencies & {
    recordDownload?: typeof recordAccountExportDownload;
    openObjectStream?: typeof openS3ObjectStreamIfPresent;
  };

export const createDownloadPersonalDataExport = ({
  recordDownload = recordAccountExportDownload,
  openObjectStream = openS3ObjectStreamIfPresent,
  ...authenticationDependencies
}: DownloadPersonalDataExportDependencies = {}) =>
  createSafeSessionHandler(
    {
      effect: "write",
      accountAccess: ACCOUNT_ACCESS.accountControl,
      contract: "patch",
      mcp: { type: "internal", reason: "auth_plumbing" },
      params: accountExportParams,
      contentDelivery: { type: "audited" },
      transport: {
        type: "file-response",
        response: { mediaTypes: ["application/zip"] as const },
        alternative: {
          type: "partial",
          via: ["account-exports.download.get"],
          limitation:
            "Returns an authenticated download URL; ZIP bytes require HTTP.",
        },
      },
    },
    async function* ({ user, params: { exportId }, request }) {
      const unavailable = () =>
        Result.err(
          new HandlerError({
            status: 404,
            code: "account_export_download_unavailable",
            message: "Export is unavailable or expired.",
          }),
        );
      const row = yield* Result.await(
        Result.tryPromise(
          async () =>
            await recordDownload({
              id: exportId,
              userId: user.id,
              reader: accountExportReaderOf(request),
            }),
        ),
      );
      const objectKey = row?.objectKey ?? null;
      if (row === null || objectKey === null) {
        return unavailable();
      }
      const source = yield* Result.await(
        Result.tryPromise(
          async () => await openObjectStream(objectKey, request.signal),
        ),
      );
      if (source === null) {
        // Expired and deleted since the row was read.
        return unavailable();
      }
      return Result.ok(
        secureDocumentResponse({
          body: source.body,
          contentType: "application/zip",
          disposition: "attachment",
          fileName: sanitizeFilename(
            row.kind === "organization_audit"
              ? `organization-audit-log-${row.id}.zip`
              : `personal-data-${row.id}.zip`,
          ),
          ...(source.contentLength === undefined
            ? {}
            : { contentLength: source.contentLength }),
          additionalHeaders: { [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL },
        }),
      );
    },
    {
      authenticate: async (ctx, access) =>
        await authenticateAccountExportDownload(
          ctx,
          access,
          authenticationDependencies,
        ),
    },
  );

const downloadPersonalDataExport = createDownloadPersonalDataExport();

export default downloadPersonalDataExport;
