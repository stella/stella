import { panic, Result, TaggedError } from "better-result";
import { getDomain } from "tldts";
import * as v from "valibot";

import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";
import { declareFingerprintFields } from "@stll/errors/fingerprint-fields";
import { sha256Base64Url as hashSha256Base64Url } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import type { McpOAuthRegistrationResponse } from "@/api/db/schema";
import { env } from "@/api/env";
import { arrayOrEmpty } from "@/api/lib/array";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { FIRST_PARTY_OAUTH_CLIENTS } from "@/api/lib/auth/oauth-consent-info";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  FetchBoundaryError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import type { HandlerErrorCode } from "@/api/lib/errors/tagged-errors";
import { isRetryLaterStatus } from "@/api/lib/errors/upstream-status";
import { redactMcpOAuthRegistrationResponse } from "@/api/lib/mcp-upstream/oauth-registration-response";
import {
  authorizationServerMetadataUrls,
  mcpResourceMatchesConnector,
  mcpWellKnownProtectedResourceUrls,
} from "@/api/lib/mcp-upstream/url-safety";
import { logger } from "@/api/lib/observability/logger";
import {
  isOutboundTransportFailure,
  SafeOutboundFetchError,
  validateOutboundFetchTarget,
} from "@/api/lib/safe-outbound-fetch";
import type {
  SafeOutboundFetchBody,
  SafeOutboundHeaders,
} from "@/api/lib/safe-outbound-fetch";
import type {
  AccessToken,
  ClientSecret,
  RefreshToken,
} from "@/api/lib/secret-brands";

const OAUTH_FETCH_TIMEOUT_MS = 10_000;
export const MCP_OAUTH_BINDING_FAILURE_CODE = "mcp_oauth_binding_invalid";
export const MCP_OAUTH_INVALID_GRANT_CODE = "mcp_oauth_invalid_grant";
/** The token endpoint refused the refresh for a reason only new credentials or configuration fix. */
export const MCP_OAUTH_REFRESH_REFUSED_CODE = "mcp_oauth_refresh_refused";
/** The registration endpoint refused stella's client; only the connector's configuration changes that. */
export const MCP_OAUTH_REGISTRATION_REFUSED_CODE =
  "mcp_oauth_registration_refused";
export const MCP_OAUTH_DISCOVERY_TIMEOUT_CODE = "mcp_oauth_discovery_timeout";
const OAUTH_FETCH_MAX_BYTES = 1_000_000;
// A revocation response carries no content worth reading (RFC 7009 §2.2).
const OAUTH_REVOCATION_MAX_BYTES = 64_000;
const PKCE_VERIFIER_BYTES = 48;

/** RFC 7591 §3.2.2: why a server refused to register a client. */
const REGISTRATION_REFUSAL_REASONS = [
  "invalid_redirect_uri",
  "invalid_client_metadata",
  "invalid_software_statement",
  "unapproved_software_statement",
] as const;
type RegistrationRefusalReason = (typeof REGISTRATION_REFUSAL_REASONS)[number];

