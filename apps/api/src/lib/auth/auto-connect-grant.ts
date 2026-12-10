import { APIError } from "@better-auth/core/error";
import type {
  OAuthExtensionGrantHandlerInput,
  OAuthProviderExtension,
  OAuthTokenResponse,
} from "@better-auth/oauth-provider";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { MCP_DEFAULT_RESOURCE_SCOPES } from "@stll/api-contract";
import {
  AUTO_CONNECT_ISSUER_ORIGINS,
  AUTO_CONNECT_MEMBER_REFUSAL,
  isAutoConnectIssuer,
} from "@stll/api-contract/auto-connect";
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
  readOrganizationTrustedIssuer,
  recordAutoConnectToken,
  resolveAutoConnectOrganizationMember,
} from "@/api/db/root";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { getAuthIssuerUrl } from "@/api/lib/auth/auth-paths";
import { checkConfiguredDemoAccountAccess } from "@/api/lib/auth/demo-account";
import { OAUTH_TOKEN_OBSERVATION } from "@/api/lib/auth/oauth-token-refusal";
import type { OAuthTokenRefusalReason } from "@/api/lib/auth/oauth-token-refusal";
import { admitAutoConnectGrant } from "@/api/lib/auth/organization-grant-guard";
import { checkConfiguredReviewAccountAccess } from "@/api/lib/auth/review-account";
import { REVIEW_ACCOUNT_OPERATION } from "@/api/lib/auth/review-account-policy";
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
 * The token is the same signed MCP token an interactive grant receives, and
 * membership is decided for it exactly as for one. The organization's SSO
 * and two-factor requirements are the exception: trusting the issuer is the
 * administrators' choice to let its members in without them, so this grant
 * records its admission (`admitAutoConnectGrant`) and the access token
 * claims skip those two rules for this grant alone, stamping the issuer on
 * the token so every request with it is decided against that trust again.
 * Whether the organization lets the member connect an AI assistant is not
 * waived: the claims refuse the token as they would any other grant's.
 *
 * Every other refusal is decided before anything is written: the
 * assertion, the client, the scopes, the resource, the `jti`, restricted
 * accounts and membership. Only then is an account created or a member
 * admitted. Signing the token refuses only a member the organization does
 * not let connect an AI assistant; one just admitted stays a member, like
 * one who joined any other way, until an administrator allows them.
 */

/** Claude signs its assertions with these only. */
const AUTO_CONNECT_ALGORITHMS = ["ES256", "RS256"] as const;

/** Claude's assertions are short-lived; a longer one is refused. */
const AUTO_CONNECT_ASSERTION_MAX_LIFETIME_SECONDS = 300;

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
  /** The trust row: the organization's trust in this issuer. */
  id: string;
  issuer: string;
  organizationId: SafeId<"organization">;
};

