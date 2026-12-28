import { panic, Result } from "better-result";
import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";

import {
  sha256Base64Url as hashSha256Base64Url,
  sha256Hex as hashSha256Hex,
} from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import {
  AGENT_AUTH_ANONYMOUS_SCOPES,
  AGENT_AUTH_CEREMONY_TTL_SECONDS,
  AGENT_AUTH_POLL_INTERVAL_SECONDS,
  AGENT_AUTH_SERVICE_SCOPES,
  generateUserCode,
} from "@/api/agent-auth/constants";
import type {
  AgentRegistrationStatus,
  AgentRegistrationType,
} from "@/api/agent-auth/constants";
import { readStoredAgentClientCredential } from "@/api/agent-auth/credential-storage";
import { prepareAgentClientCredential } from "@/api/agent-auth/credentials";
import { agentRegistration } from "@/api/db/agent-auth-schema";
import {
  oauthClient,
  oauthClientResource,
  oauthResource,
  session,
} from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { env } from "@/api/env";
import { getAuth } from "@/api/lib/auth";
import { sessionCookieName } from "@/api/lib/auth/auth-cookie-name";
import {
  getAgentRedirectUri,
  getAuthEndpointUrl,
} from "@/api/lib/auth/auth-paths";
import { organizationGrantRefusalOf } from "@/api/lib/auth/organization-grant-guard";
import type { OrganizationGrantRefusal } from "@/api/lib/auth/organization-grant-guard";
import { reserveRegistration } from "@/api/lib/auth/registration-budget";
import { signBetterAuthSessionCookie } from "@/api/lib/auth/signing-keys";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { readAccountEmail } from "@/api/lib/db/account-row";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { getBetterAuthOAuthResources } from "@/api/lib/oauth-resource-policy";
import { requireSessionCredentialIssuer } from "@/api/lib/synthetic-principal/credential-policy";
import { getMcpResourceUrl } from "@/api/mcp/constants";
import type { McpMode } from "@/api/mcp/constants";

/**
 * The OAuth redirect URI bound to every agent client. It is never
 * navigated to: the authorization code is read server-side from the
 * authorize response and handed back to the agent through our own
 * `/agent/token` endpoint, never to a browser. It only has to satisfy
 * better-auth's exact redirect-uri match at authorize and token time, so
 * it points at an internal, handler-less path under our own origin.
 */
const AGENT_REDIRECT_URI = getAgentRedirectUri();

/** How long an unconsumed claim token / registration row stays valid. */
const REGISTRATION_TTL_MS = AGENT_AUTH_CEREMONY_TTL_SECONDS * 1000;

/** better-auth stores confidential client secrets as unpadded SHA-256 base64url. */
const hashClientSecret = (secret: string): string =>
  hashSha256Base64Url(secret);

export const generateOpaqueToken = (): string =>
  Bun.randomUUIDv7().replaceAll("-", "") +
  Bun.randomUUIDv7().replaceAll("-", "");

export const hashClaimToken = (token: string): string => hashSha256Hex(token);

const getResourceModeForType = (
  registrationType: AgentRegistrationType,
): McpMode => (registrationType === "anonymous" ? "anonymized" : "default");

type OAuth2TokenBody = Record<string, string>;

type OAuth2TokenApi = {
  oauth2Token: (args: { body: OAuth2TokenBody }) => Promise<unknown>;
};

const hasOAuth2Token = (api: object): api is OAuth2TokenApi =>
  "oauth2Token" in api && typeof api.oauth2Token === "function";

/**
 * better-auth's oauthProvider registers /oauth2/token at runtime, but its
 * plugin endpoints are not surfaced on the inferred `api` type. Reach it
 * through a structural guard (mirrors `hasOAuthServerConfig` in
 * handlers/auth/metadata.ts) so call sites stay cast-free.
 */
const callOauth2Token = async (body: OAuth2TokenBody): Promise<unknown> => {
  const { api } = getAuth();
  if (!hasOAuth2Token(api)) {
    panic("OAuth2 token endpoint is unavailable");
  }
  return await api.oauth2Token({ body });
};

type AgentClientCredentials = { clientId: string; clientSecret: string };

