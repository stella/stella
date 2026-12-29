import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import type { BetterAuthClientPlugin } from "better-auth/client";
import {
  emailOTPClient,
  inferAdditionalFields,
  lastLoginMethodClient,
  organizationClient,
  twoFactorClient,
} from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { mcpHandoffSessionsSchema } from "@stll/api-contract/mcp-web-handoff";
import { PAGE_MOVE_ENDPOINTS } from "@stll/api-contract/page-member";
import { BILLING_ACCESS_MEMBER_FIELDS } from "@stll/auth-model";
import { sleep } from "@stll/concurrency/sleep";
import { fetchWithTimeout } from "@stll/fetch";
import { ac, roles } from "@stll/permissions";
import { Temporal } from "@stll/time";

import {
  AUTH_REQUEST_TIMEOUT_MS,
  discardBootPrefetch,
  resolveRequestMethod,
  takeBootPrefetch,
} from "@/boot-prefetch";
import { getCoreTranslator, selectLang, useI18nStore } from "@/i18n/i18n-store";
import { reportUnhandledAuthClientError } from "@/lib/account/auth-code-report";
import { requireBrowserStorage } from "@/lib/account/browser-storage";
import { notifyStepUp } from "@/lib/account/mcp-step-up";
import {
  pageMoveFetch,
  sessionChangeFetch,
  sessionFetch,
} from "@/lib/account/session-fetch";
import { sessionSignInsClient } from "@/lib/account/session-sign-ins-client";
import { ssrApiHeaders } from "@/lib/account/ssr-api-headers";
import { getAnalytics } from "@/lib/analytics/provider";
import { externalApiOrigin } from "@/lib/api-origins";
import { browserAuthBaseUrl } from "@/lib/api-url";
import { HTTP_TOO_MANY_REQUESTS } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import {
  notifyUserError,
  reportUserVisibleError,
} from "@/lib/errors/user-toast";
import {
  getOauthRestartHref,
  getSignedOauthQueryFromHash,
  isSignedOauthQueryRefusal,
} from "@/lib/oauth-provider";

const withOauthQueryFromHash = (ctx: {
  body?: unknown;
  headers: Headers;
  method: string;
}) => {
  if (
    typeof window === "undefined" ||
    ctx.method === "GET" ||
    ctx.method === "DELETE"
  ) {
    return;
  }

  const oauthQuery = getSignedOauthQueryFromHash(window.location.hash);
  if (!oauthQuery) {
    return;
  }

  const contentType = ctx.headers.get("content-type");
  const rawBody = ctx.body;
  let body = rawBody;
  if (
    typeof rawBody === "string" &&
    contentType?.toLowerCase().startsWith("application/json")
  ) {
    const parsed = Result.try((): unknown => JSON.parse(rawBody));
    if (Result.isError(parsed)) {
      return;
    }
    body = parsed.value;
  }

  if (typeof body !== "object" || body === null || "oauth_query" in body) {
    return;
  }

  ctx.headers.set("content-type", "application/json");
  ctx.body = JSON.stringify({ ...body, oauth_query: oauthQuery });
};

const OAUTH_RESTART_STORAGE_KEY = "stella:oauth-restart-at";
/** How long a call waits for the restart to replace its page. */
export const OAUTH_RESTART_SETTLE_MS = 15_000;

/**
 * Starts the page's OAuth request again when the provider refused the signed
 * copy it holds, which it does once the copy expired. The restart time is
 * kept in session storage so a refusal right after a restart shows instead
 * of looping; without storage there is no guard, so no restart either.
 */
const restartRefusedOauthRequest = (error: unknown): boolean => {
  if (typeof window === "undefined" || !isSignedOauthQueryRefusal(error)) {
    return false;
  }
  const storage = requireBrowserStorage("session");
  if (storage.isErr()) {
    return false;
  }
  const now = Temporal.Now.instant().epochMilliseconds;
  const recorded = Result.try(() =>
    storage.value.getItem(OAUTH_RESTART_STORAGE_KEY),
  ).unwrapOr(null);
  const href = getOauthRestartHref({
    authBaseUrl: `${browserAuthBaseUrl()}/api/auth`,
    hash: window.location.hash,
    searchStr: window.location.search,
    lastRestartAt:
      recorded === null
        ? null
        : parseIntegerToken(recorded, { sign: "unsigned" }).unwrapOr(null),
    now,
  });
  if (
    href === null ||
    Result.try(() =>
      storage.value.setItem(OAUTH_RESTART_STORAGE_KEY, String(now)),
    ).isErr()
  ) {
    return false;
  }
  window.location.replace(href);
  return true;
};

