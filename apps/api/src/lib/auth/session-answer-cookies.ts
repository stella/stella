import { defineRequestState } from "@better-auth/core/context";
import type { GenericEndpointContext } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { setCookieCache } from "better-auth/cookies";

import {
  SESSION_REFUSED,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

const SIGN_OUT_PATH = "/sign-out";
const SESSION_READ_PATH = "/get-session";

/**
 * What this request learned about the browser's session: its credential belongs
 * to no stored session, or the stored session changed after it was read.
 */
export const browserSession = defineRequestState<
  "as-read" | "unknown" | "changed"
>(() => "as-read");

const cookieNameOf = (setCookie: string) =>
  setCookie.slice(0, Math.max(0, setCookie.indexOf("=")));

const clearsCookie = (setCookie: string) => /;\s*max-age=0\b/iu.test(setCookie);

type KeptCredentialCookies = {
  cookies: readonly string[];
  sessionTokenName: string;
  dontRememberName: string;
};

/**
 * A browser sends requests side by side, so one carrying a replaced session's
 * credential can be answered after the replacement reached the browser. The
 * answer names cookies, not values: clearing the credential there would clear
 * the replacement. Only the cached snapshot goes, which the next read
 * rebuilds. An answer that itself starts a session keeps what it says.
 */
const withoutCredentialClearing = ({
  cookies,
  sessionTokenName,
  dontRememberName,
}: KeptCredentialCookies): readonly string[] => {
  const startsSession = cookies.some(
    (cookie) =>
      cookieNameOf(cookie) === sessionTokenName && !clearsCookie(cookie),
  );
  return startsSession
    ? cookies
    : cookies.filter((cookie) => {
        const name = cookieNameOf(cookie);
        return !(
          clearsCookie(cookie) &&
          (name === sessionTokenName || name === dontRememberName)
        );
      });
};

/**
 * An endpoint can write the cached snapshot it read before it changed the
 * session, as deleting the active organization does. The stored session is
 * written last, so the browser's next read names what is there now. An
 * endpoint that set the session cookie itself has already done so.
 */
const refreshSessionSnapshot = async (ctx: GenericEndpointContext) => {
  const { sessionToken, dontRememberToken } = ctx.context.authCookies;
  const token = await ctx.getSignedCookie(
    sessionToken.name,
    ctx.context.secret,
  );
  // `null` without the cookie, `false` when its signature does not hold.
  if (token === null || token === false || token === "") {
    return;
  }
  if (ctx.context.newSession !== null) {
    return;
  }
  const current = await ctx.context.internalAdapter.findSession(token);
  if (!current) {
    return;
  }
  const dontRemember = await ctx.getSignedCookie(
    dontRememberToken.name,
    ctx.context.secret,
  );
  await setCookieCache(ctx, current, Boolean(dontRemember));
};

/** Settles what an answer tells the browser about its session cookies. */
export const createSessionAnswerHook = (forgetObservations: () => void) => ({
  // Signing out ends the session whether or not it is still stored.
  matcher: ({ path }: { path?: string }) => path !== SIGN_OUT_PATH,
  handler: createAuthMiddleware(async (ctx) => {
    const state = await browserSession.get();
    if (state === "changed") {
      // Hooks remember their own reads, made before the change.
      forgetObservations();
      await refreshSessionSnapshot(ctx);
      return;
    }
    const headers = ctx.context.responseHeaders;
    if (state !== "unknown" || !headers) {
      return;
    }
    const { sessionToken, dontRememberToken } = ctx.context.authCookies;
    const kept = withoutCredentialClearing({
      cookies: headers.getSetCookie(),
      sessionTokenName: sessionToken.name,
      dontRememberName: dontRememberToken.name,
    });
    headers.delete("set-cookie");
    for (const cookie of kept) {
      headers.append("set-cookie", cookie);
    }
    if (ctx.path === SESSION_READ_PATH) {
      headers.set(SESSION_REFUSED_HEADER, SESSION_REFUSED);
    }
  }),
});