/**
 * Insert a confidential, first-party agent OAuth client. PKCE is forced
 * on for public clients, so the agent client instead holds a secret that
 * never leaves the server: we exchange the authorization code on the
 * agent's behalf at `/agent/token`. `skipConsent` lets the server-side
 * authorize issue a code without a consent page.
 */
export const createAgentOAuthClient = async ({
  registrationType,
  registrationId,
  scopes,
  grantTypes,
}: {
  registrationType: AgentRegistrationType;
  registrationId: string;
  scopes: readonly string[];
  grantTypes: readonly string[];
}): Promise<Result<AgentClientCredentials, HandlerError>> => {
  const admission = await reserveRegistration({
    kind: "agent",
    limit: env.AGENT_REGISTRATION_DAILY_LIMIT,
    now: new Date(),
    execute: async (query) => await rootDb.execute(query),
  });
  if (Result.isError(admission)) {
    return Result.err(admission.error);
  }
  const clientId = Bun.randomUUIDv7().replaceAll("-", "");
  const clientSecret = generateOpaqueToken();
  const resourceId = getMcpResourceUrl(
    getResourceModeForType(registrationType),
  );
  const resourcePolicy = getBetterAuthOAuthResources().find(
    ({ identifier }) => identifier === resourceId,
  );
  if (!resourcePolicy) {
    panic("Agent OAuth resource is absent from the Better Auth policy");
  }

  await rootDb.transaction(async (transaction) => {
    const resource = (
      await transaction
        .select({ identifier: oauthResource.identifier })
        .from(oauthResource)
        .where(eq(oauthResource.identifier, resourcePolicy.identifier))
        .limit(1)
    ).at(0);
    if (!resource) {
      panic("Agent OAuth resource is absent from the migrated auth schema");
    }
    await transaction.insert(oauthClient).values({
      registrationOrigin: "agent",
      id: createSafeId<"mcpOAuthClient">(),
      applicationType: "web",
      clientId,
      clientSecret: hashClientSecret(clientSecret),
      clientCredentialsScopes: grantTypes.includes("client_credentials")
        ? [...scopes]
        : [],
      public: false,
      skipConsent: true,
      requirePKCE: false,
      type: "web",
      name: "stella agent",
      scopes: [...scopes],
      redirectUris: [AGENT_REDIRECT_URI],
      grantTypes: [...grantTypes],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "client_secret_post",
      metadata: {
        agent: true,
        identityType: registrationType,
        registrationId,
      },
    });
    await transaction.insert(oauthClientResource).values({
      id: Bun.randomUUIDv7(),
      clientId,
      resourceId,
    });
  });

  return Result.ok({ clientId, clientSecret });
};

export type TokenResponseShape = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
};

const isTokenResponse = (value: unknown): value is TokenResponseShape => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    "access_token" in value &&
    typeof value.access_token === "string" &&
    "expires_in" in value &&
    typeof value.expires_in === "number" &&
    "scope" in value &&
    typeof value.scope === "string"
  );
};

const reshapeTokenResponse = (
  value: TokenResponseShape,
): TokenResponseShape => ({
  access_token: value.access_token,
  token_type: "Bearer",
  expires_in: value.expires_in,
  scope: value.scope,
});

export type AgentTokenErrorCode =
  | "authorization_pending"
  | "slow_down"
  | "expired_token"
  | "access_denied"
  | "invalid_grant"
  | "token_mint_failed"
  // The organization refused the agent's member: its two-factor
  // requirement, or its AI assistant policy. Each names the next step.
  | OrganizationGrantRefusal;

export class AgentTokenError extends Error {
  readonly code: AgentTokenErrorCode;
  constructor(code: AgentTokenErrorCode) {
    super(code);
    this.code = code;
    this.name = "AgentTokenError";
  }
}

/**
 * The agent's answer to a code exchange at the token endpoint. An
 * organization refusal (two-factor, AI assistant policy) names itself, and
 * the handler its next step; any other failure is a mint failure.
 */
