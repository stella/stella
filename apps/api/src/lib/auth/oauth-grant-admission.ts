import { panic, Result } from "better-result";
import type { JWTPayload } from "jose";

import { isAccountScope } from "@stll/api-contract/oauth-consent-scopes";

import { readAgentRunStanding, readOAuthGrantAdmission } from "@/api/db/root";
import { connectAgainMessage } from "@/api/lib/auth/installation-sign-in";
import {
  AUTO_CONNECT_ISSUER_CLAIM,
  OAUTH_GRANT_ID_CLAIM,
} from "@/api/lib/auth/oauth-grant-identity";
import { isTokenRejectionError } from "@/api/lib/auth/token-verification-errors";
import {
  SERVICE_CLIENT_PRINCIPAL,
  SERVICE_CLIENT_PRINCIPAL_CLAIM,
} from "@/api/lib/db/service-client-contract";
import { brandActorSessionIdentity } from "@/api/lib/safe-id-boundaries";
import {
  AGENT_RUN_PLACE,
  AGENT_RUN_PLACE_CLAIM,
  AGENT_RUN_TOKEN_PURPOSE,
  MCP_MEMBER_ID_CLAIM,
} from "@/api/mcp/constants";
import {
  McpAuthenticationError,
  McpRunEndedError,
  McpTokenVerificationError,
} from "@/api/mcp/errors";
import {
  type AdmittedMcpSession,
  type AdmittedOAuthCredential,
  admittedOAuthCredential,
  type AdmittedRunCredential,
  admittedRunCredential,
  type McpSession,
  type OAuthCredential,
  type RunCredential,
} from "@/api/mcp/session";

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((item) => typeof item === "string" && item.length > 0);

export const extractMcpSession = (
  payload: JWTPayload,
): Result<McpSession, McpAuthenticationError> => {
  if (payload[SERVICE_CLIENT_PRINCIPAL_CLAIM] === SERVICE_CLIENT_PRINCIPAL) {
    return Result.err(
      new McpAuthenticationError({ message: "A user token is required" }),
    );
  }
  const userId = payload.sub;
  if (!userId) {
    return Result.err(
      new McpAuthenticationError({ message: "Token missing sub claim" }),
    );
  }

  const rawOrganizationId = payload["org_id"];
  if (typeof rawOrganizationId !== "string" || rawOrganizationId.length === 0) {
    return Result.err(
      new McpAuthenticationError({ message: "Token missing org_id claim" }),
    );
  }

  const rawScopes = payload["scope"];
  const scopes =
    typeof rawScopes === "string" ? rawScopes.split(" ").filter(Boolean) : [];
  const rawClientId = payload["client_id"] ?? payload["azp"];
  const rawPurpose = payload["purpose"];
  const rawRunId = payload["run_id"];
  const rawWorkspaceIds = payload["workspace_ids"];
  if (rawWorkspaceIds !== undefined && !isStringArray(rawWorkspaceIds)) {
    return Result.err(
      new McpAuthenticationError({
        message: "Token has invalid workspace_ids claim",
      }),
    );
  }
  const rawMemberId = payload[MCP_MEMBER_ID_CLAIM];
  if (
    rawMemberId !== undefined &&
    (typeof rawMemberId !== "string" || rawMemberId.length === 0)
  ) {
    return Result.err(
      new McpAuthenticationError({
        message: "Token has invalid member_id claim",
      }),
    );
  }

  let credential: NonNullable<McpSession["credential"]>;
  if (rawPurpose === AGENT_RUN_TOKEN_PURPOSE) {
    if (typeof rawRunId !== "string" || rawRunId.length === 0) {
      return Result.err(
        new McpAuthenticationError({
          message: "Agent-run token missing run_id claim",
        }),
      );
    }
    if (rawWorkspaceIds === undefined) {
      return Result.err(
        new McpAuthenticationError({
          message: "Agent-run token missing workspace_ids claim",
        }),
      );
    }
    credential = {
      type: "agent_run",
      runId: rawRunId,
      place:
        payload[AGENT_RUN_PLACE_CLAIM] === AGENT_RUN_PLACE.sandbox
          ? AGENT_RUN_PLACE.sandbox
          : AGENT_RUN_PLACE.computer,
    };
  } else {
    if (rawRunId !== undefined) {
      return Result.err(
        new McpAuthenticationError({
          message: "Token run_id claim requires agent-run purpose",
        }),
      );
    }
    if (typeof rawClientId === "string" && rawClientId.length > 0) {
      if (!Number.isInteger(payload.iat) || payload.iat === undefined) {
        return Result.err(
          new McpAuthenticationError({ message: "Token missing iat claim" }),
        );
      }
      credential = {
        type: "oauth_client",
        clientId: rawClientId,
        ...(typeof payload[OAUTH_GRANT_ID_CLAIM] === "string"
          ? { grantId: payload[OAUTH_GRANT_ID_CLAIM] }
          : {}),
        ...(typeof payload["sid"] === "string" && payload["sid"].length > 0
          ? { grantSessionId: payload["sid"] }
          : {}),
        ...(typeof payload[AUTO_CONNECT_ISSUER_CLAIM] === "string" &&
        payload[AUTO_CONNECT_ISSUER_CLAIM].length > 0
          ? { autoConnectIssuerId: payload[AUTO_CONNECT_ISSUER_CLAIM] }
          : {}),
        issuedAt: payload.iat,
      };
    } else {
      credential = { type: "delegated_user" };
    }
  }

  return Result.ok({
    credential,
    userId,
    organizationId: rawOrganizationId,
    scopes,
    ...(rawWorkspaceIds === undefined ? {} : { workspaceIds: rawWorkspaceIds }),
    ...(rawMemberId === undefined ? {} : { memberId: rawMemberId }),
  });
};

