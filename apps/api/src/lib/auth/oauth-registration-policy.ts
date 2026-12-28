import { getCurrentAuthEndpointContext } from "@better-auth/core/context";
import {
  type ClientDiscovery,
  type OAuthOptions,
  oauthProvider,
  type OAuthProviderExtension,
  type SchemaClient,
  type Scope,
} from "@better-auth/oauth-provider";
import type { HookEndpointContext } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { panic } from "better-result";

import { companyConsent } from "@stll/api-contract/oauth-consent-scopes";

import {
  findFirstPartyOAuthClient,
  isFirstPartyRedirectAllowed,
  mayMetadataDocumentClientHoldElevatedScopes,
} from "@/api/lib/auth/oauth-consent-info";
import { createAuthRequestBudgetHook } from "@/api/lib/auth/request-budget-hooks";
import { sessionScope } from "@/api/lib/auth/session-scope";
import {
  OAUTH_REGISTRATION_SCOPE_POLICY,
  OPEN_REGISTRATION_SCOPES,
} from "@/api/lib/db/oauth-scope-policy";
import {
  isLoopbackRedirectUri,
  OAUTH_CLIENT_REGISTRATION_PATH,
} from "@/api/lib/oauth-loopback-registration";
import {
  type AuthRequestBudgetFrameworkApi,
  isAuthRequestBudgetPath,
} from "@/api/lib/rate-limit/auth-request-budget";
import type { createAuthRateLimitStorage } from "@/api/lib/rate-limit/auth-storage";
import { isRecord } from "@/api/lib/type-guards";

const OPEN_REGISTRATION_SCOPE_SET: ReadonlySet<string> = new Set(
  OPEN_REGISTRATION_SCOPES,
);

/**
 * The registrable part of a requested scope string. Clients in the wild
 * request scopes this server does not offer (`mcp:tools`, identity scopes
 * such as `name`); RFC 7591 §2 lets the server replace requested metadata, so
 * those are dropped rather than failing the registration. An empty result
 * makes the provider apply the default scope list, which the registration
 * response reports.
 */
export const registrableScope = (requested: string): string =>
  requested
    .split(" ")
    .filter((scope) => OPEN_REGISTRATION_SCOPE_SET.has(scope))
    .join(" ");

const ELEVATED_REGISTRATION_SCOPES = new Set(
  Object.entries(OAUTH_REGISTRATION_SCOPE_POLICY).flatMap(([scope, policy]) =>
    policy === "elevated" ? [scope] : [],
  ),
);

const OAUTH_AUTHORIZATION_PATH = "/oauth2/authorize";

const isPrivateUseRedirectUri = (redirectUri: string): boolean => {
  const url = URL.parse(redirectUri);
  return url !== null && url.protocol !== "https:" && url.protocol !== "http:";
};

const isNativeRedirectUri = (redirectUri: string): boolean =>
  isLoopbackRedirectUri(redirectUri) || isPrivateUseRedirectUri(redirectUri);

/**
 * Native redirect URIs accepted although RFC 8252 §7.1 asks for a
 * reverse-domain scheme without a naming authority. Each entry names the
 * client it serves and is pinned by a test with that client's registration
 * request; adding one is a security review decision. Every other native
 * redirect rule still applies to these URIs.
 */
export const NATIVE_REDIRECT_URI_EXCEPTIONS = [
  {
    client: "Cursor desktop MCP client",
    redirectUri: "cursor://anysphere.cursor-mcp/oauth/callback",
  },
] as const;

/**
 * RFC 7591 lets a client omit `application_type`, and the provider then
 * validates it as a web client. A public client that lists a private-use
 * redirect can only be a native client, so it registers as one; each of its
 * redirects must then pass the native rules. Confidential clients and clients
 * with only http(s) redirects keep the default.
 */
export const inferredApplicationType = (
  body: Record<string, unknown>,
): "native" | undefined => {
  const redirectUris = body["redirect_uris"];
  if (
    body["application_type"] !== undefined ||
    body["token_endpoint_auth_method"] !== "none" ||
    !Array.isArray(redirectUris)
  ) {
    return undefined;
  }
  return redirectUris.some(
    (uri) => typeof uri === "string" && isPrivateUseRedirectUri(uri),
  )
    ? "native"
    : undefined;
};