const authClientPlugins = [
  emailOTPClient(),
  lastLoginMethodClient(),
  organizationClient({
    ac,
    roles,
    schema: { member: { additionalFields: BILLING_ACCESS_MEMBER_FIELDS } },
  }),
  inferAdditionalFields({
    session: {
      originConsentId: { type: "string", required: false },
    },
    user: {
      locale: { type: "string" },
      preferredName: { type: "string", required: false },
      timezoneId: { type: "string" },
      readerAnswerLanguage: { type: "string", required: false },
      memoryInAnswers: { type: "boolean", required: false },
      checkCitationsWhileWriting: { type: "boolean", required: false },
      wordEditShortcut: { type: "string", required: false },
      userShortcuts: { type: "string", required: false },
      guideProgress: { type: "string", required: false },
      detectedCountry: { type: "string", required: false },
    },
  }),
  oauthProviderClient() satisfies BetterAuthClientPlugin,
  // No `onTwoFactorRedirect`/`twoFactorPage`: those globally intercept every
  // sign-in call, which would lose the in-flight `redirectTo` search param.
  // The email-OTP sign-in step (otp-panel.tsx) reads `twoFactorRedirect` off
  // its own response instead and navigates to `/auth/two-factor` explicitly.
  twoFactorClient(),
  sessionSignInsClient(),
];

const movesPage = (input: string | URL | Request): boolean => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  return PAGE_MOVE_ENDPOINTS.some((endpoint) => pathname.endsWith(endpoint));
};

const senderFor = (method: string, input: string | URL | Request) => {
  if (method === "GET") {
    return sessionFetch;
  }
  return movesPage(input) ? pageMoveFetch : sessionChangeFetch;
};

const customFetchImpl = async (
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const method = resolveRequestMethod(input, init);
  if (import.meta.env.SSR) {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(ssrApiHeaders())) {
      headers.set(name, value);
    }
    return await fetchWithTimeout(input, {
      ...init,
      headers,
      signal: init?.signal ?? undefined,
      timeout: { type: "headers", ms: AUTH_REQUEST_TIMEOUT_MS },
    });
  }
  if (method === "GET") {
    // Serve the session read the document started (see `boot-prefetch.ts`)
    // so route entry does not wait for the auth modules to load before it
    // leaves the browser. Same request only, consume-once and the mutation
    // fence below keep a stale response from satisfying a later read.
    const early = await takeBootPrefetch(input, { signal: init?.signal });
    switch (early.type) {
      case "early":
        return await early.request;
      case "send":
        break;
      default:
        early satisfies never;
        return panic("Unknown boot session read result");
    }
  } else {
    // Any auth mutation (sign-in/out, org switch, 2FA) invalidates
    // the session read the document started before it.
    discardBootPrefetch();
  }
  return await senderFor(method, input)(input, {
    ...init,
    signal: init?.signal ?? undefined,
    timeout: { type: "headers", ms: AUTH_REQUEST_TIMEOUT_MS },
  });
};

const createStellaAuthClient = (redirectMode: "automatic" | "manual") =>
  createAuthClient({
    disableDefaultFetchPlugins: redirectMode === "manual",
    baseURL: import.meta.env.SSR ? externalApiOrigin() : browserAuthBaseUrl(),
    plugins: authClientPlugins,
    fetchOptions: {
      customFetchImpl,
      headers: {
        get "Accept-Language"() {
          return selectLang(useI18nStore.getState());
        },
      },
      ...(redirectMode === "automatic"
        ? { onRequest: withOauthQueryFromHash }
        : {}),
      onError: async (context) => {
        if (notifyStepUp(context.error)) {
          return;
        }
        if (restartRefusedOauthRequest(context.error)) {
          // The page is being replaced, so its caller has no outcome to show.
          // The browser may keep the page, as when the address opens an
          // installed app: the refusal then reaches the caller after all.
          await sleep(OAUTH_RESTART_SETTLE_MS);
          return;
        }
        if (context.response.status === HTTP_TOO_MANY_REQUESTS) {
          const t = getCoreTranslator();
          notifyUserError(context.error, t("session.rateLimitExceeded"));
          return;
        }
        reportUnhandledAuthClientError(
          context.error,
          reportUserVisibleError,
          context.request.url,
        );
      },
    },
  });