const agentTokenResultOf = (
  result: Result<unknown, { cause: unknown }>,
): Result<TokenResponseShape, AgentTokenError> => {
  if (Result.isError(result)) {
    return Result.err(
      new AgentTokenError(
        organizationGrantRefusalOf(result.error.cause) ?? "token_mint_failed",
      ),
    );
  }
  if (!isTokenResponse(result.value)) {
    return Result.err(new AgentTokenError("token_mint_failed"));
  }
  return Result.ok(reshapeTokenResponse(result.value));
};

/**
 * Exchange a stored authorization code for an MCP-audience JWT using the
 * agent client's confidential credentials. Shared by the claim-grant poll
 * and the ID-JAG jwt-bearer grant: both already hold a one-shot code on
 * the registration row. The resource is always the default MCP audience
 * (ID-JAG agents act as a real org member).
 */
export const exchangeAuthorizationCode = async ({
  clientId,
  clientSecret,
  code,
  resourceMode,
}: {
  clientId: string;
  clientSecret: string;
  code: string;
  resourceMode: McpMode;
}): Promise<Result<TokenResponseShape, AgentTokenError>> => {
  const result = await Result.tryPromise(
    async () =>
      await callOauth2Token({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: AGENT_REDIRECT_URI,
        resource: getMcpResourceUrl(resourceMode),
      }),
  );

  return agentTokenResultOf(result);
};

/**
 * Mint an audience-bound JWT for an anonymous agent via the
 * client_credentials grant. The token carries anonymized scopes and the
 * anonymized resource audience and an OAuth-client `sub`, but no `org_id`
 * (anonymous agents have no user or org principal). It cannot widen to default scopes — the
 * client's scope allow-list rejects them — and so cannot reach the
 * member-scoped MCP surface until the agent is later claimed.
 */
const mintAnonymousToken = async (
  credentials: AgentClientCredentials,
): Promise<Result<TokenResponseShape, AgentTokenError>> => {
  const resource = getMcpResourceUrl("anonymized");
  const result = await Result.tryPromise(
    async () =>
      await callOauth2Token({
        grant_type: "client_credentials",
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        scope: AGENT_AUTH_ANONYMOUS_SCOPES.join(" "),
        resource,
      }),
  );

  if (Result.isError(result)) {
    return Result.err(new AgentTokenError("token_mint_failed"));
  }
  if (!isTokenResponse(result.value)) {
    return Result.err(new AgentTokenError("token_mint_failed"));
  }
  return Result.ok(reshapeTokenResponse(result.value));
};

export type ServiceAuthCeremony = {
  registrationId: string;
  registrationType: "service_auth";
  userCode: string;
  claimToken: string;
  expiresIn: number;
  interval: number;
};

export type AnonymousRegistrationResult = {
  registrationId: string;
  registrationType: "anonymous";
  claimToken: string;
  token: TokenResponseShape;
};

/**
 * Start a service_auth ceremony: create the agent client + registration
 * row and return the RFC 8628-style device-claim parameters. The same
 * shape is returned whether or not `loginHint` maps to a real user, so a
 * caller cannot probe for account existence.
 */
export const startServiceAuthRegistration = async (
  loginHint: string,
): Promise<Result<ServiceAuthCeremony, HandlerError>> => {
  const registrationId = createSafeId<"mcpOAuthClient">();
  const claimToken = generateOpaqueToken();
  const userCode = generateUserCode();
  const clientResult = await createAgentOAuthClient({
    registrationType: "service_auth",
    registrationId,
    scopes: AGENT_AUTH_SERVICE_SCOPES,
    grantTypes: ["authorization_code"],
  });
  if (Result.isError(clientResult)) {
    return Result.err(clientResult.error);
  }
  const credentials = clientResult.value;
  const storedCredential = await prepareAgentClientCredential(
    credentials.clientSecret,
  );
  if (Result.isError(storedCredential)) {
    return Result.err(storedCredential.error);
  }

  const expiresAt = new Date(
    Temporal.Now.instant().epochMilliseconds + REGISTRATION_TTL_MS,
  );

  await rootDb.insert(agentRegistration).values({
    id: registrationId,
    registrationType: "service_auth",
    status: "pending",
    userCode,
    claimTokenHash: hashClaimToken(claimToken),
    clientId: credentials.clientId,
    clientSecretSink: storedCredential.value,
    loginHint,
    grantedScopes: [...AGENT_AUTH_SERVICE_SCOPES],
    pollIntervalSeconds: AGENT_AUTH_POLL_INTERVAL_SECONDS,
    expiresAt,
  });

  return Result.ok({
    registrationId,
    registrationType: "service_auth",
    userCode,
    claimToken,
    expiresIn: AGENT_AUTH_CEREMONY_TTL_SECONDS,
    interval: AGENT_AUTH_POLL_INTERVAL_SECONDS,
  });
};