/**
 * Classify a failure thrown while resolving the bearer token. A genuine token
 * rejection (bad claims from `extractMcpSession`, or an `UNAUTHORIZED` verifier
 * error) becomes an `McpAuthenticationError` (surfaces as 401). An
 * infrastructure fault becomes an `McpTokenVerificationError` (captured,
 * retryable 5xx) so a JWKS outage does not masquerade as an invalid token.
 */
export const classifyMcpTokenVerificationError = (
  error: unknown,
): McpAuthenticationError | McpTokenVerificationError => {
  if (error instanceof McpAuthenticationError) {
    return error;
  }
  // Already-classified faults are returned as-is so re-classification is
  // idempotent and never nests a verification error inside another one.
  if (error instanceof McpTokenVerificationError) {
    return error;
  }
  if (isTokenRejectionError(error)) {
    return new McpAuthenticationError({
      message: "Invalid or expired token",
      cause: error,
    });
  }
  return new McpTokenVerificationError({
    message: "Token verification is temporarily unavailable",
    cause: error,
  });
};

const OAUTH_REVOCATION_CLOCK_SKEW_SECONDS = 5;

export type { AdmittedMcpSession, AdmittedOAuthCredential };

type AdmitOAuthCredentialOptions = {
  scopes: readonly string[];
  credential: OAuthCredential;
  organizationId: string;
  userId: string;
  db?: Parameters<typeof readOAuthGrantAdmission>[0]["db"];
};

/**
 * Owner-level admission reads the deny-by-default OAuth control-plane rows.
 * Bind registration attribution in the same read to avoid a second lookup.
 */
export const admitOAuthCredential = async ({
  scopes,
  credential,
  organizationId,
  userId,
  db,
}: AdmitOAuthCredentialOptions): Promise<
  Result<AdmittedOAuthCredential, McpAuthenticationError>
> => {
  const match = await readOAuthGrantAdmission({
    accountGrant: scopes.some(isAccountScope),
    clientId: credential.clientId,
    organizationId,
    userId,
    grantId: credential.grantId,
    issuedAtCutoff: credential.issuedAt - OAUTH_REVOCATION_CLOCK_SKEW_SECONDS,
    db,
  });
  if (match?.reconnect) {
    return Result.err(
      new McpAuthenticationError({
        message: connectAgainMessage(),
        recovery: "reconnect",
      }),
    );
  }
  if ((match?.revokedAt ?? null) !== null) {
    return Result.err(
      new McpAuthenticationError({ message: "Invalid or expired token" }),
    );
  }
  return Result.ok({
    ...credential,
    [admittedOAuthCredential]: true,
    registrationId: match?.registrationId ?? null,
  });
};

