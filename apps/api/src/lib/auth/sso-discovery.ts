import type { OIDCConfig } from "@better-auth/sso";
import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import type { TestOidcSsoProviderResponse } from "@stll/api-contract/sso";
import { declareFingerprintFields } from "@stll/errors";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { classifyEntraIssuer } from "@/api/lib/auth/microsoft-identity";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";

const trimTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
};

const OIDC_DISCOVERY_TIMEOUT_MS = 8000;
const OIDC_DISCOVERY_MAX_BYTES = 256 * 1024;
const OIDC_WELL_KNOWN_SUFFIX = "/.well-known/openid-configuration";

export class OidcDiscoveryError extends TaggedError("oidc_discovery_error")<{
  message: string;
  reason:
    | "invalid_url"
    | "fetch_failed"
    | "invalid_document"
    | "issuer_mismatch"
    | "unsupported_issuer";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const httpsEndpointSchema = v.pipe(
  v.string(),
  v.trim(),
  v.url(),
  v.check((url) => new URL(url).protocol === "https:"),
);

const discoveryDocumentSchema = v.looseObject({
  issuer: v.pipe(v.string(), v.minLength(1)),
  authorization_endpoint: httpsEndpointSchema,
  token_endpoint: httpsEndpointSchema,
  jwks_uri: httpsEndpointSchema,
  token_endpoint_auth_methods_supported: v.optional(v.array(v.string())),
});

/** How the client authenticates at the token endpoint with its secret. */
type ClientSecretAuthentication = "client_secret_basic" | "client_secret_post";

/**
 * The client-secret method the provider supports, preferring HTTP Basic;
 * OIDC Discovery makes Basic the default when the document names none.
 */
const clientSecretAuthentication = (
  supported: readonly string[] | undefined,
): ClientSecretAuthentication | undefined => {
  if (
    supported === undefined ||
    supported.length === 0 ||
    supported.includes("client_secret_basic")
  ) {
    return "client_secret_basic";
  }
  return supported.includes("client_secret_post")
    ? "client_secret_post"
    : undefined;
};

/**
 * A provider's discovered configuration. The issuer is the document's own,
 * verbatim, because ID tokens are checked against it exactly. Sign-in uses
 * the stored endpoints: the SSO plugin refuses to rediscover them at run time
 * from any origin outside the auth trusted origins, and those are this app's
 * own origins only. A user-info endpoint the document names is left out on
 * purpose (see `createOrganizationOidcProvider`). `claimMapping` names the ID
 * token claims the plugin reads where they differ from its defaults.
 */
export type OidcDiscovery = TestOidcSsoProviderResponse & {
  tokenEndpointAuthentication: ClientSecretAuthentication;
  claimMapping?: OidcClaimMapping;
};

type OidcClaimMapping = NonNullable<OIDCConfig["mapping"]>;

/**
 * Entra ID never sends `email_verified`; `xms_edov` says the address's domain
 * is verified by the tenant the account lives in. The plugin pins the token
 * to the stored issuer, so the claim is read only from the one tenant the
 * issuer names. Every other field keeps the plugin default.
 */
const ENTRA_TENANT_CLAIM_MAPPING = {
  emailVerified: "xms_edov",
} as const satisfies OidcClaimMapping;

const UNSUPPORTED_ENTRA_ISSUER_MESSAGE =
  "Microsoft Entra ID needs the tenant's own issuer: https://login.microsoftonline.com/<Directory (tenant) ID>/v2.0";

const normalizeIssuer = (value: string): string =>
  trimTrailingSlashes(value.trim());

export const deriveDiscoveryEndpoint = (
  issuer: string,
  explicitDiscoveryEndpoint?: string,
): Result<string, OidcDiscoveryError> => {
  const candidate =
    explicitDiscoveryEndpoint !== undefined &&
    explicitDiscoveryEndpoint.trim() !== ""
      ? explicitDiscoveryEndpoint.trim()
      : `${normalizeIssuer(issuer)}${OIDC_WELL_KNOWN_SUFFIX}`;

  const parsed = Result.try({
    try: () => new URL(candidate),
    catch: () =>
      new OidcDiscoveryError({
        message: "OIDC discovery URL is not valid",
        reason: "invalid_url",
      }),
  });
  if (parsed.isErr()) {
    return Result.err(parsed.error);
  }
  if (parsed.value.protocol !== "https:") {
    return Result.err(
      new OidcDiscoveryError({
        message: "OIDC issuer and discovery URLs must use HTTPS",
        reason: "invalid_url",
      }),
    );
  }
  return Result.ok(parsed.value.toString());
};

type ProbeOidcDiscoveryOptions = {
  issuer: string;
  discoveryEndpoint?: string;
  permit: ThirdPartyOutboundPermit;
  fetchBytes?: typeof safeOutboundFetchBytes;
};

/**
 * Fetches and validates an OIDC discovery document through the SSRF-checked
 * outbound fetch pipeline. Verifies the returned `issuer` matches the
 * configured issuer, that the authorization, token and JWKS endpoints exist
 * over HTTPS, and that the token endpoint accepts a client secret.
 */
export const probeOidcDiscovery = async ({
  issuer,
  discoveryEndpoint,
  permit,
  fetchBytes = safeOutboundFetchBytes,
}: ProbeOidcDiscoveryOptions): Promise<
  Result<OidcDiscovery, OidcDiscoveryError>
> => {
  const issuerParsed = Result.try({
    try: () => new URL(issuer),
    catch: () =>
      new OidcDiscoveryError({
        message: "OIDC issuer URL is not valid",
        reason: "invalid_url",
      }),
  });
  if (issuerParsed.isErr() || issuerParsed.value.protocol !== "https:") {
    return Result.err(
      new OidcDiscoveryError({
        message: "OIDC issuer URL must use HTTPS",
        reason: "invalid_url",
      }),
    );
  }

  // A provider signs in one Entra ID tenant: a multi-tenant or v1.0 issuer
  // would leave the tenant unpinned, since the plugin pins exactly the
  // stored issuer.
  if (
    classifyEntraIssuer(normalizeIssuer(issuer)).type === "not_tenant_specific"
  ) {
    return Result.err(
      new OidcDiscoveryError({
        message: UNSUPPORTED_ENTRA_ISSUER_MESSAGE,
        reason: "unsupported_issuer",
      }),
    );
  }

  const endpointResult = deriveDiscoveryEndpoint(issuer, discoveryEndpoint);
  if (endpointResult.isErr()) {
    return Result.err(endpointResult.error);
  }

  const response = await fetchBytes({
    url: endpointResult.value,
    permit,
    maxBytes: OIDC_DISCOVERY_MAX_BYTES,
    timeout: { type: "headers", ms: OIDC_DISCOVERY_TIMEOUT_MS },
    headers: { accept: "application/json" },
  });
  if (response.isErr()) {
    return Result.err(
      new OidcDiscoveryError({
        message: "Could not fetch the OIDC discovery document",
        reason: "fetch_failed",
      }),
    );
  }
  if (response.value.status < 200 || response.value.status >= 300) {
    return Result.err(
      new OidcDiscoveryError({
        message: `OIDC discovery endpoint returned HTTP ${response.value.status}`,
        reason: "fetch_failed",
      }),
    );
  }

  const decoded = Result.try({
    try: (): unknown =>
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(response.value.body),
      ),
    catch: () =>
      new OidcDiscoveryError({
        message: "OIDC discovery response is not valid JSON",
        reason: "invalid_document",
      }),
  });
  if (decoded.isErr()) {
    return Result.err(decoded.error);
  }