class McpDiscoveryError extends TaggedError("McpDiscoveryError")<{
  message: string;
  // The RFC 7591 error the server named when it refused the registration.
  reason?: RegistrationRefusalReason;
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const protectedResourceMetadataSchema = v.looseObject({
  resource: v.pipe(v.string(), v.url()),
  authorization_servers: v.pipe(
    v.array(v.pipe(v.string(), v.url())),
    v.minLength(1),
  ),
  scopes_supported: v.optional(v.array(v.string())),
});

const authorizationServerMetadataSchema = v.looseObject({
  issuer: v.pipe(v.string(), v.url()),
  authorization_endpoint: v.pipe(v.string(), v.url()),
  token_endpoint: v.pipe(v.string(), v.url()),
  registration_endpoint: v.optional(v.pipe(v.string(), v.url())),
  scopes_supported: v.optional(v.array(v.string())),
  code_challenge_methods_supported: v.optional(v.array(v.string())),
  token_endpoint_auth_methods_supported: v.optional(v.array(v.string())),
  grant_types_supported: v.optional(v.array(v.string())),
  client_id_metadata_document_supported: v.optional(v.boolean()),
  authorization_response_iss_parameter_supported: v.optional(v.boolean()),
});

const dynamicClientRegistrationResponseSchema = v.looseObject({
  client_id: v.string(),
  client_secret: v.optional(v.string()),
});

const tokenResponseSchema = v.looseObject({
  access_token: v.string(),
  refresh_token: v.optional(v.string()),
  token_type: v.optional(v.string()),
  expires_in: v.optional(v.number()),
  scope: v.optional(v.string()),
});

export type ProtectedResourceMetadata = v.InferOutput<
  typeof protectedResourceMetadataSchema
>;

export type UpstreamAuthorizationServerMetadata = v.InferOutput<
  typeof authorizationServerMetadataSchema
>;

const boundOAuthMetadata = Symbol("BoundOAuthMetadata");

export type DiscoveredOAuthMetadata = {
  readonly authorizationServer: Readonly<UpstreamAuthorizationServerMetadata>;
  readonly protectedResource: Readonly<ProtectedResourceMetadata>;
};

export type BoundOAuthMetadata = DiscoveredOAuthMetadata & {
  readonly [boundOAuthMetadata]: true;
};

/**
 * The authorization server a connector may use in an organization. An
 * `unconfigured` connector has no issuer an administrator or the curated
 * catalogue approved, so its observed issuer awaits administrator review.
 */
export type McpIssuerBinding =
  | {
      type: "approved";
      issuer: string;
      endpointOrigins: readonly string[];
    }
  | { type: "unconfigured" };

export type ApprovedMcpIssuerBinding = Extract<
  McpIssuerBinding,
  { type: "approved" }
>;

export const mcpAuthorizationApprovalRequiredError = () =>
  new HandlerError({
    status: 409,
    code: "mcp_authorization_approval_required",
    message:
      "An administrator must approve this connector before you can connect.",
  });

export const oauthDomainsMatch = (
  firstUrl: string,
  secondUrl: string,
): boolean => {
  const first = new URL(firstUrl);
  const second = new URL(secondUrl);
  const firstDomain = getDomain(first.hostname, { allowPrivateDomains: true });
  const secondDomain = getDomain(second.hostname, {
    allowPrivateDomains: true,
  });
  return firstDomain !== null && secondDomain !== null
    ? firstDomain === secondDomain
    : first.origin === second.origin;
};

export const getOAuthEndpointOrigins = ({
  authorizationServer,
}: DiscoveredOAuthMetadata): string[] => [
  ...new Set(
    [
      authorizationServer.authorization_endpoint,
      authorizationServer.token_endpoint,
      authorizationServer.registration_endpoint,
    ]
      .filter((url) => url !== undefined)
      .map((url) => new URL(url).origin),
  ),
];

export const endpointsRequiringConfirmation = (
  metadata: DiscoveredOAuthMetadata,
): string[] =>
  getOAuthEndpointOrigins(metadata).filter(
    (origin) => !oauthDomainsMatch(metadata.authorizationServer.issuer, origin),
  );

type BindDiscoveredMetadataOptions = {
  connectorUrl: string;
  protectedResource: ProtectedResourceMetadata;
  authorizationServer: UpstreamAuthorizationServerMetadata;
  confirmedEndpointOrigins?: readonly string[];
};

export const bindDiscoveredMetadata = ({
  connectorUrl,
  protectedResource,
  authorizationServer,
  confirmedEndpointOrigins = [],
}: BindDiscoveredMetadataOptions): Result<
  BoundOAuthMetadata,
  HandlerError<409 | 502>
> => {
  const resource = validateResourceBinding(
    connectorUrl,
    protectedResource.resource,
  );
  if (Result.isError(resource)) {
    return Result.err(resource.error);
  }
  if (
    authorizationServer.issuer !== protectedResource.authorization_servers.at(0)
  ) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: MCP_OAUTH_BINDING_FAILURE_CODE,
        message:
          "MCP authorization server metadata does not match the selected issuer",
      }),
    );
  }
  if (
    endpointsRequiringConfirmation({
      authorizationServer,
      protectedResource,
    }).some((origin) => !confirmedEndpointOrigins.includes(origin))
  ) {
    return Result.err(mcpAuthorizationApprovalRequiredError());
  }
  return Result.ok({
    [boundOAuthMetadata]: true,
    authorizationServer: Object.freeze({ ...authorizationServer }),
    protectedResource: Object.freeze({ ...protectedResource }),
  });
};

const validateResourceBinding = (
  connectorUrl: string,
  resourceUrl: string,
): Result<void, HandlerError<502>> => {
  const matches = Result.try(() =>
    mcpResourceMatchesConnector({ connectorUrl, resourceUrl }),
  );
  if (Result.isError(matches) || !matches.value) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: MCP_OAUTH_BINDING_FAILURE_CODE,
        message: "MCP resource metadata does not match the connector URL",
      }),
    );
  }
  return Result.ok(undefined);
};

export const validateApprovedOAuthIssuer = (
  metadata: DiscoveredOAuthMetadata,
  binding: ApprovedMcpIssuerBinding,
): Result<void, HandlerError<409>> =>
  metadata.authorizationServer.issuer === binding.issuer
    ? Result.ok(undefined)
    : Result.err(mcpAuthorizationApprovalRequiredError());

type OAuthDiscoveryDependencies = {
  permit: ThirdPartyOutboundPermit;
  signal?: AbortSignal;
  timeoutMs?: number;
  safeOutboundFetchBytes: typeof safeOutboundFetchBytes;
  validateOutboundFetchTarget: typeof validateOutboundFetchTarget;
};