/**
 * What a run's token is presented for. A `call` is new work, so a run told to
 * stop makes none. A `result` hands back what the run already made, which a
 * stopping run still does until its computer reports the end.
 */
export type RunTokenUse = "call" | "result";

const RUN_TOKEN_STANDINGS = {
  call: ["going"],
  result: ["going", "stopping"],
} as const satisfies Record<
  RunTokenUse,
  readonly Awaited<ReturnType<typeof readAgentRunStanding>>[]
>;

const RUN_ENDED_MESSAGE =
  "This run has ended or was told to stop, so nothing was done. Do not call again; the member can send a new message in the chat.";

type AdmitRunCredentialOptions = AdmitMcpSessionOptions & {
  credential: RunCredential;
  organizationId: string;
  userId: string;
};

/** A run's token is good while the run is open. */
const admitRunCredential = async ({
  credential,
  organizationId,
  userId,
  db,
  runTokenUse = "call",
}: AdmitRunCredentialOptions): Promise<
  Result<AdmittedRunCredential, McpRunEndedError>
> => {
  const admitted = { ...credential, [admittedRunCredential]: true as const };
  // The API ends a sandbox run with the turn it answers; it has no record.
  if (credential.place === AGENT_RUN_PLACE.sandbox) {
    return Result.ok(admitted);
  }
  const standing = await readAgentRunStanding({
    owner: brandActorSessionIdentity({ organizationId, userId }),
    runId: credential.runId,
    db,
  });
  return RUN_TOKEN_STANDINGS[runTokenUse].some((good) => good === standing)
    ? Result.ok(admitted)
    : Result.err(new McpRunEndedError({ message: RUN_ENDED_MESSAGE }));
};

/**
 * The credential of a run the server is about to start, for reading what the
 * run will be served. It comes from the server, never from a token.
 */
export const plannedRunCredential = (runId: string): AdmittedRunCredential => ({
  type: "agent_run",
  runId,
  place: AGENT_RUN_PLACE.computer,
  [admittedRunCredential]: true,
});

type AdmitMcpSessionOptions = {
  db?: Parameters<typeof readOAuthGrantAdmission>[0]["db"];
  /** `call` unless the route takes back what a run made. */
  runTokenUse?: RunTokenUse;
};

const tokenAdmissionUnavailable = (cause: unknown) =>
  new McpTokenVerificationError({
    message: "Token admission is temporarily unavailable",
    cause,
  });

export const admitMcpSession = async (
  { credential, ...session }: McpSession,
  options: AdmitMcpSessionOptions = {},
): Promise<
  Result<
    AdmittedMcpSession,
    McpAuthenticationError | McpRunEndedError | McpTokenVerificationError
  >
> => {
  const { organizationId, userId } = session;
  switch (credential?.type) {
    case "oauth_client": {
      const admitted = await Result.tryPromise({
        try: async () =>
          await admitOAuthCredential({
            scopes: session.scopes,
            credential,
            organizationId,
            userId,
            db: options.db,
          }),
        catch: tokenAdmissionUnavailable,
      });
      return admitted
        .andThen((admission) => admission)
        .map((value) => ({ ...session, credential: value }));
    }
    case "agent_run": {
      const admitted = await Result.tryPromise({
        try: async () =>
          await admitRunCredential({
            credential,
            organizationId,
            userId,
            ...options,
          }),
        catch: tokenAdmissionUnavailable,
      });
      return admitted
        .andThen((admission) => admission)
        .map((value) => ({ ...session, credential: value }));
    }
    case undefined:
      return Result.ok(session);
    case "delegated_user":
    case "machine_api_key":
    case "personal_api_key":
      return Result.ok({ ...session, credential });
    default:
      credential satisfies never;
      return panic("Unhandled MCP credential");
  }
};
