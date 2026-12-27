import type { SchemaClient } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin, HookEndpointContext } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { panic, Result } from "better-result";

import {
  isVerifiedOAuthConsentClient,
  keptOAuthScopes,
  oauthScopeSwitches,
} from "@stll/api-contract/oauth-consent-scopes";

import {
  getOAuthConsentInfo,
  getVerifiedOAuthOrigins,
} from "@/api/lib/auth/oauth-consent-info";
import {
  type HeldOAuthGrant,
  isCoveredBy,
  readOAuthCodeGrant,
  settleAnsweredOAuthGrant,
} from "@/api/lib/oauth-connections";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

type AcceptedConsent = {
  clientId: string;
  /** Null when the answer names no permissions. */
  keptScopes: string[] | null;
  scopes: string[];
};

/** What an accepting answer refers to and grants. */
const acceptedConsent = (body: unknown): AcceptedConsent | null => {
  if (
    !isRecord(body) ||
    body["accept"] !== true ||
    typeof body["oauth_query"] !== "string"
  ) {
    return null;
  }
  const query = new URLSearchParams(body["oauth_query"]);
  const clientId = query.get("client_id");
  const requested = query.get("scope");
  const kept = body["scope"];
  // The provider refuses a scope that is no text.
  if (
    clientId === null ||
    requested === null ||
    (kept !== undefined && typeof kept !== "string")
  ) {
    return null;
  }
  return {
    clientId,
    keptScopes: kept?.split(" ") ?? null,
    scopes: requested.split(" "),
  };
};

type ConsentSnapshot = {
  clientId: string;
  userId: string;
  organizationId: string | null;
  held: HeldOAuthGrant | null;
};

/** The provider overwrites the grant, so keep the one read with the live session. */
const heldBefore = new WeakMap<Request, ConsentSnapshot>();

export const consentSessionLookup = (ctx: {
  path?: string | undefined;
  request?: Request | undefined;
  body?: unknown;
}) => {
  const request = ctx.request;
  const answer =
    ctx.path === "/oauth2/consent" && request
      ? acceptedConsent(ctx.body)
      : null;
  if (!answer || !request) {
    return null;
  }
  const { clientId } = answer;
  return {
    clientId,
    admit: (active: HookEndpointContext["context"]["session"]) => {
      const held = heldBefore.get(request);
      return held !== undefined &&
        held.userId === active?.user.id &&
        held.organizationId === (active.session["activeOrganizationId"] ?? null)
        ? Result.ok(undefined)
        : Result.err(new APIError("UNAUTHORIZED", { message: "Unauthorized" }));
    },
    remember: (snapshot: Omit<ConsentSnapshot, "clientId">) => {
      heldBefore.set(request, { clientId, ...snapshot });
    },
  };
};

/**
 * Holds an accepting answer to what the consent page shows.
 *
 * Before it is stored: the provider reads an answer that names no permissions
 * as a yes to everything, so such an answer is given the ones the page starts
 * with. After it is stored: what the person declined ends wherever the app
 * had it, and a failure there fails the answer, so the app never gets the
 * code while older access stays. Registered after the provider, whose own
 * hook checks the signature of the request the answer carries.
 */
export const createOAuthConsentAnswerPlugin = (
  configuredUrls: readonly string[],
) =>
  ({
    id: "stella-oauth-consent-answer",
    hooks: {
      before: [
        {
          matcher: (ctx: HookEndpointContext) =>
            ctx.path === "/oauth2/consent" &&
            acceptedConsent(ctx.body) !== null,
          handler: createAuthMiddleware(async (ctx) => {
            const answer = acceptedConsent(ctx.body);
            const snapshot = ctx.request && heldBefore.get(ctx.request);
            if (!answer || !snapshot || snapshot.clientId !== answer.clientId) {
              return panic("An answer arrives with an admitted session");
            }
            const { clientId, scopes } = answer;
            const { held } = snapshot;
            if (answer.keptScopes !== null) {
              return undefined;
            }
            const client = await ctx.context.adapter.findOne<SchemaClient>({
              model: "oauthClient",
              where: [{ field: "clientId", value: clientId }],
            });
            const verified =
              client !== null &&
              isVerifiedOAuthConsentClient(
                getOAuthConsentInfo(
                  client,
                  getVerifiedOAuthOrigins(configuredUrls),
                ).client,
              );
            const kept = keptOAuthScopes(
              scopes,
              oauthScopeSwitches({
                heldScopes: held === null ? [] : held.scopes,
                scopes,
                verified,
              }),
            );
            return { context: { body: { scope: kept.join(" ") } } };
          }),
        },
      ],
      after: [
        {
          matcher: (ctx: HookEndpointContext) => ctx.path === "/oauth2/consent",
          handler: createAuthMiddleware(async (ctx) => {
            const answer = acceptedConsent(ctx.body);
            const active = ctx.context.session;
            const referenceId: unknown =
              active?.session["activeOrganizationId"];
            if (
              !answer?.keptScopes ||
              active === null ||
              typeof referenceId !== "string" ||
              referenceId === "" ||
              ctx.context.returned instanceof Error
            ) {
              return;
            }
            const snapshot = ctx.request && heldBefore.get(ctx.request);
            if (
              !ctx.request ||
              !snapshot ||
              snapshot.clientId !== answer.clientId ||
              snapshot.userId !== active.user.id ||
              snapshot.organizationId !== referenceId
            ) {
              panic("An answer was stored without what came before it");
            }
            const kept = new Set(answer.keptScopes);
            await settleAnsweredOAuthGrant({
              clientId: answer.clientId,
              declinedScopes: answer.scopes.filter((scope) => !kept.has(scope)),
              held: snapshot.held,
              keptScopes: answer.keptScopes,
              referenceId: brandPersistedOrganizationId(referenceId),
              request: ctx.request,
              userId: brandPersistedUserId(active.user.id),
            });
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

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
const signsAccessToken = (
  body: unknown,
  codeResources: readonly string[] | undefined,
) => {
  const requested = isRecord(body) ? body["resource"] : undefined;
  return requested === undefined
    ? codeResources !== undefined && codeResources.length > 0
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
  if (!code?.referenceId || signsAccessToken(body, code.resource)) {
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
