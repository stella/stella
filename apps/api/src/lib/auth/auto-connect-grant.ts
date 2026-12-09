import { APIError } from "@better-auth/core/error";
import type {
  OAuthExtensionGrantHandlerInput,
  OAuthProviderExtension,
  OAuthTokenResponse,
} from "@better-auth/oauth-provider";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { MCP_DEFAULT_RESOURCE_SCOPES } from "@stll/api-contract";
import { AUTO_CONNECT_MEMBER_REFUSAL } from "@stll/api-contract/auto-connect";
import type { AutoConnectMemberRefusal } from "@stll/api-contract/auto-connect";

import { JWT_BEARER_GRANT_TYPE } from "@/api/agent-auth/constants";
import {
  canonicalIdJagEmail,
  spendIdJagJti,
  verifyIdJagAssertion,
} from "@/api/agent-auth/id-jag";
import type { IdJagProfile } from "@/api/agent-auth/id-jag";
import type { IdJagRefusalReason } from "@/api/agent-auth/id-jag-policy";
import {
  readTrustedIssuerOrganization,
  recordAutoConnectToken,
  resolveAutoConnectOrganizationMember,
} from "@/api/db/root";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { getAuthIssuerUrl } from "@/api/lib/auth/auth-paths";
import { offeredScopesRequested } from "@/api/lib/auth/oauth-registration-policy";
import { OAUTH_TOKEN_OBSERVATION } from "@/api/lib/auth/oauth-token-refusal";
import type { OAuthTokenRefusalReason } from "@/api/lib/auth/oauth-token-refusal";
import type { SafeId } from "@/api/lib/branded-types";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { getDefaultClientResourceIdentifiers } from "@/api/lib/oauth-resource-policy";
import { getMcpResourceUrl } from "@/api/mcp/constants";

/**
 * Claude auto-connect: the RFC 7523 JWT bearer grant at the token endpoint,
 * whose assertion is an identity assertion authorization grant (ID-JAG)
 * Claude issues for a member of a Claude organization. An administrator
 * binds that organization's issuer URL to one stella organization; the grant
 * then answers a short-lived MCP access token, and never a refresh token
 * (Claude asks again with a fresh assertion).
 *
 * The token is the same signed MCP token an interactive grant receives, so
 * every rule an interactive token passes (membership, the organization's
 * SSO and two-factor requirements) runs here too, in the provider's access
 * token claims: a grant with no browser session meets them only where the
 * organization does not require them.
 */

/** Claude signs its assertions with these only. */
const AUTO_CONNECT_ALGORITHMS = ["ES256", "RS256"] as const;

/** An assertion is a compact JWS; this bounds what is parsed at all. */
const ASSERTION_MAX_LENGTH = 8192;

const SCOPE_SEPARATOR = /\s+/u;

/** No refresh token: Claude obtains a fresh assertion instead. */
const REFUSED_SCOPES = new Set(["offline_access"]);

const requestSchema = v.looseObject({
  assertion: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(ASSERTION_MAX_LENGTH),
  ),
  scope: v.optional(v.pipe(v.string(), v.maxLength(2048))),
  resource: v.optional(
    v.union([
      v.pipe(v.string(), v.maxLength(2048)),
      v.pipe(v.array(v.pipe(v.string(), v.maxLength(2048))), v.maxLength(4)),
    ]),
  ),
});

type TrustedOrganizationIssuer = {
  issuer: string;
  organizationId: SafeId<"organization">;
};

const autoConnectProfile = (): IdJagProfile<TrustedOrganizationIssuer> => ({
  findTrustedIssuer: async (issuer) => {
    const organizationId = await readTrustedIssuerOrganization(issuer);
    return organizationId === undefined
      ? undefined
      : { issuer, organizationId };
  },
  keySource: "openid_configuration",
  algorithms: AUTO_CONNECT_ALGORITHMS,
  requiredClaims: ["email", "client_id", "aud_tenant"],
  audience: getAuthIssuerUrl(),
  singleAudience: true,
});

const observe = (
  ctx: OAuthExtensionGrantHandlerInput["ctx"],
  reason: OAuthTokenRefusalReason,
): void => {
  const observation: unknown = Reflect.get(
    ctx.context,
    OAUTH_TOKEN_OBSERVATION,
  );
  if (typeof observation === "object" && observation !== null) {
    Reflect.set(observation, "reason", reason);
  } else {
    Reflect.set(ctx.context, OAUTH_TOKEN_OBSERVATION, { reason });
  }
};

/**
 * One answer for every refused assertion, whichever check refused it, so
 * the response tells a forged signature from a wrong claim to nobody; the
 * server log records the precise reason.
 */