export const authClient = createStellaAuthClient("automatic");

/**
 * Consent owns navigation and sends the signed request that was displayed
 * when the user made their decision.
 */
export const submitOAuthConsent = async ({
  accept,
  keptScopes,
  oauthQuery,
}: {
  accept: boolean;
  /** What the person left on; null when the app named no permissions. */
  keptScopes: readonly string[] | null;
  oauthQuery: string | null;
}) => {
  const consentClient = createStellaAuthClient("manual");
  return await consentClient.oauth2.consent({
    accept,
    ...(keptScopes === null ? {} : { scope: keptScopes.join(" ") }),
    ...(oauthQuery === null ? {} : { oauth_query: oauthQuery }),
  });
};

export const listAuthSessions = async () => {
  const result = await authClient.listSessions();
  if (result.error) {
    return result;
  }

  const hasHandoffSession = result.data.some(
    (session) =>
      "originConsentId" in session &&
      typeof session.originConsentId === "string" &&
      session.originConsentId.length > 0,
  );
  const clientsBySessionId = new Map<string, string | null>();
  if (hasHandoffSession) {
    const handoffSessionsResult = await Result.tryPromise({
      try: async () =>
        await authClient.$fetch<unknown>("/mcp-handoff/sessions"),
      catch: (cause) => cause,
    });

    if (Result.isError(handoffSessionsResult)) {
      getAnalytics().captureError(handoffSessionsResult.error, {
        fingerprintKey: "auth.listSessions.handoffs:fetch",
        scope: { type: "handler", handlerId: "auth.listSessions.handoffs" },
      });
    } else if (handoffSessionsResult.value.error) {
      getAnalytics().captureError(handoffSessionsResult.value.error, {
        fingerprintKey: "auth.listSessions.handoffs:response",
        scope: { type: "handler", handlerId: "auth.listSessions.handoffs" },
      });
    } else {
      const handoffsResult = v.safeParse(
        mcpHandoffSessionsSchema,
        handoffSessionsResult.value.data,
      );
      if (handoffsResult.success) {
        for (const { id, clientName } of handoffsResult.output.sessions) {
          clientsBySessionId.set(id, clientName);
        }
      } else {
        getAnalytics().captureError(
          new AuthClientError({
            message: "Invalid MCP handoff session response",
            status: 502,
            statusText: "Bad Gateway",
          }),
          {
            fingerprintKey: "auth.listSessions.handoffs:schema",
            scope: { type: "handler", handlerId: "auth.listSessions.handoffs" },
            context: {
              type: "detached",
              operation: "auth.list_sessions.handoffs",
            },
          },
        );
      }
    }
  }
  return {
    data: result.data.map((session) => ({
      originClientName: clientsBySessionId.get(session.id) ?? null,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      id: session.id,
      ipAddress: session.ipAddress,
      updatedAt: session.updatedAt,
      userAgent: session.userAgent,
      userId: session.userId,
    })),
    error: null,
  };
};

// The two-factor server plugin rewrites a sign-in endpoint's response body to
// `{ twoFactorRedirect: true, twoFactorMethods }` when the signed-in user has
// 2FA enabled. That rewrite happens through a server-side hook shared across
// every sign-in method, so the sign-in endpoints' own declared response types
// (e.g. `signIn.emailOtp`) never include it. Narrow structurally instead of
// casting so this keeps working whether or not a given better-auth version
// reflects the rewrite in its types.
export const isTwoFactorRedirect = (data: unknown): boolean => {
  if (typeof data !== "object" || data === null) {
    return false;
  }

  return "twoFactorRedirect" in data && data.twoFactorRedirect === true;
};

// Structural check for `session.user.twoFactorEnabled`: the twoFactorClient
// plugin declares `$InferServerPlugin` to merge this field onto the session
// user type, but this app's authClient is not generically parameterized by
// the backend's `auth` instance (see `inferAdditionalFields` above, which
// re-declares custom fields by hand for the same reason), so whether the
// field actually flows through depends on better-auth's client typing. Narrow
// structurally so this reads correctly either way.
export const isTwoFactorEnabledUser = (user: unknown): boolean => {
  if (typeof user !== "object" || user === null) {
    return false;
  }

  return "twoFactorEnabled" in user && user.twoFactorEnabled === true;
};

export type Role = keyof typeof roles;
