import type { SchemaClient } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin, HookEndpointContext } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";

import {
  isVerifiedOAuthConsentClient,
  keptOAuthScopes,
  startingSwitchedOffGroups,
} from "@stll/api-contract/oauth-consent-scopes";

import {
  getOAuthConsentInfo,
  getVerifiedOAuthOrigins,
} from "@/api/lib/auth/oauth-consent-info";
import { readHeldOAuthScopes } from "@/api/lib/oauth-connections";
import { isRecord } from "@/api/lib/type-guards";

/** The request an accepting answer refers to when it names no permissions. */
const unnamedConsentRequest = (
  body: unknown,
): { clientId: string; scopes: string[] } | null => {
  if (
    !isRecord(body) ||
    body["accept"] !== true ||
    body["scope"] !== undefined ||
    typeof body["oauth_query"] !== "string"
  ) {
    return null;
  }
  const query = new URLSearchParams(body["oauth_query"]);
  const clientId = query.get("client_id");
  const scope = query.get("scope");
  return clientId === null || scope === null
    ? null
    : { clientId, scopes: scope.split(" ").filter(Boolean) };
};

/**
 * Holds an answer that names no permissions to what the consent page starts
 * with. The provider reads such an answer as a yes to everything; for an app
 * stella has not verified, changing and using start off, so they are granted
 * only when the answer names them. Runs after the provider has checked the
 * signature of the request the answer carries.
 */
export const createUnnamedOAuthConsentPlugin = (
  configuredUrls: readonly string[],
) =>
  ({
    id: "stella-unnamed-oauth-consent",
    hooks: {
      before: [
        {
          matcher: (ctx: HookEndpointContext) =>
            ctx.path === "/oauth2/consent" &&
            unnamedConsentRequest(ctx.body) !== null,
          handler: createAuthMiddleware(async (ctx) => {
            const request = unnamedConsentRequest(ctx.body);
            const active = await getSessionFromCtx(ctx);
            if (request === null || active === null) {
              // The endpoint itself refuses an answer without a session.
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
            if (verified) {
              return undefined;
            }
            const switchedOff = startingSwitchedOffGroups({
              heldScopes: await readHeldOAuthScopes({
                clientId: request.clientId,
                session: active.session,
              }),
              scopes: request.scopes,
              verified,
            });
            const kept = keptOAuthScopes({
              scopes: request.scopes,
              switchedOff,
              verified,
            });
            return { context: { body: { scope: kept.join(" ") } } };
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
