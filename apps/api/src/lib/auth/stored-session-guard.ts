import { APIError } from "@better-auth/core/error";
import { getSessionFromCtx } from "better-auth/api";
import { Result } from "better-result";

import {
  SESSION_REFUSED,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

import type { MountedAuthEndpointPath } from "@/api/lib/auth/handoff-auth-endpoint-policy";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

/**
 * The auth endpoints that answer without a session, by what they go by
 * instead. Every other endpoint, one added later included, answers a request
 * over HTTP only for a session that is still stored.
 */
export const SESSION_FREE_AUTH_ENDPOINTS = [
  // Start or complete a sign-in, also in a browser whose last session ended.
  // They go by an emailed code, a password, a provider's answer or the
  // challenge the browser holds.
  "/callback/:id",
  "/email-otp/check-verification-otp",
  "/email-otp/send-verification-otp",
  "/email-otp/sign-in-delivery",
  "/mcp-handoff/redeem",
  "/sign-in/email",
  "/sign-in/email-otp",
  "/sign-in/social",
  "/sign-in/sso",
  "/sign-up/email",
  "/social-link-hint",
  "/sso/callback/:providerId",
  "/sso/saml2/sp/acs/:providerId",
  "/two-factor/send-otp",
  "/two-factor/verify-backup-code",
  "/two-factor/verify-otp",
  "/two-factor/verify-totp",

  // Sign out: clear what the browser holds, whether or not its session still
  // stands.
  "/oauth2/end-session",
  "/oauth2/end-session/confirm",
  "/sign-out",

  // For people who cannot sign in; they go by an emailed code or link.
  "/email-otp/request-password-reset",
  "/email-otp/reset-password",
  "/email-otp/verify-email",
  "/forget-password/email-otp",
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",

  // Answer a browser without a session too: they tell it so, send it to the
  // sign-in page or register its app. The OAuth ones read the stored session.
  "/get-session",
  "/oauth2/authorize",
  "/oauth2/register",

  // Called by apps and directories with a credential of their own.
  "/oauth2/introspect",
  "/oauth2/public-client-prelogin",
  "/oauth2/revoke",
  "/oauth2/token",
  "/oauth2/userinfo",
  "/scim/v2/Groups",
  "/scim/v2/Groups/:groupId",
  "/scim/v2/ResourceTypes",
  "/scim/v2/ResourceTypes/:resourceTypeId",
  "/scim/v2/Schemas",
  "/scim/v2/Schemas/:schemaId",
  "/scim/v2/ServiceProviderConfig",
  "/scim/v2/Users",
  "/scim/v2/Users/:userId",

  // The same for everybody.
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
  "/error",
  "/jwks",
  "/ok",
  "/sso/saml2/sp/metadata",
] as const satisfies readonly MountedAuthEndpointPath[];

const SESSION_FREE_PATHS: ReadonlySet<string> = new Set(
  SESSION_FREE_AUTH_ENDPOINTS,
);

/** The session one request presents, by the ids its stored row is read by. */
export type SessionLookup = {
  sessionId: string;
  userId: SafeId<"user">;
};

type AuthEndpointContext = Parameters<typeof getSessionFromCtx>[0];

/**
 * The session a request presents. The library answers a failed read with no
 * session, so the row of the browser's credential is then read once more; that
 * read rejects while the store cannot be read.
 */
const readPresentedSession = async (ctx: AuthEndpointContext) => {
  const current = await getSessionFromCtx(ctx);
  if (current !== null || ctx.request === undefined) {
    return current;
  }
  const token = await ctx.getSignedCookie(
    ctx.context.authCookies.sessionToken.name,
    ctx.context.secret,
  );
  return typeof token === "string"
    ? await ctx.context.internalAdapter.findSession(token)
    : null;
};

type PresentedSession = NonNullable<
  Awaited<ReturnType<typeof readPresentedSession>>
>;

const admittedSessions = new WeakMap<Request, PresentedSession>();

/** The session the guard admitted the request with, without reading it again. */
export const admittedSession = (request: Request): PresentedSession | null =>
  admittedSessions.get(request) ?? null;

type RequireStoredSessionOptions = {
  ctx: AuthEndpointContext;
  /** Whether the stored session still holds; a failed read rejects. */
  hasLiveSession: (lookup: SessionLookup) => Promise<boolean>;
};

/**
 * Admits a request to an auth endpoint by the stored session behind it. The
 * browser presents a signed snapshot; the stored session decides.
 */
export const requireStoredSession = async ({
  ctx,
  hasLiveSession,
}: RequireStoredSessionOptions): Promise<Result<void, APIError>> => {
  if (SESSION_FREE_PATHS.has(ctx.path)) {
    return Result.ok();
  }
  const current = await readPresentedSession(ctx);
  // The server's own calls carry no request and may name an account instead.
  if (current === null && ctx.request === undefined) {
    return Result.ok();
  }
  if (
    current !== null &&
    (await hasLiveSession({
      sessionId: current.session.id,
      userId: brandPersistedUserId(current.user.id),
    }))
  ) {
    if (ctx.request) {
      admittedSessions.set(ctx.request, current);
    }
    return Result.ok();
  }
  return Result.err(
    new APIError(
      "UNAUTHORIZED",
      { code: "UNAUTHORIZED", message: "Unauthorized" },
      { [SESSION_REFUSED_HEADER]: SESSION_REFUSED },
    ),
  );
};