type OAuthDependencyOverrides = Omit<OAuthDiscoveryDependencies, "permit">;

const DEFAULT_OAUTH_DISCOVERY_DEPENDENCIES: OAuthDependencyOverrides = {
  safeOutboundFetchBytes,
  validateOutboundFetchTarget,
};

export type TokenResponse = v.InferOutput<typeof tokenResponseSchema>;

export type RegisteredOAuthClient = {
  clientId: string;
  clientSecret: string | null;
  registrationResponse: McpOAuthRegistrationResponse;
};

type McpFetchJsonInit = {
  body?: SafeOutboundFetchBody | undefined;
  headers?: SafeOutboundHeaders | undefined;
  maxBytes?: number | undefined;
  method?: string | undefined;
};

/**
 * Passed as the schema of a call whose answer carries no data: an RFC 7009
 * revocation succeeds on any 2xx status, and its body is never read.
 */
const RESPONSE_BODY_IGNORED = v.unknown();

const fetchJson = async <T>({
  init,
  schema,
  url,
  dependencies,
}: {
  dependencies: OAuthDiscoveryDependencies;
  init?: McpFetchJsonInit | undefined;
  schema: v.GenericSchema<unknown, T>;
  url: URL;
}): Promise<Result<T, McpDiscoveryError>> =>
  await Result.tryPromise({
    try: async () => {
      dependencies.signal?.throwIfAborted();
      const headers = new Headers(init?.headers);
      if (!headers.has("Accept")) {
        headers.set("Accept", "application/json");
      }

      const response = await dependencies.safeOutboundFetchBytes({
        body: init?.body,
        headers,
        maxBytes: init?.maxBytes ?? OAUTH_FETCH_MAX_BYTES,
        method: init?.method,
        permit: dependencies.permit,
        timeoutMs: dependencies.timeoutMs ?? OAUTH_FETCH_TIMEOUT_MS,
        signal: dependencies.signal,
        url,
      });
      if (Result.isError(response)) {
        throw response.error;
      }

      if (!response.value.ok) {
        const body = new TextDecoder().decode(response.value.body);
        throw new FetchBoundaryError({
          url: url.toString(),
          status: response.value.status,
          ...(body.length > 0 ? { body: body.slice(0, 500) } : {}),
          message:
            body.length > 0
              ? `HTTP ${response.value.status}: ${body.slice(0, 500)}`
              : `HTTP ${response.value.status}`,
        });
      }

      if (schema === RESPONSE_BODY_IGNORED) {
        return v.parse(schema, undefined);
      }
      return v.parse(
        schema,
        JSON.parse(new TextDecoder().decode(response.value.body)),
      );
    },
    catch: (cause) =>
      new McpDiscoveryError({
        message: `Failed to fetch ${url.toString()}`,
        cause,
      }),
  });

type DiscoverOAuthMetadataOptions = {
  rawMcpUrl: string;
  permit: ThirdPartyOutboundPermit;
  dependencies?: OAuthDependencyOverrides;
  confirmedEndpointOrigins?: readonly string[];
};

export const discoverOAuthMetadata = async ({
  rawMcpUrl,
  permit,
  dependencies = DEFAULT_OAUTH_DISCOVERY_DEPENDENCIES,
  confirmedEndpointOrigins = [],
}: DiscoverOAuthMetadataOptions): Promise<
  Result<BoundOAuthMetadata, HandlerError<400 | 409 | 502>>
> => {
  const discovered = await discoverOAuthMetadataForApproval({
    rawMcpUrl,
    permit,
    dependencies,
  });
  if (Result.isError(discovered)) {
    return Result.err(discovered.error);
  }
  return bindDiscoveredMetadata({
    connectorUrl: rawMcpUrl,
    ...discovered.value,
    confirmedEndpointOrigins,
  });
};

type DiscoverOAuthMetadataForApprovalOptions = {
  rawMcpUrl: string;
  permit: ThirdPartyOutboundPermit;
  dependencies?: OAuthDependencyOverrides;
};

export const discoverOAuthMetadataForApproval = async ({
  rawMcpUrl,
  permit,
  dependencies = DEFAULT_OAUTH_DISCOVERY_DEPENDENCIES,
}: DiscoverOAuthMetadataForApprovalOptions): Promise<
  Result<DiscoveredOAuthMetadata, HandlerError<400 | 502>>
> => {
  const requestDependencies = { ...dependencies, permit };
  const result = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (signal) =>
          await discoverOAuthMetadataWithinDeadline(rawMcpUrl, {
            ...requestDependencies,
            signal,
          }),
        {
          label: "MCP OAuth discovery",
          timeoutMs: requestDependencies.timeoutMs ?? OAUTH_FETCH_TIMEOUT_MS,
        },
      ),
    catch: (cause) =>
      new HandlerError({
        status: 502,
        code: TimeoutError.is(cause)
          ? MCP_OAUTH_DISCOVERY_TIMEOUT_CODE
          : "mcp_oauth_discovery_failed",
        message: "MCP OAuth metadata discovery did not complete",
        cause,
      }),
  });
  return Result.isError(result) ? Result.err(result.error) : result.value;
};