const autoConnectProfile = (): IdJagProfile<TrustedOrganizationIssuer> => ({
  // The issuer must still be one an organization may trust at all, and the
  // trust row is the one of the organization the assertion names; that
  // `aud_tenant` is compared again once the signature verifies.
  findTrustedIssuer: async (issuer, unverifiedClaims) => {
    const tenant = unverifiedClaims["aud_tenant"];
    if (!isAutoConnectIssuer(issuer) || typeof tenant !== "string") {
      return undefined;
    }
    const trusted = await readOrganizationTrustedIssuer({ issuer, tenant });
    return trusted === undefined ? undefined : { ...trusted, issuer };
  },
  keySource: {
    kind: "openid_configuration",
    jwksOrigins: AUTO_CONNECT_ISSUER_ORIGINS,
  },
  maxLifetimeSeconds: AUTO_CONNECT_ASSERTION_MAX_LIFETIME_SECONDS,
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
  [AUTO_CONNECT_MEMBER_REFUSAL.accountRestricted]:
    "This account cannot be connected through Claude. Sign in to stella directly instead.",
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
    error_description:
      "The requested scope exceeds what the assertion grants or the client is offered.",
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
  const path = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return `${protocol}//${host}${path}${search}`;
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
  asserted: string[] | undefined,
): string[] | undefined => {
  const requestedScopes = scopeList(requested);
  if (
    requestedScopes !== undefined &&
    asserted !== undefined &&
    !requestedScopes.every((scope) => asserted.includes(scope))
  ) {
    return refuseScope(ctx);
  }
  return requestedScopes ?? asserted;
};

/**
 * The scopes the token carries: the named ones the client is offered, or
 * every offered one when neither the request nor the assertion names any,
 * and then never beyond what the assertion grants when it names any. A
 * named scope the client is not offered is dropped; no grant here has a
 * person to consent, so the offered list never stands in for a request that
 * named scopes. The client's list is the one the scope policy decided when
 * it resolved the client. Never `offline_access`, so no refresh token is
 * issued. Empty: nothing the token could carry is named, offered and
 * granted, and the request is refused.
 */
const tokenScopes = ({
  named,
  asserted,
  clientScopes,
}: {
  named: string[] | undefined;
  asserted: string[] | undefined;
  clientScopes: readonly string[] | undefined;
}): string[] => {
  const offered = clientScopes ?? MCP_DEFAULT_RESOURCE_SCOPES;
  const candidates =
    named === undefined
      ? offered
      : named.filter((scope) => offered.includes(scope));
  return [
    ...new Set(
      candidates.filter(
        (scope) =>
          !REFUSED_SCOPES.has(scope) &&
          (asserted === undefined || asserted.includes(scope)),
      ),
    ),
  ];
};

/**
 * Accounts stella keeps to its own sign-in (the demo account, the review
 * account outside its own organization) are refused here, before any write,
 * by the same checks the token's claims make again.
 */
const accountRestricted = (
  email: NormalizedEmail,
  organizationId: SafeId<"organization">,
): boolean =>
  Result.isError(
    checkConfiguredDemoAccountAccess({ email, operation: "growth" }),
  ) ||
  Result.isError(
    checkConfiguredReviewAccountAccess({
      email,
      operation: REVIEW_ACCOUNT_OPERATION.session,
      organizationId,
    }),
  );

type AutoConnectGrantOptions = {
  /**
   * Create the account for an address on a verified domain that no account
   * holds yet, through the server-only creation endpoint, answering its id.
   */
  createAccount: (email: NormalizedEmail) => Promise<SafeId<"user">>;
};

/**
 * The scopes the assertion grants: `undefined` when it omits the claim, and
 * refused when the claim is present but names no scope.
 */
const scopeClaim = (
  ctx: OAuthExtensionGrantHandlerInput["ctx"],
  value: unknown,
): string[] | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const scopes = typeof value === "string" ? scopeList(value) : undefined;
  return scopes ?? refuseAssertion(ctx, "claim_invalid");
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
    const canonical = canonicalIdJagEmail(payload["email"]);
    if (canonical === null) {
      return refuseAssertion(ctx, "email_invalid");
    }
    // Claude may omit `email_verified`; present, it must say the address is
    // verified, or the address vouches for nobody.
    const emailVerified = payload["email_verified"];
    if (emailVerified !== undefined && typeof emailVerified !== "boolean") {
      return refuseAssertion(ctx, "claim_invalid");
    }
    if (emailVerified === false) {
      return refuseAssertion(ctx, "email_unverified");
    }
    const email = normalizeEmail(canonical);

    const asserted = scopeClaim(ctx, payload["scope"]);
    const named = namedScopes(ctx, scope, asserted);
    // The client authenticates the way it registered (Claude: a public
    // metadata-document client) and must be allowed this grant. A named
    // scope it is not offered is dropped below, not refused.
    const { clientId, client } = await provider.authenticateClient({
      requireCredentials: false,
    });
    const scopes = tokenScopes({
      named,
      asserted,
      clientScopes: client.scopes,
    });
    if (scopes.length === 0) {
      return refuseScope(ctx);
    }
    if (payload["client_id"] !== clientId) {
      return refuseAssertion(ctx, "client_id_mismatch");
    }
    const tokenResource = chooseResource(ctx, resource, payload["resource"]);

    const spent = await spendIdJagJti({
      issuer: trusted.issuer,
      jti,
      expiresAt,
    });
    if (Result.isError(spent)) {
      return refuseAssertion(ctx, spent.error.reason ?? "replayed");
    }

    if (accountRestricted(email, trusted.organizationId)) {
      return refuseMember(ctx, AUTO_CONNECT_MEMBER_REFUSAL.accountRestricted);
    }

    const request =
      ctx.request ?? panic("The token endpoint is reached over HTTP.");
    const auditAs = (userId: SafeId<"user">) =>
      createAuditRecorder({
        organizationId: trusted.organizationId,
        workspaceId: null,
        userId,
        request,
        server: null,
      });
    const outcome = await resolveAutoConnectOrganizationMember({
      organizationId: trusted.organizationId,
      email,
      issuer: trusted.issuer,
      createAccount,
      // Confirming the address through the user write runs the access
      // reset every other confirmation runs, first.
      confirmAddress: async (
        userId: SafeId<"user">,
        address: NormalizedEmail,
      ) => {
        await ctx.context.internalAdapter.updateUser(userId, {
          email: address,
          emailVerified: true,
        });
      },
      auditAs,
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

    // The organization's SSO and two-factor rules are not asked for this
    // token: trusting the issuer let its members in without them. Its AI
    // assistant policy still is, when the token is signed.
    admitAutoConnectGrant(ctx, {
      organizationId: trusted.organizationId,
      userId: outcome.userId,
      trustedIssuerId: trusted.id,
    });
    // A signed access token with no refresh token writes nothing, so one
    // never answered (its audit record failed) leaves no token behind.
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
      recordAuditEvent: auditAs(outcome.userId),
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