  const parsed = v.safeParse(discoveryDocumentSchema, decoded.value);
  if (!parsed.success) {
    return Result.err(
      new OidcDiscoveryError({
        message:
          "OIDC discovery document is missing required HTTPS endpoints (issuer, authorization_endpoint, token_endpoint, jwks_uri)",
        reason: "invalid_document",
      }),
    );
  }

  if (normalizeIssuer(parsed.output.issuer) !== normalizeIssuer(issuer)) {
    return Result.err(
      new OidcDiscoveryError({
        message:
          "Discovery document issuer does not match the configured issuer",
        reason: "issuer_mismatch",
      }),
    );
  }

  const tokenEndpointAuthentication = clientSecretAuthentication(
    parsed.output.token_endpoint_auth_methods_supported,
  );
  if (tokenEndpointAuthentication === undefined) {
    return Result.err(
      new OidcDiscoveryError({
        message:
          "OIDC token endpoint accepts neither client_secret_basic nor client_secret_post",
        reason: "invalid_document",
      }),
    );
  }

  const discovered = {
    issuer: parsed.output.issuer,
    discoveryEndpoint: endpointResult.value,
    authorizationEndpoint: parsed.output.authorization_endpoint,
    tokenEndpoint: parsed.output.token_endpoint,
    jwksUri: parsed.output.jwks_uri,
    tokenEndpointAuthentication,
  };
  // The stored issuer is the document's own, so classify that one.
  const entraIssuer = classifyEntraIssuer(parsed.output.issuer);
  switch (entraIssuer.type) {
    case "not_entra":
      return Result.ok(discovered);
    case "tenant":
      return Result.ok({
        ...discovered,
        claimMapping: ENTRA_TENANT_CLAIM_MAPPING,
      });
    case "not_tenant_specific":
      return Result.err(
        new OidcDiscoveryError({
          message: UNSUPPORTED_ENTRA_ISSUER_MESSAGE,
          reason: "unsupported_issuer",
        }),
      );
    default:
      entraIssuer satisfies never;
      return panic("Unhandled Entra ID issuer kind");
  }
};