const refuseAssertion = (
  ctx: OAuthExtensionGrantHandlerInput["ctx"],
  reason: IdJagRefusalReason,
): never => {
  observe(ctx, `assertion_${reason}`);
  throw new APIError("BAD_REQUEST", {
    error: "invalid_grant",
    error_description: "The assertion is not valid for this server.",
  });
};

const MEMBER_REFUSAL_DESCRIPTION = {
  [AUTO_CONNECT_MEMBER_REFUSAL.emailOutsideVerifiedDomains]:
    "This email address is not on a domain your stella organization has verified. Ask an organization administrator to verify the domain in stella.",
  [AUTO_CONNECT_MEMBER_REFUSAL.inviteOnly]:
    "This person is not a member of the stella organization. Ask an organization administrator to invite them in stella.",
  [AUTO_CONNECT_MEMBER_REFUSAL.membershipPending]:
    "This person's request to join the stella organization is waiting for an administrator's approval in stella.",
} as const satisfies Record<AutoConnectMemberRefusal, string>;

const refuseMember = (
  ctx: OAuthExtensionGrantHandlerInput["ctx"],
  reason: AutoConnectMemberRefusal,
): never => {
  observe(ctx, `auto_connect_${reason}`);
  throw new APIError("BAD_REQUEST", {
    error: "access_denied",
    error_description: MEMBER_REFUSAL_DESCRIPTION[reason],
  });
};

const refuseTarget = (ctx: OAuthExtensionGrantHandlerInput["ctx"]): never => {
  observe(ctx, "resource_mismatch");
  throw new APIError("BAD_REQUEST", {
    error: "invalid_target",
    error_description: "The requested resource is not served here.",
  });
};

const refuseScope = (ctx: OAuthExtensionGrantHandlerInput["ctx"]): never => {
  observe(ctx, "scope_mismatch");
  throw new APIError("BAD_REQUEST", {
    error: "invalid_scope",
    error_description: "The requested scope exceeds what the assertion grants.",
  });
};

/**
 * A resource identifier compared the way URLs are: host case, a default
 * port and a trailing slash make no difference.
 */
const resourceKey = (value: string): string | undefined => {
  const parsed = Result.try(() => new URL(value));
  if (Result.isError(parsed) || parsed.value.hash !== "") {
    return undefined;
  }
  const { protocol, host, pathname, search } = parsed.value;
  return `${protocol}//${host}${pathname.replace(/\/+$/u, "")}${search}`;
};

/** The served MCP resource `value` names, spelled as the server spells it. */
const servedResource = (value: string): string | undefined => {
  const key = resourceKey(value);
  return key === undefined
    ? undefined
    : getDefaultClientResourceIdentifiers().find(
        (identifier) => resourceKey(identifier) === key,
      );
};

const scopeList = (value: string | undefined): string[] | undefined => {
  const scopes = value?.split(SCOPE_SEPARATOR).filter((scope) => scope !== "");
  return scopes === undefined || scopes.length === 0 ? undefined : scopes;
};

/**
 * The resource the token is for: the request's and the assertion's must
 * agree when both name one, and each must be an MCP resource stella serves.
 * Neither names one: the default MCP resource.
 */
const chooseResource = (
  ctx: OAuthExtensionGrantHandlerInput["ctx"],
  requested: string | string[] | undefined,
  asserted: unknown,
): string => {
  const requestedList = requested === undefined ? [] : [requested].flat();
  if (requestedList.length > 1) {
    return refuseTarget(ctx);
  }
  const fromRequest =
    requestedList.length === 1
      ? (servedResource(requestedList[0] ?? "") ?? refuseTarget(ctx))
      : undefined;
  if (asserted !== undefined && typeof asserted !== "string") {
    return refuseTarget(ctx);
  }
  const fromAssertion =
    asserted === undefined
      ? undefined
      : (servedResource(asserted) ?? refuseTarget(ctx));
  if (
    fromRequest !== undefined &&
    fromAssertion !== undefined &&
    fromRequest !== fromAssertion
  ) {
    return refuseTarget(ctx);
  }
  return fromRequest ?? fromAssertion ?? getMcpResourceUrl();
};

/**
 * The scopes named for the token: what the request asks for, within what
 * the assertion grants when it names any; `undefined` when neither names
 * any, and the client's own scopes stand in.
 */
