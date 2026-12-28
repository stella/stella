import type { SchemaClient } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin, HookEndpointContext } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { panic, Result } from "better-result";

import {
  isVerifiedOAuthConsentClient,
  keptOAuthScopes,
  oauthScopeSwitches,
  reachesStella,
} from "@stll/api-contract/oauth-consent-scopes";

import { isAccountScope } from "@/api/lib/auth/account-export-policy";
import {
  getOAuthConsentInfo,
  getVerifiedOAuthOrigins,
} from "@/api/lib/auth/oauth-consent-info";
import {
  admitsOrganization,
  ORGANIZATION_SCOPE_REFUSAL,
  type SessionScope,
} from "@/api/lib/auth/session-scope";
import {
  type HeldOAuthGrant,
  isCoveredBy,
  readOAuthCodeGrant,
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

const checkConsentSelection = (requested: string[], kept: string[]) => {
  if (reachesStella(requested) && !reachesStella(kept)) {
    return Result.err(
      new APIError("BAD_REQUEST", {
        error: "invalid_scope",
        message: "Choose a permission.",
      }),
    );
  }
  return Result.ok(undefined);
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
  signInScope: SessionScope;
  sessionId: string;
  clientId: string;
  userId: string;
  organizationId: string | null;
  held: HeldOAuthGrant | null;
  requested: string[];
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
        held.sessionId === active.session.id &&
        held.organizationId === (active.session["activeOrganizationId"] ?? null)
        ? Result.ok(undefined)
        : Result.err(new APIError("UNAUTHORIZED", { message: "Unauthorized" }));
    },
    remember: (snapshot: Omit<ConsentSnapshot, "clientId" | "requested">) => {
      heldBefore.set(request, {
        clientId,
        requested: answer.scopes,
        ...snapshot,
      });
    },
  };
};

/** Read the scopes the provider is actually storing, after validation. */
export const consentGrantForWrite = (
  request: Request | undefined,
  data: unknown,
) => {
  const snapshot = request && heldBefore.get(request);
  if (!request || !snapshot?.organizationId) {
    return null;
  }
  const scopes = isRecord(data) ? data["scopes"] : undefined;
  if (
    !Array.isArray(scopes) ||
    !scopes.every((scope): scope is string => typeof scope === "string")
  ) {
    return panic("An accepted grant must name its scopes");
  }
  const kept = new Set(scopes);
  return {
    clientId: snapshot.clientId,
    // Filtering a company approval does not revoke a separate independent approval.
    declinedScopes: snapshot.requested.filter(
      (scope) =>
        !kept.has(scope) &&
        (snapshot.signInScope.kind === "independent" || !isAccountScope(scope)),
    ),
    independent: snapshot.signInScope.kind === "independent",
    held: snapshot.held,
    keptScopes: scopes,
    referenceId: brandPersistedOrganizationId(snapshot.organizationId),
    request,
    userId: brandPersistedUserId(snapshot.userId),
  };
};

/**
 * Holds an accepting answer to what the consent page shows.
 *
 * Before it is stored: the provider reads an answer that names no permissions
 * as a yes to everything, so such an answer is given the ones the page starts
 * with. The adapter settles the grant in the same transaction as the
 * provider write, before the code is issued. Registered after the provider, whose own
 * hook checks the signature of the request the answer carries.
 */
export const createOAuthConsentAnswerPlugin = (
  configuredUrls: readonly string[],
  valueOrThrow: (result: Result<undefined, APIError>) => undefined,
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
            const select = (selection: string[]) => {
              const allowed =
                snapshot.signInScope.kind === "independent"
                  ? selection
                  : selection.filter((scope) => !isAccountScope(scope));
              valueOrThrow(checkConsentSelection(scopes, allowed));
              return { context: { body: { scope: allowed.join(" ") } } };
            };
            if (
              snapshot.signInScope.kind !== "independent" &&
              (!snapshot.organizationId ||
                !admitsOrganization(
                  snapshot.signInScope,
                  brandPersistedOrganizationId(snapshot.organizationId),
                ) ||
                !reachesStella(scopes))
            ) {
              return valueOrThrow(
                Result.err(
                  new APIError("FORBIDDEN", ORGANIZATION_SCOPE_REFUSAL),
                ),
              );
            }
            if (answer.keptScopes !== null) {
              return select(answer.keptScopes);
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
            return select(kept);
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