/** RFC 8252 §8.6: a native redirect requires a fresh public-client grant. */
export const requiresNativeClientConsent = (
  client: Pick<SchemaClient<readonly Scope[]>, "tokenEndpointAuthMethod">,
  redirectUri: string,
): boolean => {
  if (client.tokenEndpointAuthMethod !== "none") {
    return false;
  }
  return isNativeRedirectUri(redirectUri);
};

export const interactiveConsentPrompt = (
  client: Pick<
    SchemaClient<readonly Scope[]>,
    "tokenEndpointAuthMethod"
  > | null,
  parameters: Record<string, unknown>,
  needsAccountChoice: boolean,
): string | undefined => {
  const redirectUri = parameters["redirect_uri"];
  const prompt = parameters["prompt"];
  if (
    !needsAccountChoice &&
    (client === null ||
      typeof redirectUri !== "string" ||
      !requiresNativeClientConsent(client, redirectUri))
  ) {
    return undefined;
  }
  if (
    prompt !== undefined &&
    (typeof prompt !== "string" || prompt.trim().length === 0)
  ) {
    return undefined;
  }
  // The consent endpoint consumes this signed prompt before issuing a code.
  // Login and account-selection prompts survive. Non-interactive requests use
  // the provider's interaction-required response through the post-login gate.
  const prompts =
    prompt === undefined
      ? []
      : prompt
          .split(" ")
          .map((value) => value.trim())
          .filter(Boolean);
  if (prompts.length > 0 && prompts.every((value) => value === "none")) {
    return "none";
  }
  return [...new Set([...prompts, "consent"])].join(" ");
};

/**
 * How Stella treats every OAuth provider endpoint. Every endpoint the
 * provider mounts must be listed (enforced by a test), so an endpoint added
 * upstream needs a decision before it ships.
 *
 * - `scope-policy`: runs through `grantableScopes` below.
 * - `disabled`: not reachable over HTTP (`disabledPaths`); Stella has no
 *   caller.
 * - `server-only`: the provider refuses it over HTTP.
 * - `no-scope-change`: neither creates nor edits clients, and can only keep
 *   or narrow scopes already decided by the policy.
 */
export const OAUTH_ENDPOINT_POLICY = {
  [OAUTH_AUTHORIZATION_PATH]: "scope-policy",
  [OAUTH_CLIENT_REGISTRATION_PATH]: "scope-policy",
  "/oauth2/create-client": "disabled",
  "/oauth2/update-client": "disabled",
  "/oauth2/client/rotate-keys": "disabled",
  "/oauth2/client/rotate-secret": "disabled",
  "/oauth2/delete-client": "disabled",
  "/oauth2/update-consent": "disabled",
  "/admin/oauth2/create-client": "server-only",
  "/admin/oauth2/update-client": "server-only",
  "/admin/oauth2/resources": "server-only",
  "/admin/oauth2/resources/:identifier": "server-only",
  "/admin/oauth2/resources/:identifier/clients/:client_id": "server-only",
  "/oauth2/consent": "no-scope-change",
  "/oauth2/continue": "no-scope-change",
  "/oauth2/token": "no-scope-change",
  "/oauth2/introspect": "no-scope-change",
  "/oauth2/revoke": "no-scope-change",
  "/oauth2/userinfo": "no-scope-change",
  "/oauth2/end-session": "no-scope-change",
  "/oauth2/end-session/confirm": "no-scope-change",
  "/oauth2/get-client": "no-scope-change",
  "/oauth2/public-client": "no-scope-change",
  "/oauth2/public-client-prelogin": "no-scope-change",
  "/oauth2/get-clients": "no-scope-change",
  "/oauth2/get-consent": "no-scope-change",
  "/oauth2/get-consents": "no-scope-change",
  // Consent deletion is owned by `/me/oauth-connections/:id`, which also
  // revokes the grant's tokens and records the grant revocation audit state.
  "/oauth2/delete-consent": "disabled",
  "/oauth2/consent-info": "no-scope-change",
} as const satisfies Record<
  string,
  "scope-policy" | "disabled" | "server-only" | "no-scope-change"