/**
 * Register an anonymous agent: mint a reduced-scope token immediately
 * and persist a claimable registration so a user can upgrade it later.
 */
export const startAnonymousRegistration = async (): Promise<
  Result<AnonymousRegistrationResult, AgentTokenError | HandlerError>
> => {
  const registrationId = createSafeId<"mcpOAuthClient">();
  const claimToken = generateOpaqueToken();
  const clientResult = await createAgentOAuthClient({
    registrationType: "anonymous",
    registrationId,
    scopes: AGENT_AUTH_ANONYMOUS_SCOPES,
    grantTypes: ["client_credentials"],
  });
  if (Result.isError(clientResult)) {
    return Result.err(clientResult.error);
  }
  const credentials = clientResult.value;

  const tokenResult = await mintAnonymousToken(credentials);
  if (Result.isError(tokenResult)) {
    return Result.err(tokenResult.error);
  }

  const storedCredential = await prepareAgentClientCredential(
    credentials.clientSecret,
  );
  if (Result.isError(storedCredential)) {
    return Result.err(storedCredential.error);
  }

  const expiresAt = new Date(
    Temporal.Now.instant().epochMilliseconds + REGISTRATION_TTL_MS,
  );
  await rootDb.insert(agentRegistration).values({
    id: registrationId,
    registrationType: "anonymous",
    status: "pending",
    claimTokenHash: hashClaimToken(claimToken),
    clientId: credentials.clientId,
    clientSecretSink: storedCredential.value,
    grantedScopes: [...AGENT_AUTH_ANONYMOUS_SCOPES],
    pollIntervalSeconds: AGENT_AUTH_POLL_INTERVAL_SECONDS,
    expiresAt,
  });

  return Result.ok({
    registrationId,
    registrationType: "anonymous",
    claimToken,
    token: tokenResult.value,
  });
};

export type ConfirmRegistrationResult =
  | { status: "confirmed"; registrationId: string }
  | { status: "not_found" }
  | { status: "expired" };

type FindConfirmedRegistrationOptions = {
  userCode: string;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
};

/**
 * The outcome of a confirm that finds nothing pending: the same person
 * repeating it in the same organization learns that it is done, until the
 * request expires. Anybody else gets the answer of an unknown code.
 */