const discoverOAuthMetadataWithinDeadline = async (
  rawMcpUrl: string,
  dependencies: OAuthDiscoveryDependencies,
): Promise<Result<DiscoveredOAuthMetadata, HandlerError<400 | 502>>> => {
  const target = await dependencies.validateOutboundFetchTarget(rawMcpUrl);
  if (Result.isError(target)) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: target.error.message,
        cause: target.error,
      }),
    );
  }
  const parsedUrl = target.value.url;

  let protectedResource: ProtectedResourceMetadata | null = null;
  for (const metadataUrl of mcpWellKnownProtectedResourceUrls(parsedUrl)) {
    const result = await fetchJson({
      dependencies,
      schema: protectedResourceMetadataSchema,
      url: metadataUrl,
    });
    if (Result.isOk(result)) {
      protectedResource = result.value;
      break;
    }
  }

  if (!protectedResource) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        message: "MCP server did not expose protected resource metadata",
      }),
    );
  }

  const resource = validateResourceBinding(
    rawMcpUrl,
    protectedResource.resource,
  );
  if (Result.isError(resource)) {
    return Result.err(resource.error);
  }
  const authorizationServerUrl = protectedResource.authorization_servers.at(0);
  if (!authorizationServerUrl) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: "internal_error",
        message: "MCP authorization server metadata could not be discovered",
      }),
    );
  }
  const authorizationServer = await discoverAuthorizationServer(
    authorizationServerUrl,
    dependencies,
  );
  if (Result.isError(authorizationServer)) {
    return Result.err(authorizationServer.error);
  }
  return Result.ok({
    protectedResource,
    authorizationServer: authorizationServer.value,
  });
};

const randomBase64Url = (byteLength: number): string => {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
};

export const createPkce = () => {
  const codeVerifier = randomBase64Url(PKCE_VERIFIER_BYTES);
  const codeChallenge = hashSha256Base64Url(codeVerifier);

  return { codeChallenge, codeVerifier };
};

export const getMcpOAuthRedirectUri = (): string => {
  const publicUrl = env.PUBLIC_URL ?? env.BETTER_AUTH_URL;
  return new URL(
    FIRST_PARTY_OAUTH_CLIENTS.mcp_connector.redirect.path,
    publicUrl,
  ).toString();
};

export type McpClientRegistrationMode = "cimd" | "dcr" | "unsupported";

export type AuthorizationResponseRegistrationMode =
  "cimd" | "dcr" | "pre_registered" | "unknown";

type KnownAuthorizationResponseRegistrationMode = Exclude<
  AuthorizationResponseRegistrationMode,
  "unknown"
>;

export type AuthorizationResponseBinding =
  | {
      type: "issuer";
      expectedIssuer: string;
      registrationMode: AuthorizationResponseRegistrationMode;
      issSupportedAdvertised: true;
    }
  | {
      type: "redirect";
      bindingId: string;
      expectedIssuer: string;
      registrationMode: AuthorizationResponseRegistrationMode;
      issSupportedAdvertised: false;
    }
  | {
      type: "unbound";
      expectedIssuer: string;
      reason:
        | "no_issuer_support_shared_client"
        | "no_issuer_support_shared_redirect"
        | "state_without_binding";
      registrationMode: AuthorizationResponseRegistrationMode;
      issSupportedAdvertised: false;
    };

export const createAuthorizationResponseBinding = ({
  authorizationServer,
  registrationMode,
}: {
  authorizationServer: UpstreamAuthorizationServerMetadata;
  registrationMode: KnownAuthorizationResponseRegistrationMode;
}): AuthorizationResponseBinding => {
  if (
    authorizationServer.authorization_response_iss_parameter_supported === true
  ) {
    return {
      type: "issuer",
      expectedIssuer: authorizationServer.issuer,
      registrationMode,
      issSupportedAdvertised: true,
    };
  }

  return registrationMode === "cimd"
    ? {
        type: "unbound",
        expectedIssuer: authorizationServer.issuer,
        reason: "no_issuer_support_shared_client",
        registrationMode,
        issSupportedAdvertised: false,
      }
    : {
        type: "unbound",
        expectedIssuer: authorizationServer.issuer,
        reason: "no_issuer_support_shared_redirect",
        registrationMode,
        issSupportedAdvertised: false,
      };
};

export type AuthorizationResponseBindingVerdict =
  | { type: "accepted"; issPresent: boolean; issMatches: boolean | null }
  | {
      type: "would_refuse";
      reason: "issuer_absent" | "issuer_mismatch" | "binding_unavailable";
      issPresent: boolean;
      issMatches: boolean | null;
    };