>;

export const OAUTH_DISABLED_PATHS = Object.entries(
  OAUTH_ENDPOINT_POLICY,
).flatMap(([path, policy]) => (policy === "disabled" ? [path] : []));

export const OAUTH_SCOPE_POLICY_PATHS: ReadonlySet<string> = new Set(
  Object.entries(OAUTH_ENDPOINT_POLICY).flatMap(([path, policy]) =>
    policy === "scope-policy" ? [path] : [],
  ),
);

export type OAuthScopePolicyContext = {
  /** Stella's own https origins (see `getVerifiedOAuthOrigins`). */
  readonly verifiedOrigins: readonly string[];
  /** The provider's scope list, its default for a client without one. */
  readonly providerScopes: readonly string[];
};

/** What the scope decision reads of a client (a stored one or a candidate). */
export type OAuthScopeClient = {
  readonly clientId: string;
  readonly clientDiscoveryId?: string | null | undefined;
  readonly scopes?: readonly string[] | undefined;
};

/**
 * The scopes an authorization for `client` may carry. `requested` is the
 * request's scope list, or `undefined` when the request names none, in which
 * case the client's own scope list (or the provider's) applies. A requested
 * scope the client was not offered is dropped, never granted; when nothing
 * remains, the client's own list applies, as if it had named none, and the
 * token response reports what was granted. Elevated scopes remain only for a
 * client identified by a client metadata document whose location allows them.
 */
export const grantableScopes = (
  client: OAuthScopeClient,
  requested: readonly string[] | undefined,
  policy: OAuthScopePolicyContext,
): string[] => {
  const offered = client.scopes ?? policy.providerScopes;
  const kept = requested?.filter((scope) => offered.includes(scope));
  const candidates = kept !== undefined && kept.length > 0 ? kept : offered;
  const mayHoldElevated =
    Boolean(client.clientDiscoveryId) &&
    mayMetadataDocumentClientHoldElevatedScopes(
      client.clientId,
      policy.verifiedOrigins,
    );
  return candidates.filter(
    (scope) => mayHoldElevated || !ELEVATED_REGISTRATION_SCOPES.has(scope),
  );
};

type FirstPartyRedirectRequest = {
  readonly clientId: string;
  readonly redirectUri: unknown;
  readonly verifiedOrigins: readonly string[];
};

/**
 * Whether an authorization names a first-party client with a redirect that
 * client may not use. The provider also matches the redirect against the
 * client's document; this holds the first-party table's line on its own.
 * A request without a redirect is left to the provider, which refuses it.
 */
export const refusesFirstPartyRedirect = ({
  clientId,
  redirectUri,
  verifiedOrigins,
}: FirstPartyRedirectRequest): boolean => {
  const firstParty = findFirstPartyOAuthClient(clientId, verifiedOrigins);
  return (
    firstParty !== undefined &&
    typeof redirectUri === "string" &&
    !isFirstPartyRedirectAllowed(firstParty, redirectUri)
  );
};

/** Consent and login continuations dispatch authorize with explicit settings. */
const isInitialAuthorization = (ctx: object): boolean => {
  const settings: unknown = Reflect.get(ctx, "authorizeSettings");
  return (
    settings === undefined ||
    settings === null ||
    (isRecord(settings) && settings["isAuthorize"] === true)
  );
};

/** Mirrors the provider's choice of parameter source for `/oauth2/authorize`. */
const readsAuthorizationBody = (ctx: {
  readonly method?: string | undefined;
}): boolean => ctx.method === "POST" && isInitialAuthorization(ctx);

/** A hook result that leaves the request as it is. */
const UNCHANGED = { context: {} };

type NativeAuthorizationClientOptions = {
  clientId: string;
  resolveOfferedScopes: boolean;
  stored: SchemaClient<Scope[]> | null;
  redirectUri: unknown;
  discoveries: readonly ClientDiscovery[];
};