const namedScopes = (
  ctx: OAuthExtensionGrantHandlerInput["ctx"],
  requested: string | undefined,
  asserted: unknown,
): string[] | undefined => {
  if (asserted !== undefined && typeof asserted !== "string") {
    return refuseAssertion(ctx, "claim_invalid");
  }
  const requestedScopes = scopeList(requested);
  const assertedScopes = scopeList(asserted);
  if (
    requestedScopes !== undefined &&
    assertedScopes !== undefined &&
    !requestedScopes.every((scope) => assertedScopes.includes(scope))
  ) {
    return refuseScope(ctx);
  }
  return requestedScopes ?? assertedScopes;
};

/**
 * The scopes the token carries: the named ones the client is offered, or
 * every offered one when none is, exactly as an interactive authorization
 * narrows its request. The client's list is the one the scope policy
 * decided when it resolved the client. Never `offline_access`, so no
 * refresh token is issued.
 */
const tokenScopes = (
  named: string[] | undefined,
  clientScopes: readonly string[] | undefined,
): string[] => [
  ...new Set(
    offeredScopesRequested(
      clientScopes ?? MCP_DEFAULT_RESOURCE_SCOPES,
      named,
    ).filter((scope) => !REFUSED_SCOPES.has(scope)),
  ),
];

type AutoConnectGrantOptions = {
  /**
   * Create the account for an address on a verified domain that no account
   * holds yet, through the server-only creation endpoint, answering its id.
   */
  createAccount: (email: NormalizedEmail) => Promise<SafeId<"user">>;
};

const handleJwtBearerGrant =
  ({ createAccount }: AutoConnectGrantOptions) =>
  async ({
    ctx,
    provider,
  }: OAuthExtensionGrantHandlerInput): Promise<OAuthTokenResponse> => {
    const body = v.safeParse(requestSchema, ctx.body);
    if (!body.success) {
      return refuseAssertion(ctx, "malformed");
    }
    const { assertion, scope, resource } = body.output;

    const verified = await verifyIdJagAssertion(
      assertion,
      autoConnectProfile(),
    );
    if (Result.isError(verified)) {
      return refuseAssertion(ctx, verified.error.reason ?? "malformed");
    }
    const { trusted, payload, jti, expiresAt } = verified.value;

    if (payload["aud_tenant"] !== trusted.organizationId) {
      return refuseAssertion(ctx, "tenant_mismatch");
    }
    const email = canonicalIdJagEmail(payload["email"]);
    if (email === null) {
      return refuseAssertion(ctx, "email_invalid");
    }

    const named = namedScopes(ctx, scope, payload["scope"]);
    // The client authenticates the way it registered (Claude: a public
    // metadata-document client) and must be allowed this grant. A named
    // scope it is not offered is dropped below, not refused.
    const { clientId, client } = await provider.authenticateClient({
      requireCredentials: false,
    });
    const scopes = tokenScopes(named, client.scopes);
    if (payload["client_id"] !== clientId) {
      return refuseAssertion(ctx, "client_id_mismatch");
    }
    const tokenResource = chooseResource(ctx, resource, payload["resource"]);

    const spent = await spendIdJagJti(jti, expiresAt);
    if (Result.isError(spent)) {
      return refuseAssertion(ctx, "replayed");
    }

    const outcome = await resolveAutoConnectOrganizationMember({
      organizationId: trusted.organizationId,
      email: normalizeEmail(email),
      createAccount,
    });
    if (outcome.status === "refused") {
      return refuseMember(ctx, outcome.reason);
    }

    const user = await ctx.context.internalAdapter.findUserById(outcome.userId);
    if (user === null) {
      observe(ctx, "user_unavailable");
      throw new APIError("BAD_REQUEST", {
        error: "access_denied",
        error_description: "The account for this email address is unavailable.",
      });
    }

    // A signed access token with no refresh token writes nothing, so one
    // refused below (by the organization's sign-in rules) or never answered
    // (its audit record failed) leaves nothing behind.
    const issued = await provider.issueTokens({
      client,
      scopes,
      user,
      referenceId: trusted.organizationId,
      resources: [tokenResource],
    });
    await recordAutoConnectToken({
      organizationId: trusted.organizationId,
      issuer: trusted.issuer,
      clientId,
      recordAuditEvent: createAuditRecorder({
        organizationId: trusted.organizationId,
        workspaceId: null,
        userId: outcome.userId,
        request:
          ctx.request ?? panic("The token endpoint is reached over HTTP."),
        server: null,
      }),
    });
    return issued;
  };

/** The JWT bearer grant, registered with the OAuth provider. */
export const createAutoConnectGrantExtension = (
  options: AutoConnectGrantOptions,
) =>
  ({
    grants: { [JWT_BEARER_GRANT_TYPE]: handleJwtBearerGrant(options) },
  }) satisfies OAuthProviderExtension;