export const evaluateAuthorizationResponseBinding = (
  binding: AuthorizationResponseBinding,
  response: { issuer: string | undefined },
): AuthorizationResponseBindingVerdict => {
  const issPresent = response.issuer !== undefined;
  const issMatches = issPresent
    ? response.issuer === binding.expectedIssuer
    : null;
  switch (binding.type) {
    case "issuer": {
      if (!issPresent) {
        return {
          type: "would_refuse",
          reason: "issuer_absent",
          issPresent,
          issMatches,
        };
      }
      return issMatches
        ? { type: "accepted", issPresent, issMatches }
        : {
            type: "would_refuse",
            reason: "issuer_mismatch",
            issPresent,
            issMatches,
          };
    }
    case "redirect":
      return { type: "accepted", issPresent, issMatches };
    case "unbound":
      return {
        type: "would_refuse",
        reason: "binding_unavailable",
        issPresent,
        issMatches,
      };
    default: {
      binding satisfies never;
      return panic("Unhandled authorization response binding");
    }
  }
};

export const observeAuthorizationResponseBinding = async <T>({
  binding,
  exchange,
  observe,
  response,
}: {
  binding: AuthorizationResponseBinding;
  exchange: () => Promise<T>;
  observe: (verdict: AuthorizationResponseBindingVerdict) => void;
  response: { issuer: string | undefined };
}): Promise<T> => {
  const verdict = evaluateAuthorizationResponseBinding(binding, response);
  if (Result.isError(Result.try(() => observe(verdict)))) {
    logger.warn("mcp.oauth.binding_observation_failed");
  }

  // This phase is observe-only: every verdict continues to the token exchange.
  return exchange();
};

// Client ID Metadata Documents are the MCP spec's preferred registration
// mechanism; Dynamic Client Registration is retained for authorization
// servers that have not adopted CIMD yet.
export const clientRegistrationMode = (
  authorizationServer: UpstreamAuthorizationServerMetadata,
): McpClientRegistrationMode => {
  if (authorizationServer.client_id_metadata_document_supported === true) {
    return "cimd";
  }
  if (authorizationServer.registration_endpoint) {
    return "dcr";
  }
  return "unsupported";
};

export const getMcpClientMetadataDocumentUrl = (): string => {
  const publicUrl = env.PUBLIC_URL ?? env.BETTER_AUTH_URL;
  return new URL(
    FIRST_PARTY_OAUTH_CLIENTS.mcp_connector.documentPath,
    publicUrl,
  ).toString();
};

export type McpClientMetadataDocument = {
  client_id: string;
  client_name: string;
  client_uri: string;
  grant_types: string[];
  redirect_uris: string[];
  response_types: string[];
  token_endpoint_auth_method: "none";
};

// draft-ietf-oauth-client-id-metadata-document: the document's `client_id`
// must equal the URL it is served from, and it must not carry any shared
// secret (stella is a public client; PKCE protects the code exchange).
export const buildMcpClientMetadataDocument =
  (): McpClientMetadataDocument => ({
    client_id: getMcpClientMetadataDocumentUrl(),
    client_name: "stella",
    client_uri: env.FRONTEND_URL,
    grant_types: ["authorization_code", "refresh_token"],
    redirect_uris: [getMcpOAuthRedirectUri()],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });

export const buildAuthorizeUrl = ({
  metadata,
  clientId,
  codeChallenge,
  connectorSlug,
  redirectUri,
  requestedScopes,
  state,
}: {
  metadata: BoundOAuthMetadata;
  clientId: string;
  codeChallenge: string;
  connectorSlug: string;
  redirectUri: string;
  requestedScopes: string[];
  state: string;
}): string => {
  const url = new URL(metadata.authorizationServer.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("resource", metadata.protectedResource.resource);

  if (requestedScopes.length > 0) {
    url.searchParams.set("scope", requestedScopes.join(" "));
  }

  url.searchParams.set("stella_connector", connectorSlug);

  return url.toString();
};

export type OAuthClientRegistrationRequest = {
  client_name: string;
  client_uri: string;
  grant_types: string[];
  redirect_uris: string[];
  response_types: string[];
  scope?: string;
  software_id: string;
  token_endpoint_auth_method: RegisteredClientAuthMethod;
};

/** How a client stella registers can authenticate at a token endpoint. */
type RegisteredClientAuthMethod = "none" | "client_secret_post";

type RegistrationCapabilities = Pick<
  UpstreamAuthorizationServerMetadata,
  "grant_types_supported" | "token_endpoint_auth_methods_supported"
>;

// A public client needs no secret to keep, so it is the choice wherever the
// server does not rule it out.
const registeredClientAuthMethod = ({
  token_endpoint_auth_methods_supported: supported,
}: RegistrationCapabilities): RegisteredClientAuthMethod =>
  supported !== undefined &&
  !supported.includes("none") &&
  supported.includes("client_secret_post")
    ? "client_secret_post"
    : "none";

const registeredGrantTypes = ({
  grant_types_supported: supported,
}: RegistrationCapabilities): string[] =>
  supported === undefined || supported.includes("refresh_token")
    ? ["authorization_code", "refresh_token"]
    : ["authorization_code"];

/**
 * The RFC 7591 registration body stella posts when it is the client. It asks
 * only for what the server's metadata says it offers.
 *
 * Exported so the registration census in
 * `tests/helpers/oauth-client-registration-fixtures.ts` builds the body from this
 * producer rather than carrying a copy, which would keep asserting a shape
 * stella had stopped sending.
 *
 * `contacts` is optional (RFC 7591 §2) and some authorization servers reject
 * an empty array as invalid metadata, so it is omitted rather than sent empty.
 */
export const buildOAuthClientRegistrationRequest = ({
  authorizationServer,
  clientUri,
  connectorSlug,
  redirectUri,
  requestedScopes,
}: {
  authorizationServer: RegistrationCapabilities;
  clientUri: string;
  connectorSlug: string;
  redirectUri: string;
  requestedScopes: string[];
}): OAuthClientRegistrationRequest => ({
  client_name: "stella",
  client_uri: clientUri,
  grant_types: registeredGrantTypes(authorizationServer),
  redirect_uris: [redirectUri],
  response_types: ["code"],
  software_id: `stella-${connectorSlug}`,
  token_endpoint_auth_method: registeredClientAuthMethod(authorizationServer),
  ...(requestedScopes.length > 0 ? { scope: requestedScopes.join(" ") } : {}),
});

/**
 * A third party's refusal or outage at its OAuth endpoint is its answer, not a
 * fault here. A successful response that does not parse breaks the endpoint's
 * contract, and a request this client refused to send or finish (its URL policy,
 * its size limit) never got that answer, so both stay internal failures that
 * are reported.
 */
const oauthEndpointFailureCode = (
  cause: unknown,
): "internal_error" | "upstream_unavailable" =>
  cause instanceof SyntaxError ||
  v.isValiError(cause) ||
  (SafeOutboundFetchError.is(cause) && !isOutboundTransportFailure(cause))
    ? "internal_error"
    : "upstream_unavailable";

const registrationErrorSchema = v.object({
  error: v.picklist(REGISTRATION_REFUSAL_REASONS),
});

const registrationRefusalReason = ({
  body,
}: FetchBoundaryError): RegistrationRefusalReason | undefined =>
  body === undefined
    ? undefined
    : Result.try(
        () => v.parse(registrationErrorSchema, JSON.parse(body)).error,
      ).unwrapOr(undefined);

/**
 * RFC 7591 answers every refused registration with an error status. The
 * request follows the server's own metadata, so what it still refuses (a
 * redirect host outside its allowlist, a client it does not approve, an
 * unauthorized caller) is its policy: no retry changes it, only whoever
 * configures the connector or its authorization server can. A retry-later
 * status and every other failure keep the endpoint failure code.
 */
const registrationFailure = (
  error: McpDiscoveryError,
): HandlerError<409 | 502> => {
  const { cause } = error;
  if (
    cause instanceof FetchBoundaryError &&
    cause.status !== undefined &&
    !isRetryLaterStatus(cause.status)
  ) {
    const reason = registrationRefusalReason(cause);
    return new HandlerError({
      status: 409,
      code: MCP_OAUTH_REGISTRATION_REFUSED_CODE,
      message:
        "The connector's authorization server refused to register stella",
      cause:
        reason === undefined
          ? error
          : new McpDiscoveryError({
              message: "The authorization server refused the registration",
              reason,
              cause: error,
            }),
    });
  }
  return new HandlerError({
    status: 502,
    code: oauthEndpointFailureCode(cause),
    message: "Failed to register stella with MCP authorization server",
    cause: error,
  });
};

export const registerOAuthClient = async ({
  metadata,
  permit,
  dependencies = DEFAULT_OAUTH_DISCOVERY_DEPENDENCIES,
  connectorSlug,
  redirectUri,
  requestedScopes,
}: {
  metadata: BoundOAuthMetadata;
  permit: ThirdPartyOutboundPermit;
  dependencies?: OAuthDependencyOverrides;
  connectorSlug: string;
  redirectUri: string;
  requestedScopes: string[];
}): Promise<Result<RegisteredOAuthClient, HandlerError<409 | 502>>> => {
  const { authorizationServer } = metadata;
  if (!authorizationServer.registration_endpoint) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        message:
          "MCP authorization server does not support dynamic registration",
      }),
    );
  }

  const registrationBody = buildOAuthClientRegistrationRequest({
    authorizationServer,
    clientUri: env.FRONTEND_URL,
    connectorSlug,
    redirectUri,
    requestedScopes,
  });

  const response = await fetchJson({
    dependencies: { ...dependencies, permit },
    init: {
      body: JSON.stringify(registrationBody),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    },
    schema: dynamicClientRegistrationResponseSchema,
    url: new URL(authorizationServer.registration_endpoint),
  });

  if (Result.isError(response)) {
    return Result.err(registrationFailure(response.error));
  }

  return Result.ok({
    clientId: response.value.client_id,
    clientSecret: response.value.client_secret ?? null,
    registrationResponse: redactMcpOAuthRegistrationResponse(response.value),
  });
};