const resolveNativeAuthorizationClient = async (
  ctx: Parameters<ClientDiscovery["resolve"]>[0],
  {
    clientId,
    resolveOfferedScopes,
    stored,
    redirectUri,
    discoveries,
  }: NativeAuthorizationClientOptions,
): Promise<SchemaClient<Scope[]> | null> => {
  if (
    !resolveOfferedScopes &&
    (typeof redirectUri !== "string" || !isNativeRedirectUri(redirectUri))
  ) {
    return stored;
  }
  // Resolve metadata before deciding consent: the discovery may change the
  // client's authentication method. Its request cache also serves the provider.
  const discoveryId = stored?.clientDiscoveryId;
  if (stored && !discoveryId) {
    return stored;
  }
  for (const discovery of discoveries) {
    if (discoveryId && discovery.id !== discoveryId) {
      continue;
    }
    if (!discovery.matches(clientId)) {
      continue;
    }
    const resolved = await discovery.resolve(ctx, clientId, stored);
    if (resolved || discoveryId) {
      return resolved;
    }
  }
  return null;
};

/** The one resource a partner client's authorizations target. */
type PartnerResource = {
  url: string;
  isPartnerClient: (clientId: string) => Promise<boolean>;
};

type OAuthPolicyMiddlewareOptions = {
  policy: OAuthScopePolicyContext;
  discoveries: readonly ClientDiscovery[];
  noInteractionRequests: WeakSet<Request>;
  partnerResource: PartnerResource;
};

// A hosted client can reuse an earlier consent without a prompt. In a bound
// browser the page must first narrow the account permissions.
const authorizationPrompt = async (
  ctx: Parameters<typeof getSessionFromCtx>[0],
  client: SchemaClient<Scope[]> | null,
  {
    parameters,
    granted,
  }: { parameters: Record<string, unknown>; granted: string[] },
) => {
  if (!isInitialAuthorization(ctx)) {
    return undefined;
  }
  const native = interactiveConsentPrompt(client, parameters, false);
  if (native !== undefined || companyConsent(granted).type === "unchanged") {
    return native;
  }
  const current = await getSessionFromCtx(ctx);
  const stored =
    current &&
    (await ctx.context.adapter.findOne<{
      ssoProviderId: string | null;
      originConsentId: string | null;
    }>({
      model: "session",
      where: [
        { field: "id", value: current.session.id },
        { field: "userId", value: current.user.id },
      ],
      select: ["ssoProviderId", "originConsentId"],
    }));
  if (
    stored &&
    sessionScope({ ...stored, scopeOrganizationId: null }).kind ===
      "independent"
  ) {
    return undefined;
  }
  return interactiveConsentPrompt(client, parameters, true);
};

