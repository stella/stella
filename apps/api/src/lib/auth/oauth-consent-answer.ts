import type { SchemaClient } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin, HookEndpointContext } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { panic, Result } from "better-result";

import {
  isVerifiedOAuthConsentClient,
  keptOAuthScopes,
  startingSwitchedOffGroups,
} from "@stll/api-contract/oauth-consent-scopes";

import { narrowedOAuthConsent } from "@/api/lib/auth/narrowed-oauth-consent";
import {
  getOAuthConsentInfo,
  getVerifiedOAuthOrigins,
} from "@/api/lib/auth/oauth-consent-info";
import {
  isOAuthCodeCovered,
  readHeldOAuthScopes,
  replaceNarrowedOAuthGrant,
} from "@/api/lib/oauth-connections";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/** The request an accepting answer refers to. */
const acceptedConsentRequest = (
  body: unknown,
): { clientId: string; named: boolean; scopes: string[] } | null => {
  if (
    !isRecord(body) ||
    body["accept"] !== true ||
    typeof body["oauth_query"] !== "string"
  ) {
    return null;
  }
  const query = new URLSearchParams(body["oauth_query"]);
  const clientId = query.get("client_id");
  const scope = query.get("scope");
  return clientId === null || scope === null
    ? null
    : {
        clientId,
        named: body["scope"] !== undefined,
        scopes: scope.split(" ").filter(Boolean),
      };
};

/**
 * Holds an accepting answer to what the consent page shows.
 *
 * Before it is stored: the provider reads an answer that names no permissions
 * as a yes to everything, so such an answer is given the ones the page starts
 * with. After it is stored: an answer that takes something away ends the wider
 * access the app had, and a failure there fails the answer, so the app never
 * gets the code while older access stays. Registered after the provider, whose own hook checks the
 * signature of the request the answer carries.
 */
export const createOAuthConsentAnswerPlugin = (
  configuredUrls: readonly string[],
) => {
  /** What the app held when the answer arrived; the provider overwrites it. */
  const heldBefore = new WeakMap<Request, readonly string[]>();
  return {
    id: "stella-oauth-consent-answer",
    hooks: {
      before: [
        {
          matcher: (ctx: HookEndpointContext) =>
            ctx.path === "/oauth2/consent" &&
            acceptedConsentRequest(ctx.body) !== null,
          handler: createAuthMiddleware(async (ctx) => {
            const request = acceptedConsentRequest(ctx.body);
            const active = await getSessionFromCtx(ctx);
            if (request === null || active === null) {
              // The endpoint itself refuses an answer without a session.
              return undefined;
            }
            const heldScopes = await readHeldOAuthScopes({
              clientId: request.clientId,
              session: active.session,
            });
            if (ctx.request) {
              heldBefore.set(ctx.request, heldScopes);
            }
            if (request.named) {
              return undefined;
            }
            const client = await ctx.context.adapter.findOne<SchemaClient>({
              model: "oauthClient",
              where: [{ field: "clientId", value: request.clientId }],
            });
            const verified =
              client !== null &&
              isVerifiedOAuthConsentClient(
                getOAuthConsentInfo(
                  client,
                  getVerifiedOAuthOrigins(configuredUrls),
                ).client,
              );
            const { scopes } = request;
            const kept = keptOAuthScopes({
              scopes,
              switchedOff: startingSwitchedOffGroups({
                heldScopes,
                scopes,
                verified,
              }),
              verified,
            });
            return { context: { body: { scope: kept.join(" ") } } };
          }),
        },
      ],
      after: [
        {
          matcher: (ctx: HookEndpointContext) => ctx.path === "/oauth2/consent",
          handler: createAuthMiddleware(async (ctx) => {
            const active = ctx.context.session;
            const narrowed = narrowedOAuthConsent(ctx.body);
            const referenceId: unknown =
              active?.session["activeOrganizationId"];
            if (
              narrowed === null ||
              active === null ||
              typeof referenceId !== "string" ||
              referenceId === "" ||
              ctx.context.returned instanceof Error
            ) {
              return;
            }
            const request =
              ctx.request ?? panic("A consent answer arrives as a request");
            await replaceNarrowedOAuthGrant({
              ...narrowed,
              heldScopes: heldBefore.get(request) ?? null,
              referenceId: brandPersistedOrganizationId(referenceId),
              request,
              userId: brandPersistedUserId(active.user.id),
            });
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
};

/**
 * Refuses an authorization code that reaches further than what the person
 * grants the app now: they answered with less, or disconnected it, after the
 * code was issued. Runs before any token of the exchange is written.
 */
export const refuseUncoveredOAuthCode = async ({
  code,
  scopes,
}: {
  code:
    | { query: { client_id: string }; referenceId?: string; userId: string }
    | undefined;
  scopes: readonly string[];
}) => {
  if (!code?.referenceId) {
    return Result.ok(undefined);
  }
  const covered = await isOAuthCodeCovered({
    clientId: code.query.client_id,
    referenceId: code.referenceId,
    scopes,
    userId: code.userId,
  });
  return covered
    ? Result.ok(undefined)
    : Result.err(
        new APIError("BAD_REQUEST", {
          error: "invalid_grant",
          error_description: "The authorization is no longer valid.",
        }),
      );
};