export const exchangeAuthorizationCode = async ({
  metadata,
  permit,
  dependencies = DEFAULT_OAUTH_DISCOVERY_DEPENDENCIES,
  clientId,
  clientSecret,
  code,
  codeVerifier,
  responseIssuer,
  redirectUri,
}: {
  metadata: BoundOAuthMetadata;
  permit: ThirdPartyOutboundPermit;
  dependencies?: OAuthDependencyOverrides;
  clientId: string;
  clientSecret: ClientSecret | null;
  code: string;
  codeVerifier: string;
  responseIssuer: string | undefined;
  redirectUri: string;
}): Promise<Result<TokenResponse, HandlerError<502>>> => {
  if (
    (responseIssuer !== undefined ||
      metadata.authorizationServer
        .authorization_response_iss_parameter_supported === true) &&
    responseIssuer !== metadata.authorizationServer.issuer
  ) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: "internal_error",
        message: "MCP authorization response issuer does not match",
      }),
    );
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    resource: metadata.protectedResource.resource,
  });

  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  const token = await fetchJson({
    dependencies: { ...dependencies, permit },
    init: {
      body,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    },
    schema: tokenResponseSchema,
    url: new URL(metadata.authorizationServer.token_endpoint),
  });

  if (Result.isError(token)) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: oauthEndpointFailureCode(token.error.cause),
        message: "Failed to exchange MCP authorization code",
        cause: token.error,
      }),
    );
  }

  return Result.ok(token.value);
};

export const refreshOAuthToken = async ({
  metadata,
  permit,
  dependencies = DEFAULT_OAUTH_DISCOVERY_DEPENDENCIES,
  clientId,
  clientSecret,
  refreshToken,
}: {
  metadata: BoundOAuthMetadata;
  permit: ThirdPartyOutboundPermit;
  dependencies?: OAuthDependencyOverrides;
  clientId: string;
  clientSecret: ClientSecret | null;
  refreshToken: RefreshToken;
}): Promise<Result<TokenResponse, HandlerError<500 | 502>>> => {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
    resource: metadata.protectedResource.resource,
  });

  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  const token = await fetchJson({
    dependencies: { ...dependencies, permit },
    init: {
      body,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      method: "POST",
    },
    schema: tokenResponseSchema,
    url: new URL(metadata.authorizationServer.token_endpoint),
  });

  if (Result.isError(token)) {
    const cause = token.error.cause;
    const errorBody =
      cause instanceof FetchBoundaryError && cause.status === 400
        ? cause.body
        : undefined;
    const oauthError =
      errorBody === undefined || errorBody.length === 0
        ? null
        : Result.try(() =>
            v.parse(v.object({ error: v.string() }), JSON.parse(errorBody)),
          );
    const message = "Failed to refresh MCP access token";
    const code = refreshFailureCode(cause, oauthError);
    return Result.err(
      code === null
        ? new HandlerError({ status: 500, message, cause: token.error })
        : new HandlerError({ status: 502, code, message, cause: token.error }),
    );
  }

  return Result.ok(token.value);
};

/**
 * A refused grant needs a new authorization and any other 4xx refusal new
 * credentials or configuration, so neither is retried. A retry-later status or
 * a transport failure is an upstream outage worth retrying. A successful
 * response that does not parse breaks the endpoint's contract: `null`, so it
 * stays an internal failure that is reported rather than retried.
 */
const refreshFailureCode = (
  cause: unknown,
  oauthError: Result<{ error: string }, unknown> | null,
): HandlerErrorCode | null => {
  if (
    oauthError !== null &&
    Result.isOk(oauthError) &&
    oauthError.value.error === "invalid_grant"
  ) {
    return MCP_OAUTH_INVALID_GRANT_CODE;
  }
  if (cause instanceof SyntaxError || v.isValiError(cause)) {
    return null;
  }
  const status = cause instanceof FetchBoundaryError ? cause.status : undefined;
  if (status !== undefined && !isRetryLaterStatus(status)) {
    return MCP_OAUTH_REFRESH_REFUSED_CODE;
  }
  return "upstream_unavailable";
};

const revocationEndpointSchema = v.pipe(v.string(), v.url());

/**
 * The RFC 7009 revocation endpoint the authorization server advertises, when
 * it is HTTPS and on the issuer's domain or an origin the connector's approval
 * confirmed; tokens are never sent anywhere else. `null` when none qualifies.
 */