const findConfirmedRegistration = async ({
  userCode,
  userId,
  organizationId,
}: FindConfirmedRegistrationOptions): Promise<ConfirmRegistrationResult> => {
  const [confirmed] = await rootDb
    .select({ id: agentRegistration.id })
    .from(agentRegistration)
    .where(
      and(
        eq(agentRegistration.userCode, userCode),
        eq(agentRegistration.status, "claimed"),
        eq(agentRegistration.boundUserId, userId),
        eq(agentRegistration.boundOrganizationId, organizationId),
        gt(agentRegistration.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return confirmed === undefined
    ? { status: "not_found" }
    : { status: "confirmed", registrationId: confirmed.id };
};

/**
 * Bind a pending service_auth registration to the confirming human and
 * their active org, then drive better-auth's authorize endpoint with the
 * human's session to obtain an authorization code. The code's
 * `referenceId` becomes the org_id claim on the minted token. Persisting
 * the code flips the registration to `claimed`.
 */
export const confirmServiceAuthRegistration = async ({
  userCode,
  userId,
  organizationId,
  sessionCookieHeader,
}: {
  userCode: string;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  sessionCookieHeader: string;
}): Promise<ConfirmRegistrationResult> => {
  const rows = await rootDb
    .select({
      id: agentRegistration.id,
      registrationType: agentRegistration.registrationType,
      clientId: agentRegistration.clientId,
      grantedScopes: agentRegistration.grantedScopes,
      expiresAt: agentRegistration.expiresAt,
      loginHint: agentRegistration.loginHint,
    })
    .from(agentRegistration)
    .where(
      and(
        eq(agentRegistration.userCode, userCode),
        eq(agentRegistration.status, "pending"),
      ),
    )
    .limit(1);

  const registration = rows.at(0);
  if (!registration) {
    return await findConfirmedRegistration({
      userCode,
      userId,
      organizationId,
    });
  }
  if (registration.expiresAt < new Date()) {
    await rootDb
      .update(agentRegistration)
      .set({ status: "expired" })
      .where(eq(agentRegistration.id, registration.id));
    return { status: "expired" };
  }

  // Every claimable registration carries the email hint the agent supplied
  // (service_auth `login_hint`, or the email an anonymous claim was upgraded
  // with), and only the human who owns that email may bind it: a forwarded
  // user_code must not let a different signed-in member claim the agent for
  // their own account. The column is nullable for rows written before the
  // hint became mandatory, so an absent hint fails closed rather than
  // skipping the check. A mismatch returns the same not_found a wrong code
  // would, so a claimer cannot probe which email a code belongs to.
  if (!registration.loginHint) {
    return { status: "not_found" };
  }
  const emailMatches = await confirmerEmailMatchesHint(
    userId,
    registration.loginHint,
  );
  if (!emailMatches) {
    return { status: "not_found" };
  }

  const codeResult = await issueAuthorizationCode({
    clientId: registration.clientId,
    registrationType: toRegistrationType(registration.registrationType),
    scopes: registration.grantedScopes,
    sessionCookieHeader,
  });
  if (Result.isError(codeResult)) {
    return { status: "not_found" };
  }

  // Flip pending -> claimed conditionally so two humans racing the same
  // user_code cannot both bind the agent: only the row still `pending` is
  // updated, and the loser (0 rows) binds nothing. This keeps the
  // stored bound user + authorization code consistent with any durable
  // (iss, sub) delegation the confirm handler writes for the same winner.
  const claimed = await rootDb
    .update(agentRegistration)
    .set({
      status: "claimed",
      boundUserId: userId,
      boundOrganizationId: organizationId,
      authorizationCode: codeResult.value,
    })
    .where(
      and(
        eq(agentRegistration.id, registration.id),
        eq(agentRegistration.status, "pending"),
      ),
    )
    .returning({ id: agentRegistration.id });
  if (claimed.length === 0) {
    return await findConfirmedRegistration({
      userCode,
      userId,
      organizationId,
    });
  }

  return { status: "confirmed", registrationId: registration.id };
};

/**
 * Whether the confirming human's account email equals the agent-supplied hint
 * (case-insensitive). Used to gate binding to the hinted identity only.
 */
const confirmerEmailMatchesHint = async (
  userId: SafeId<"user">,
  loginHint: string,
): Promise<boolean> => {
  const email = await readAccountEmail(userId);
  return (
    email !== undefined && normalizeEmail(email) === normalizeEmail(loginHint)
  );
};

export class AuthorizeCodeError extends Error {
  override name = "AuthorizeCodeError";
}

const getSessionCookieName = sessionCookieName;

/** How long an internally-minted agent session row stays valid. */
const INTERNAL_SESSION_TTL_MS = 15 * 60 * 1000;

/**
 * Mint a short-lived server-side session for a resolved user + org and
 * return a `cookie` header better-auth will accept. Reuses the same
 * `{token}.{hmac}` scheme as the synthetic-monitor session: the
 * signature is HMAC-SHA256(token) base64-encoded, matching better-call's
 * cookie verification. Used by the ID-JAG path, which has a resolved
 * principal but no live browser session to drive the authorize flow.
 */
export const mintInternalSessionCookieHeader = async ({
  userId,
  organizationId,
}: {
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
}): Promise<string> => {
  requireSessionCredentialIssuer("agentDelegation", { userId, organizationId });
  const now = new Date();
  const token = `${Bun.randomUUIDv7()}${Bun.randomUUIDv7()}`.replaceAll(
    "-",
    "",
  );
  await rootDb.insert(session).values({
    id: `agent-idjag-${token}`,
    token,
    refreshMode: "fixed",
    userId,
    activeOrganizationId: organizationId,
    expiresAt: new Date(now.getTime() + INTERNAL_SESSION_TTL_MS),
    createdAt: now,
    updatedAt: now,
    ipAddress: "agent-idjag",
    userAgent: "stella-agent-auth/id-jag",
  });

  return `${getSessionCookieName()}=${signBetterAuthSessionCookie(token)}`;
};

/**
 * Drive the real `/oauth2/authorize` endpoint through the auth handler
 * (so `ctx.request` and the session cookie are present) and read the
 * authorization code from the redirect response. `accept: application/json`
 * makes better-auth return the redirect target as JSON instead of a 302.
 */
export const issueAuthorizationCode = async ({
  clientId,
  registrationType,
  scopes,
  sessionCookieHeader,
}: {
  clientId: string;
  registrationType: AgentRegistrationType;
  scopes: readonly string[];
  sessionCookieHeader: string;
}): Promise<Result<string, AuthorizeCodeError>> => {
  const authorizeUrl = new URL(getAuthEndpointUrl("oauth2/authorize"));
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", AGENT_REDIRECT_URI);
  authorizeUrl.searchParams.set("scope", scopes.join(" "));
  authorizeUrl.searchParams.set(
    "resource",
    getMcpResourceUrl(getResourceModeForType(registrationType)),
  );

  const responseResult = await Result.tryPromise(
    async () =>
      await getAuth().handler(
        new Request(authorizeUrl.toString(), {
          method: "GET",
          headers: {
            cookie: sessionCookieHeader,
            accept: "application/json",
          },
        }),
      ),
  );
  if (Result.isError(responseResult)) {
    return Result.err(new AuthorizeCodeError());
  }

  // Only parse a JSON body (the accept: application/json authorize response);
  // a plain 302 has a non-JSON body whose parse would throw needlessly.
  const contentType = responseResult.value.headers.get("content-type") ?? "";
  const bodyResult = contentType.includes("application/json")
    ? await Result.tryPromise(
        async (): Promise<unknown> => await responseResult.value.json(),
      )
    : Result.ok(null);
  const locationHeader = responseResult.value.headers.get("location");
  const redirectTarget = resolveRedirectTarget(
    Result.isOk(bodyResult) ? bodyResult.value : null,
    locationHeader,
  );
  if (!redirectTarget) {
    return Result.err(new AuthorizeCodeError());
  }

  const targetUrlResult = Result.try(() => new URL(redirectTarget));
  if (Result.isError(targetUrlResult)) {
    return Result.err(new AuthorizeCodeError());
  }
  const code = targetUrlResult.value.searchParams.get("code");
  if (!code) {
    return Result.err(new AuthorizeCodeError());
  }
  return Result.ok(code);
};

const hasStringUrl = (value: unknown): value is { url: string } =>
  typeof value === "object" &&
  value !== null &&
  "url" in value &&
  typeof value.url === "string";

const resolveRedirectTarget = (
  body: unknown,
  locationHeader: string | null,
): string | null => {
  if (hasStringUrl(body)) {
    return body.url;
  }
  return locationHeader;
};

type PendingPollRow = {
  id: string;
  registrationType: string;
  status: AgentRegistrationStatus;
  clientId: string;
  clientSecretSink: string;
  authorizationCode: string | null;
  expiresAt: Date;
  pollIntervalSeconds: number;
};

/**
 * Process one claim-grant poll. Maps registration state to the RFC
 * 8628 error vocabulary, enforces the poll interval server-side, and on
 * a claimed registration exchanges the stored code one-shot for the
 * agent's scoped access token.
 */
export const pollClaimGrant = async (
  claimToken: string,
): Promise<Result<TokenResponseShape, AgentTokenError>> => {
  const tokenHash = hashClaimToken(claimToken);
  const rows = await rootDb
    .select({
      id: agentRegistration.id,
      registrationType: agentRegistration.registrationType,
      status: agentRegistration.status,
      clientId: agentRegistration.clientId,
      clientSecretSink: agentRegistration.clientSecretSink,
      authorizationCode: agentRegistration.authorizationCode,
      expiresAt: agentRegistration.expiresAt,
      pollIntervalSeconds: agentRegistration.pollIntervalSeconds,
    })
    .from(agentRegistration)
    .where(eq(agentRegistration.claimTokenHash, tokenHash))
    .limit(1);

  const registration = narrowPollRow(rows.at(0));
  if (!registration) {
    return Result.err(new AgentTokenError("invalid_grant"));
  }

  const now = new Date();
  if (registration.status === "denied") {
    return Result.err(new AgentTokenError("access_denied"));
  }
  if (registration.status === "expired" || registration.expiresAt < now) {
    if (registration.status !== "expired") {
      await rootDb
        .update(agentRegistration)
        .set({ status: "expired" })
        .where(eq(agentRegistration.id, registration.id));
    }
    return Result.err(new AgentTokenError("expired_token"));
  }

  // The interval is checked in the update that records the poll, so of
  // concurrent polls with the same claim token exactly one is admitted.
  const pollCutoff = new Date(
    now.getTime() - registration.pollIntervalSeconds * 1000,
  );
  const polled = await rootDb
    .update(agentRegistration)
    .set({ lastPolledAt: now })
    .where(
      and(
        eq(agentRegistration.id, registration.id),
        or(
          isNull(agentRegistration.lastPolledAt),
          lte(
            agentRegistration.lastPolledAt,
            sql`${pollCutoff.toISOString()}::timestamptz`,
          ),
        ),
      ),
    )
    .returning({ id: agentRegistration.id });
  if (polled.length === 0) {
    return Result.err(new AgentTokenError("slow_down"));
  }

  if (registration.status === "pending" || !registration.authorizationCode) {
    return Result.err(new AgentTokenError("authorization_pending"));
  }

  return await exchangeClaimedCode(registration);
};

const narrowPollRow = (
  row:
    | {
        id: string;
        registrationType: string;
        status: string;
        clientId: string;
        clientSecretSink: string;
        authorizationCode: string | null;
        expiresAt: Date;
        pollIntervalSeconds: number;
      }
    | undefined,
): PendingPollRow | undefined => {
  if (!row) {
    return undefined;
  }
  if (!isRegistrationStatus(row.status)) {
    return undefined;
  }
  return { ...row, status: row.status };
};

const isRegistrationStatus = (
  value: string,
): value is AgentRegistrationStatus =>
  value === "pending" ||
  value === "claimed" ||
  value === "denied" ||
  value === "expired";

type RegistrationCredential = {
  id: string;
  clientId: string;
  clientSecretSink: string;
};

export const readRegistrationClientCredential = async (
  registration: RegistrationCredential,
): Promise<Result<string, HandlerError>> =>
  await rootDb.transaction(
    async (tx) => await readStoredAgentClientCredential(tx, registration),
  );

/**
 * Exchange the stored authorization code for a JWT bound to the MCP
 * resource (so it verifies via apps/api/src/mcp/auth.ts) and consume the
 * code one-shot: the registration row is cleared of the code regardless
 * of exchange outcome so a leaked claim token cannot replay it.
 */
const exchangeClaimedCode = async (
  registration: PendingPollRow,
): Promise<Result<TokenResponseShape, AgentTokenError>> => {
  const code = registration.authorizationCode;
  if (!code) {
    return Result.err(new AgentTokenError("invalid_grant"));
  }

  // Clear the code only while it still holds the value read above, so of
  // concurrent polls exactly one exchanges it.
  const consumed = await rootDb
    .update(agentRegistration)
    .set({ authorizationCode: null })
    .where(
      and(
        eq(agentRegistration.id, registration.id),
        eq(agentRegistration.authorizationCode, code),
      ),
    )
    .returning({ id: agentRegistration.id });
  if (consumed.length === 0) {
    return Result.err(new AgentTokenError("invalid_grant"));
  }

  const resource = getMcpResourceUrl(
    getResourceModeForType(toRegistrationType(registration.registrationType)),
  );
  const clientSecret = await readRegistrationClientCredential(registration);
  if (Result.isError(clientSecret)) {
    return Result.err(new AgentTokenError("token_mint_failed"));
  }
  const result = await Result.tryPromise(
    async () =>
      await callOauth2Token({
        grant_type: "authorization_code",
        client_id: registration.clientId,
        client_secret: clientSecret.value,
        code,
        redirect_uri: AGENT_REDIRECT_URI,
        resource,
      }),
  );

  return agentTokenResultOf(result);
};

const toRegistrationType = (value: string): AgentRegistrationType => {
  switch (value) {
    case "anonymous":
    case "identity_assertion":
    case "service_auth":
      return value;
    default:
      return panic("Stored agent registration has an unknown identity type");
  }
};

/**
 * Start an email-bound claim ceremony for an already-issued anonymous
 * registration. Promotes the anonymous registration to a service_auth
 * ceremony: a fresh user_code + claim token a user completes by signing
 * in. Identical response whether or not `email` resolves to a user.
 */
export const startAnonymousUpgrade = async ({
  claimToken,
  email,
}: {
  claimToken: string;
  email: NormalizedEmail;
}): Promise<Result<ServiceAuthCeremony, AgentTokenError | HandlerError>> => {
  const tokenHash = hashClaimToken(claimToken);
  const rows = await rootDb
    .select({
      id: agentRegistration.id,
      registrationType: agentRegistration.registrationType,
      status: agentRegistration.status,
      expiresAt: agentRegistration.expiresAt,
    })
    .from(agentRegistration)
    .where(eq(agentRegistration.claimTokenHash, tokenHash))
    .limit(1);

  const registration = rows.at(0);
  if (
    !registration ||
    registration.registrationType !== "anonymous" ||
    registration.status !== "pending" ||
    registration.expiresAt < new Date()
  ) {
    return Result.err(new AgentTokenError("invalid_grant"));
  }

  // The original anonymous client only holds client_credentials; a claim
  // needs an authorization_code client. Issue a fresh service_auth
  // ceremony and bind the new claim token, leaving the anonymous row's
  // existing token valid until the user completes the upgrade.
  const newClaimToken = generateOpaqueToken();
  const userCode = generateUserCode();
  const clientResult = await createAgentOAuthClient({
    registrationType: "service_auth",
    registrationId: registration.id,
    scopes: AGENT_AUTH_SERVICE_SCOPES,
    grantTypes: ["authorization_code"],
  });
  if (Result.isError(clientResult)) {
    return Result.err(clientResult.error);
  }
  const credentials = clientResult.value;
  const storedCredential = await prepareAgentClientCredential(
    credentials.clientSecret,
  );
  if (Result.isError(storedCredential)) {
    return Result.err(storedCredential.error);
  }

  const expiresAt = new Date(
    Temporal.Now.instant().epochMilliseconds + REGISTRATION_TTL_MS,
  );

  // Upgrade conditionally on the still-pending anonymous row carrying the
  // ORIGINAL claim token: if two claims race the same token, only the first
  // rewrites the user_code / claim token / credentials. The loser (0 rows)
  // fails closed instead of clobbering the winner's already-returned ceremony.
  const upgraded = await rootDb
    .update(agentRegistration)
    .set({
      registrationType: "service_auth",
      userCode,
      claimTokenHash: hashClaimToken(newClaimToken),
      clientId: credentials.clientId,
      clientSecretSink: storedCredential.value,
      loginHint: email,
      grantedScopes: [...AGENT_AUTH_SERVICE_SCOPES],
      expiresAt,
      lastPolledAt: null,
    })
    .where(
      and(
        eq(agentRegistration.id, registration.id),
        eq(agentRegistration.registrationType, "anonymous"),
        eq(agentRegistration.status, "pending"),
        eq(agentRegistration.claimTokenHash, tokenHash),
      ),
    )
    .returning({ id: agentRegistration.id });
  if (upgraded.length === 0) {
    return Result.err(new AgentTokenError("invalid_grant"));
  }

  return Result.ok({
    registrationId: registration.id,
    registrationType: "service_auth",
    userCode,
    claimToken: newClaimToken,
    expiresIn: AGENT_AUTH_CEREMONY_TTL_SECONDS,
    interval: AGENT_AUTH_POLL_INTERVAL_SECONDS,
  });
};