const createOAuthPolicyMiddleware = ({
  policy,
  discoveries,
  noInteractionRequests,
  partnerResource,
}: OAuthPolicyMiddlewareOptions) =>
  createAuthMiddleware(async (ctx) => {
    if (ctx.path === OAUTH_CLIENT_REGISTRATION_PATH) {
      const body: unknown = ctx.body;
      if (!isRecord(body)) {
        return UNCHANGED;
      }
      const scope = body["scope"];
      const applicationType = inferredApplicationType(body);
      if (typeof scope !== "string" && applicationType === undefined) {
        return UNCHANGED;
      }
      return {
        context: {
          body: {
            ...(typeof scope === "string"
              ? { scope: registrableScope(scope) }
              : {}),
            ...(applicationType === undefined
              ? {}
              : { application_type: applicationType }),
          },
        },
      };
    }
    if (ctx.path !== OAUTH_AUTHORIZATION_PATH) {
      return UNCHANGED;
    }
    const fromBody = readsAuthorizationBody(ctx);
    const parameters: unknown = fromBody ? ctx.body : ctx.query;
    if (!isRecord(parameters) || typeof parameters["client_id"] !== "string") {
      return UNCHANGED;
    }
    const clientId = parameters["client_id"];
    const scope = parameters["scope"];
    if (scope !== undefined && typeof scope !== "string") {
      // The provider refuses a non-string scope outright.
      return UNCHANGED;
    }
    const requested =
      scope === undefined
        ? undefined
        : scope.split(" ").filter((value) => value.length > 0);
    const stored = await ctx.context.adapter.findOne<SchemaClient<Scope[]>>({
      model: "oauthClient",
      where: [{ field: "clientId", value: clientId }],
    });
    // A partner's generic OAuth connector sends no `resource` (RFC 8707);
    // without one the token carries no audience and the MCP endpoint refuses
    // it. A partner client is linked to this one resource only. The client
    // kind is not part of the provider's model, so it is read separately,
    // and only for requests that name no resource.
    const targetResource =
      stored !== null &&
      parameters["resource"] === undefined &&
      (await partnerResource.isPartnerClient(clientId))
        ? { resource: partnerResource.url }
        : {};
    const resolved = await resolveNativeAuthorizationClient(ctx, {
      resolveOfferedScopes:
        requested === undefined &&
        mayMetadataDocumentClientHoldElevatedScopes(
          clientId,
          policy.verifiedOrigins,
        ),
      stored,
      clientId,
      redirectUri: parameters["redirect_uri"],
      discoveries,
    });
    if (!resolved && requested === undefined) {
      // A client not stored yet is resolved by a discovery, which applies
      // the same policy to the scope list the provider falls back to.
      return UNCHANGED;
    }
    const client: OAuthScopeClient = resolved ?? {
      clientId,
      clientDiscoveryId:
        discoveries.find((discovery) => discovery.matches(clientId))?.id ??
        null,
      scopes: undefined,
    };
    const granted = grantableScopes(client, requested, policy);
    const grantable = granted.join(" ");
    const consentPrompt = await authorizationPrompt(ctx, resolved, {
      parameters,
      granted,
    });
    if (consentPrompt === "none" && ctx.request) {
      noInteractionRequests.add(ctx.request);
    }
    if (
      grantable === scope &&
      consentPrompt === undefined &&
      !("resource" in targetResource)
    ) {
      return UNCHANGED;
    }
    const authorizationPolicy = {
      scope: grantable,
      ...(consentPrompt === undefined ? {} : { prompt: consentPrompt }),
      ...targetResource,
    };
    return fromBody
      ? { context: { body: authorizationPolicy } }
      : { context: { query: authorizationPolicy } };
  });

/**
 * Answers an authorization naming a first-party client with a redirect that
 * client may not use, as the provider answers an unregistered redirect, before
 * the provider or the scope policy reads the request.
 */
const createFirstPartyRedirectMiddleware = (
  verifiedOrigins: readonly string[],
) =>
  createAuthMiddleware(async (ctx) => {
    const parameters: unknown = readsAuthorizationBody(ctx)
      ? ctx.body
      : ctx.query;
    const refused =
      isRecord(parameters) &&
      typeof parameters["client_id"] === "string" &&
      refusesFirstPartyRedirect({
        clientId: parameters["client_id"],
        redirectUri: parameters["redirect_uri"],
        verifiedOrigins,
      });
    await Promise.resolve();
    return refused
      ? Response.json(
          {
            error: "invalid_redirect",
            error_description: "invalid redirect uri",
          },
          { status: 400 },
        )
      : UNCHANGED;
  });

const withScopePolicy = (
  discovery: ClientDiscovery,
  policy: OAuthScopePolicyContext,
): ClientDiscovery => {
  const requests = new WeakMap<
    Request,
    Map<string, ReturnType<ClientDiscovery["resolve"]>>
  >();
  return {
    ...discovery,
    resolve: async (ctx, clientId, existing) => {
      const cached = ctx.request
        ? requests.get(ctx.request)?.get(clientId)
        : undefined;
      if (cached !== undefined) {
        return await cached;
      }
      const resolution = (async () => {
        const client = await discovery.resolve(ctx, clientId, existing);
        return client
          ? { ...client, scopes: grantableScopes(client, undefined, policy) }
          : null;
      })();
      if (ctx.request) {
        const clients =
          requests.get(ctx.request) ??
          new Map<string, ReturnType<ClientDiscovery["resolve"]>>();
        clients.set(clientId, resolution);
        requests.set(ctx.request, clients);
      }
      return await resolution;
    },
  };
};

