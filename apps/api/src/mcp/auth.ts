import { Result } from "better-result";

import { ACCOUNT_EXPORT_SCOPES } from "@stll/api-contract";

import { getAuth } from "@/api/lib/auth";
import { getAuthIssuerUrl } from "@/api/lib/auth/auth-paths";
import {
  admitMcpSession,
  classifyMcpTokenVerificationError,
} from "@/api/lib/auth/oauth-grant-admission";
import type { AdmittedMcpSession } from "@/api/lib/auth/oauth-grant-admission";
import { verifyOAuthToken } from "@/api/lib/auth/oauth-token-verification";
import type { VerifyBearerToken } from "@/api/lib/auth/oauth-token-verification";
import { getReviewAccountConfig } from "@/api/lib/auth/review-account";
import { narrowReviewOrganizationScopes } from "@/api/lib/auth/review-account-policy";
import type { ReviewAccountConfig } from "@/api/lib/auth/review-account-policy";
import { isMachineApiKeyCredential } from "@/api/lib/machine-api-key-config";
import type { resolveMachineApiKeySession } from "@/api/mcp/api-key-auth";
import type { McpMode } from "@/api/mcp/constants";
import { getMcpResourceUrl } from "@/api/mcp/constants";
import type {
  McpRunEndedError,
  McpTokenVerificationError,
} from "@/api/mcp/errors";
import {
  McpAuthenticationError,
  McpCredentialLimitedError,
} from "@/api/mcp/errors";
import {
  getMcpResourceScopes,
  MCP_MODES,
} from "@/api/mcp/resource-policy-contract";

export type { McpSession } from "@/api/mcp/session";

export type { McpCredentialType } from "@/api/mcp/session";

export const getMcpAccessTokenVerificationOptions = (
  mode: McpMode = "default",
) => ({
  verifyOptions: {
    audience: getMcpResourceUrl(mode),
    issuer: getAuthIssuerUrl(),
  },
});

export {
  extractMcpSession,
  classifyMcpTokenVerificationError,
} from "@/api/lib/auth/oauth-grant-admission";

/**
 * Authenticate an MCP request from its bearer credential.
 *
 * Two credential types are accepted and they are told apart by shape, not by
 * fallback: a machine API key carries a fixed prefix that a JWT (three
 * base64url segments) can never produce, so each credential takes exactly one
 * verification path and a failure on that path is final. Nothing is retried
 * against the other verifier — that would turn either verifier's rejection into
 * a second chance at the other.
 *
 * Both paths produce the same `McpSession`, which `resolveMcpSessionContext`
 * then authorizes identically: same member lookup, same RLS identity.
 */
export type McpAuthenticationFailure =
  | McpAuthenticationError
  | McpCredentialLimitedError
  | McpRunEndedError
  | McpTokenVerificationError;

type VerifyMcpAccessTokenOptions = {
  mode: McpMode;
  verifyToken?: VerifyBearerToken | undefined;
  admissionOptions?: Parameters<typeof admitMcpSession>[1];
};

export const verifyMcpAccessToken = async (
  bearerToken: string,
  { mode, verifyToken, admissionOptions }: VerifyMcpAccessTokenOptions,
): ReturnType<typeof verifyOAuthToken> =>
  await verifyOAuthToken(bearerToken, {
    ...getMcpAccessTokenVerificationOptions(mode),
    authServer: getAuth,
    verifyToken,
    admissionOptions,
  });

/**
 * The caller supplies the API key resolver: a new request records the key's
 * use, a stream's revalidation only rechecks it.
 */
export const authenticateMcpRequest = async (
  bearerToken: string,
  {
    mode = "default",
    resolveApiKeySession,
    reviewAccount = getReviewAccountConfig(),
    verifyToken,
    admissionOptions,
  }: {
    mode?: McpMode | undefined;
    reviewAccount?: Pick<ReviewAccountConfig, "organizationId"> | undefined;
    resolveApiKeySession: typeof resolveMachineApiKeySession;
    verifyToken?: VerifyBearerToken | undefined;
    admissionOptions?: Parameters<typeof admitMcpSession>[1];
  },
): Promise<Result<AdmittedMcpSession, McpAuthenticationFailure>> => {
  if (isMachineApiKeyCredential(bearerToken)) {
    const authenticated = await Result.tryPromise({
      try: async () => await resolveApiKeySession(bearerToken, { mode }),
      // Only a key has a request limit of its own; a token never does.
      catch: (error) =>
        error instanceof McpCredentialLimitedError
          ? error
          : classifyMcpTokenVerificationError(error),
    });
    if (authenticated.isErr()) {
      return authenticated;
    }
    return await admitMcpSession(
      narrowReviewOrganizationScopes(authenticated.value, reviewAccount),
      admissionOptions,
    );
  }
  const verified = await verifyMcpAccessToken(bearerToken, {
    mode,
    verifyToken,
    admissionOptions,
  });
  if (verified.isErr()) {
    return verified;
  }
  if (verified.value.type === "service") {
    return Result.err(
      new McpAuthenticationError({ message: "A user token is required" }),
    );
  }
  return Result.ok(
    narrowReviewOrganizationScopes(verified.value.session, reviewAccount),
  );
};

/** Only resource audiences advertising account consent may deliver exports. */
export const authenticateAccountExportRequest = async (
  bearerToken: string,
  {
    verifyToken,
    admissionOptions,
    reviewAccount = getReviewAccountConfig(),
  }: {
    verifyToken?: VerifyBearerToken | undefined;
    admissionOptions?: Parameters<typeof admitMcpSession>[1];
    reviewAccount?: Pick<ReviewAccountConfig, "organizationId">;
  } = {},
): Promise<Result<AdmittedMcpSession, McpAuthenticationFailure>> => {
  if (isMachineApiKeyCredential(bearerToken)) {
    return Result.err(
      new McpAuthenticationError({
        message: "Account exports require OAuth consent",
      }),
    );
  }
  const audiences = MCP_MODES.filter((mode) =>
    getMcpResourceScopes(mode).some(
      (scope) => scope === ACCOUNT_EXPORT_SCOPES.read,
    ),
  ).map((mode) => getMcpResourceUrl(mode));
  const authenticated = await verifyOAuthToken(bearerToken, {
    verifyOptions: {
      ...getMcpAccessTokenVerificationOptions().verifyOptions,
      audience: audiences,
    },
    authServer: getAuth,
    verifyToken,
    admissionOptions,
  });
  if (authenticated.isErr()) {
    return authenticated;
  }
  if (authenticated.value.type === "service") {
    return Result.err(
      new McpAuthenticationError({ message: "A user token is required" }),
    );
  }
  return Result.ok(
    narrowReviewOrganizationScopes(authenticated.value.session, reviewAccount),
  );
};