export const oauthRevocationEndpoint = ({
  confirmedEndpointOrigins,
  metadata,
}: {
  confirmedEndpointOrigins: readonly string[];
  metadata: BoundOAuthMetadata;
}): URL | null => {
  const advertised = v.safeParse(
    revocationEndpointSchema,
    metadata.authorizationServer["revocation_endpoint"],
  );
  if (!advertised.success) {
    return null;
  }
  const endpoint = new URL(advertised.output);
  if (endpoint.protocol !== "https:") {
    return null;
  }
  return oauthDomainsMatch(
    metadata.authorizationServer.issuer,
    endpoint.origin,
  ) || confirmedEndpointOrigins.includes(endpoint.origin)
    ? endpoint
    : null;
};

type RevocableToken =
  | { token: RefreshToken; tokenTypeHint: "refresh_token" }
  | { token: AccessToken; tokenTypeHint: "access_token" };

/**
 * Revoke one token at an RFC 7009 endpoint, authenticating the client the way
 * the token endpoint calls do (public client id, or `client_secret_post` when
 * the registration issued a secret).
 */
export const revokeOAuthToken = async ({
  clientId,
  clientSecret,
  dependencies = DEFAULT_OAUTH_DISCOVERY_DEPENDENCIES,
  endpoint,
  permit,
  revocable,
}: {
  clientId: string;
  clientSecret: ClientSecret | null;
  dependencies?: OAuthDependencyOverrides;
  endpoint: URL;
  permit: ThirdPartyOutboundPermit;
  revocable: RevocableToken;
}): Promise<Result<void, HandlerError<502>>> => {
  const body = new URLSearchParams({
    token: revocable.token,
    token_type_hint: revocable.tokenTypeHint,
    client_id: clientId,
  });
  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  const response = await fetchJson({
    dependencies: { ...dependencies, permit },
    init: {
      body,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      maxBytes: OAUTH_REVOCATION_MAX_BYTES,
      method: "POST",
    },
    schema: RESPONSE_BODY_IGNORED,
    url: endpoint,
  });
  if (Result.isError(response)) {
    return Result.err(
      new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        message: "MCP token revocation request failed",
        cause: response.error,
      }),
    );
  }
  return Result.ok(undefined);
};

const discoverAuthorizationServer = async (
  authorizationServerUrl: string,
  dependencies: OAuthDiscoveryDependencies,
): Promise<Result<UpstreamAuthorizationServerMetadata, HandlerError<502>>> => {
  for (const metadataUrl of authorizationServerMetadataUrls(
    new URL(authorizationServerUrl),
  )) {
    const result = await fetchJson({
      dependencies,
      schema: authorizationServerMetadataSchema,
      url: metadataUrl,
    });
    if (Result.isOk(result)) {
      if (result.value.issuer !== authorizationServerUrl) {
        return Result.err(
          new HandlerError({
            status: 502,
            code: MCP_OAUTH_BINDING_FAILURE_CODE,
            message:
              "MCP authorization server metadata does not match the selected issuer",
          }),
        );
      }
      const safeMetadata = await validateAuthorizationServerMetadata(
        result.value,
        dependencies,
      );
      if (Result.isError(safeMetadata)) {
        return Result.err(safeMetadata.error);
      }
      return Result.ok(result.value);
    }
  }

  return Result.err(
    new HandlerError({
      status: 502,
      code: "upstream_unavailable",
      message: "MCP authorization server metadata could not be discovered",
    }),
  );
};

const validateAuthorizationServerMetadata = async (
  metadata: UpstreamAuthorizationServerMetadata,
  dependencies: OAuthDiscoveryDependencies,
): Promise<Result<void, HandlerError<502>>> => {
  const urls = [
    metadata.issuer,
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
  ].filter((url) => url !== undefined);

  // At most four endpoints, each validated independently: resolve them in one
  // round instead of paying a DNS round-trip per URL. The first unsafe URL
  // still decides the result.
  const validations = await Promise.all(
    urls.map(
      async (url) => await dependencies.validateOutboundFetchTarget(url),
    ),
  );
  for (const validation of validations) {
    if (Result.isError(validation)) {
      return Result.err(
        new HandlerError({
          status: 502,
          code: "internal_error",
          message: "MCP authorization server metadata contains an unsafe URL",
          cause: validation.error,
        }),
      );
    }
  }

  return Result.ok(undefined);
};

export const tokenExpiresAt = (token: TokenResponse): Date | null => {
  if (token.expires_in === undefined || token.expires_in <= 0) {
    return null;
  }

  return new Date(
    Temporal.Now.instant().epochMilliseconds + token.expires_in * 1000,
  );
};

export const pickRequestedScopes = ({
  connectorScopes,
  protectedResource,
}: {
  connectorScopes: string[] | null;
  protectedResource: ProtectedResourceMetadata;
}): string[] => {
  if (connectorScopes && connectorScopes.length > 0) {
    return connectorScopes;
  }

  return arrayOrEmpty(protectedResource.scopes_supported);
};