const extensionsWithScopePolicy = (
  extensions: readonly OAuthProviderExtension[],
  policy: OAuthScopePolicyContext,
): OAuthProviderExtension[] =>
  extensions.map((extension) => {
    const { clientDiscovery } = extension;
    if (!clientDiscovery) {
      return extension;
    }
    return {
      ...extension,
      clientDiscovery: Array.isArray(clientDiscovery)
        ? clientDiscovery.map((discovery) => withScopePolicy(discovery, policy))
        : withScopePolicy(clientDiscovery, policy),
    };
  });

type StellaOAuthProviderOptions = OAuthOptions<Scope[]> &
  Required<Pick<OAuthOptions<Scope[]>, "scopes" | "extensions" | "postLogin">>;

export const createStellaOAuthProvider = (
  options: StellaOAuthProviderOptions,
  {
    verifiedOrigins,
    partnerResource,
    requestBudget,
  }: {
    verifiedOrigins: readonly string[];
    partnerResource: PartnerResource;
    requestBudget: {
      storage: ReturnType<typeof createAuthRateLimitStorage>;
      enabled: boolean;
      frameworkApi: AuthRequestBudgetFrameworkApi;
    };
  },
) => {
  if (options.requestUriResolver) {
    // The scope policy reads the request's own parameters; a resolved
    // request object would replace them after the policy ran.
    panic("OAuth request_uri resolution is not supported");
  }
  const policy: OAuthScopePolicyContext = {
    verifiedOrigins,
    providerScopes: options.scopes,
  };
  const extensions = extensionsWithScopePolicy(options.extensions, policy);
  const noInteractionRequests = new WeakSet<Request>();
  const policyOptions = {
    ...options,
    nativeRedirectUriExceptions: NATIVE_REDIRECT_URI_EXCEPTIONS.map(
      ({ redirectUri }) => redirectUri,
    ),
    extensions,
    postLogin: {
      ...options.postLogin,
      shouldRedirect: async (context) => {
        const { request } = getCurrentAuthEndpointContext();
        // The provider validates the client, redirect, PKCE and session before
        // this gate, then answers prompt=none with interaction_required.
        if (request && noInteractionRequests.has(request)) {
          return true;
        }
        return await options.postLogin.shouldRedirect(context);
      },
    } satisfies typeof options.postLogin,
  };
  const provider = oauthProvider(policyOptions);
  const enforceRequestBudget = createAuthRequestBudgetHook({
    ...requestBudget,
    type: "oauth",
    providerOptions: policyOptions,
  });
  // Registration has its own capability policy; discovery retains the
  // provider's policy. Both endpoints use the provider's persistence path.
  const registration = oauthProvider({
    ...policyOptions,
    clientRegistrationDefaultScopes: OPEN_REGISTRATION_SCOPES,
    clientRegistrationAllowedScopes: OPEN_REGISTRATION_SCOPES,
  });
  const discoveries = extensions.flatMap((extension) => {
    const { clientDiscovery } = extension;
    if (!clientDiscovery) {
      return [];
    }
    return Array.isArray(clientDiscovery) ? clientDiscovery : [clientDiscovery];
  });
  return {
    ...provider,
    hooks: {
      ...provider.hooks,
      after: [
        ...provider.hooks.after,
        {
          matcher: (ctx: HookEndpointContext) => ctx.path === "/oauth2/token",
          handler: createAuthMiddleware(enforceRequestBudget.complete),
        },
      ],
      before: [
        {
          matcher: (ctx: HookEndpointContext) =>
            isAuthRequestBudgetPath(ctx.path ?? "") &&
            (ctx.path?.startsWith("/oauth2/") ?? false),
          handler: createAuthMiddleware(enforceRequestBudget),
        },
        {
          matcher: (ctx: HookEndpointContext) =>
            ctx.path === OAUTH_AUTHORIZATION_PATH,
          handler: createFirstPartyRedirectMiddleware(verifiedOrigins),
        },
        ...provider.hooks.before,
        {
          matcher: (ctx: HookEndpointContext) =>
            OAUTH_SCOPE_POLICY_PATHS.has(ctx.path ?? ""),
          handler: createOAuthPolicyMiddleware({
            policy,
            discoveries,
            noInteractionRequests,
            partnerResource,
          }),
        },
      ],
    },
    endpoints: {
      ...provider.endpoints,
      registerOAuthClient: registration.endpoints.registerOAuthClient,
    },
  };
};
