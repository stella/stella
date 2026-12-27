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
  isCoveredBy,
  readHeldOAuthScopes,
  readOAuthCodeGrant,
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
            if (request.named && narrowedOAuthConsent(ctx.body) === null) {
              // A yes to everything takes nothing away and needs no filling in.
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
 * code was issued. stella's own agent clients skip consent and store none.
 */
export const admitOAuthCode = ({
  granted,
  scopes,
  skipConsent,
}: {
  granted: readonly string[] | null;
  scopes: readonly string[];
  skipConsent: boolean;
}): Result<undefined, APIError> =>
  skipConsent || (granted !== null && isCoveredBy(scopes, granted))
    ? Result.ok(undefined)
    : Result.err(
        new APIError("BAD_REQUEST", {
          error: "invalid_grant",
          error_description: "The authorization is no longer valid.",
        }),
      );

/**
 * Whether an exchange ends in a signed access token, which the provider issues
 * whenever the exchange or else its code names a resource. Its claims hook
 * decides the code with the grant it reads anyway.
 */
const signsAccessToken = (body: unknown, codeResources: readonly string[]) => {
  const requested = isRecord(body) ? body["resource"] : undefined;
  return requested === undefined
    ? codeResources.length > 0
    : typeof requested === "string" && requested !== "";
};

/** Decides a code exchanged for stored tokens, before any of them is written. */
export const admitStoredTokenCode = async ({
  body,
  code,
  scopes,
}: {
  body: unknown;
  code:
    | {
        query: { client_id: string };
        referenceId?: string;
        resource?: string[];
        userId: string;
      }
    | undefined;
  scopes: readonly string[];
}): Promise<Result<undefined, APIError>> => {
  if (!code?.referenceId || signsAccessToken(body, code.resource ?? [])) {
    return Result.ok(undefined);
  }
  return admitOAuthCode({
    ...(await readOAuthCodeGrant({
      clientId: code.query.client_id,
      referenceId: code.referenceId,
      userId: code.userId,
    })),
    scopes,
  });
};
