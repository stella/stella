import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  AGENT_AUTH_CLAIM_GRANT_TYPE,
  JWT_BEARER_GRANT_TYPE,
} from "@/api/agent-auth/constants";
import { PRAGMA_NO_CACHE } from "@/api/http/cache";
import {
  exchangeAuthorizationCode,
  pollClaimGrant,
} from "@/api/lib/agent-auth";
import type {
  AgentTokenErrorCode,
  TokenResponseShape,
} from "@/api/lib/agent-auth";
import {
  loadIdJagExchangeContext,
  verifyServiceAssertion,
} from "@/api/lib/agent-auth-idjag";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import {
  ACCOUNT_ACCESS,
  createSafePublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { ORGANIZATION_GRANT_REFUSALS } from "@/api/lib/auth/organization-grant-guard";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { safePublicHandlerErrorResponseSchema } from "@/api/lib/search/public-error-response";

const agentTokenResponseSchema = v.object({
  access_token: v.pipe(v.string(), v.maxLength(16_384)),
  token_type: v.literal("Bearer"),
  expires_in: v.number(),
  scope: v.pipe(v.string(), v.maxLength(1024)),
});

const agentTokenErrorResponseSchema = v.object({
  ...safePublicHandlerErrorResponseSchema.entries,
  retryAfterMs: v.optional(v.number()),
  error: v.optional(v.pipe(v.string(), v.maxLength(128))),
});

/**
 * Profile-specific token exchange hosting two grants better-auth's closed
 * GrantType union cannot: the claim-grant poll (service_auth / anonymous
 * claim) and the RFC 7523 jwt-bearer grant (ID-JAG). The grant_type is a
 * closed union so an unsupported grant fails schema validation.
 */
const config = {
  effect: "write",
  contract: "patch",
  body: v.union([
    v.object({
      grant_type: v.literal(AGENT_AUTH_CLAIM_GRANT_TYPE),
      claim_token: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    }),
    v.object({
      grant_type: v.literal(JWT_BEARER_GRANT_TYPE),
      assertion: v.pipe(v.string(), v.minLength(1), v.maxLength(8192)),
    }),
  ]),
  response: {
    ...safePublicHandlerResponseSchemasWithStatusText(agentTokenResponseSchema),
    400: agentTokenErrorResponseSchema,
    403: agentTokenErrorResponseSchema,
  },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
  cache: { kind: "none" },
} satisfies PublicHandlerConfig;

const ERROR_STATUS_BY_CODE: Record<AgentTokenErrorCode, 400 | 403> = {
  authorization_pending: 400,
  slow_down: 400,
  expired_token: 400,
  access_denied: 403,
  invalid_grant: 400,
  token_mint_failed: 400,
  two_factor_setup_required: 403,
  ai_client_access_not_allowed: 403,
};

/**
 * The human-readable message: an organization refusal says what to do next
 * (set up two-factor, ask an owner or admin); every other code echoes
 * itself.
 */
const messageOf = (code: AgentTokenErrorCode): string => {
  switch (code) {
    case "two_factor_setup_required":
    case "ai_client_access_not_allowed":
      return ORGANIZATION_GRANT_REFUSALS[code];
    case "authorization_pending":
    case "slow_down":
    case "expired_token":
    case "access_denied":
    case "invalid_grant":
    case "token_mint_failed":
      return code;
    default:
      code satisfies never;
      return panic("Unhandled agent token error");
  }
};

const toHandlerError = (code: AgentTokenErrorCode): HandlerError =>
  // `error` carries the machine-readable OAuth error code agents branch on
  // (safeErrorBody surfaces it only from HandlerError.error); `message` is the
  // human-readable echo, or the next step of an organization refusal.
  new HandlerError({
    status: ERROR_STATUS_BY_CODE[code],
    error: code,
    message: messageOf(code),
  });

const toTokenResult = (
  result: Result<TokenResponseShape, { code: AgentTokenErrorCode }>,
): Result<TokenResponseShape, HandlerError> => {
  if (Result.isError(result)) {
    return Result.err(toHandlerError(result.error.code));
  }
  return Result.ok(result.value);
};

/**
 * RFC 7523 jwt-bearer exchange for an ID-JAG agent: verify our own
 * service-issued intermediate assertion, resolve its `sub` to the bound
 * registration, and exchange the one-shot authorization code for an
 * MCP-audience JWT. Gated by the same dark-launch flag as the identity
 * endpoint so the grant fails closed when the feature is off.
 */
const exchangeJwtBearer = async (
  assertion: string,
): Promise<Result<TokenResponseShape, HandlerError>> => {
  if (!isDeploymentFeatureEnabled("FEATURE_AGENT_ID_JAG")) {
    return Result.err(
      new HandlerError({
        status: 400,
        error: "invalid_grant",
        message: "invalid_grant",
      }),
    );
  }

  const subResult = await verifyServiceAssertion(assertion);
  if (Result.isError(subResult)) {
    return Result.err(toHandlerError(subResult.error.code));
  }

  const contextResult = await loadIdJagExchangeContext(subResult.value);
  if (Result.isError(contextResult)) {
    return Result.err(toHandlerError(contextResult.error.code));
  }

  const exchange = await exchangeAuthorizationCode({
    clientId: contextResult.value.clientId,
    clientSecret: contextResult.value.clientSecret,
    code: contextResult.value.authorizationCode,
    resourceMode: "default",
  });
  return toTokenResult(exchange);
};

const agentTokenHandler = createSafePublicHandler(
  config,
  async function* ({ body, set }) {
    set.headers["pragma"] = PRAGMA_NO_CACHE;

    const result =
      body.grant_type === JWT_BEARER_GRANT_TYPE
        ? await exchangeJwtBearer(body.assertion)
        : toTokenResult(await pollClaimGrant(body.claim_token));

    if (Result.isError(result)) {
      return Result.err(result.error);
    }

    const token = result.value;
    return Result.ok({
      access_token: token.access_token,
      token_type: token.token_type,
      expires_in: token.expires_in,
      scope: token.scope,
    });
  },
);

export default agentTokenHandler;
