import { Result } from "better-result";
import * as v from "valibot";

import { ConfigurationError } from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The invariants a stored OIDC provider configuration must keep, checked on
 * every write and every read of the sealed column, so a row that breaks one
 * can neither be stored nor used to sign anyone in:
 *
 * - `overrideUserInfo` is never on: an identity provider never rewrites the
 *   local email, name or picture of the account it signs in.
 * - `pkce` is on: the authorization code is bound to the sign-in that asked
 *   for it.
 * - `allowIdpInitiated` is never on: a sign-in starts here, so its state
 *   carries the nonce the ID token must repeat. The plugin restarts an
 *   identity-provider-initiated callback without that nonce, so it could
 *   never complete.
 */
export const admitSsoOidcConfig = (
  json: string,
): Result<string, ConfigurationError> => {
  const parsed = Result.try({
    try: (): unknown => JSON.parse(json),
    catch: () =>
      new ConfigurationError({
        message: "SSO provider configuration is not valid JSON",
      }),
  });
  if (Result.isError(parsed)) {
    return Result.err(parsed.error);
  }
  const config = parsed.value;
  if (!isRecord(config)) {
    return Result.err(
      new ConfigurationError({
        message: "SSO provider configuration is not an object",
      }),
    );
  }
  if (
    config["overrideUserInfo"] !== undefined &&
    config["overrideUserInfo"] !== false
  ) {
    return Result.err(
      new ConfigurationError({
        message: "SSO provider configuration may not override user profiles",
      }),
    );
  }
  if (config["pkce"] !== true) {
    return Result.err(
      new ConfigurationError({
        message: "SSO provider configuration must require PKCE",
      }),
    );
  }
  if (
    config["allowIdpInitiated"] !== undefined &&
    config["allowIdpInitiated"] !== false
  ) {
    return Result.err(
      new ConfigurationError({
        message:
          "SSO provider configuration may not allow identity-provider-initiated sign-in",
      }),
    );
  }
  return Result.ok(json);
};

const storedOidcEndpointsSchema = v.object({
  authorizationEndpoint: v.exactOptional(v.string()),
  tokenEndpoint: v.exactOptional(v.string()),
  jwksEndpoint: v.exactOptional(v.string()),
});

/**
 * Whether a stored OIDC configuration lacks the endpoints sign-in needs, as
 * the plugin's `needsRuntimeDiscovery` decides it: each one present and
 * non-empty. The plugin would rediscover missing ones, and it refuses
 * discovery from any origin outside the auth trusted origins (this app's own),
 * so such a provider can never sign anyone in.
 */
export const lacksStoredOidcEndpoints = (json: string): boolean => {
  const parsed = Result.try((): unknown => JSON.parse(json));
  if (parsed.isErr()) {
    return true;
  }
  const endpoints = v.safeParse(storedOidcEndpointsSchema, parsed.value);
  return (
    !endpoints.success ||
    !endpoints.output.authorizationEndpoint ||
    !endpoints.output.tokenEndpoint ||
    !endpoints.output.jwksEndpoint
  );
};

/**
 * What a new or rewritten OIDC provider configuration must also keep: the
 * endpoints sign-in needs, stored since creation runs discovery through the
 * SSRF-checked probe. Checked on write only: a row stored before endpoints
 * were required stays readable, so sign-in can refuse it with a code that
 * asks an administrator to set the connection up again.
 */
export const admitNewSsoOidcConfig = (
  json: string,
): Result<string, ConfigurationError> =>
  admitSsoOidcConfig(json).andThen((admitted) =>
    lacksStoredOidcEndpoints(admitted)
      ? Result.err(
          new ConfigurationError({
            message:
              "SSO provider configuration must store its authorization, token and JWKS endpoints",
          }),
        )
      : Result.ok(admitted),
  );

/**
 * The invariants a stored SAML 2.0 provider configuration must keep, checked
 * on every write and every read of the sealed column:
 *
 * - `entryPoint` is an HTTPS URL.
 * - `cert` is a non-empty signing certificate.
 * - `wantAssertionsSigned` is true: unsigned SAML assertions are never admitted.
 * - `overrideUserInfo` is never on.
 * - `allowIdpInitiated` is never on (SAML2Int hardened: SP-initiated only).
 */
export const admitSsoSamlConfig = (
  json: string,
): Result<string, ConfigurationError> => {
  const parsed = Result.try({
    try: (): unknown => JSON.parse(json),
    catch: () =>
      new ConfigurationError({
        message: "SAML provider configuration is not valid JSON",
      }),
  });
  if (Result.isError(parsed)) {
    return Result.err(parsed.error);
  }
  const config = parsed.value;
  if (!isRecord(config)) {
    return Result.err(
      new ConfigurationError({
        message: "SAML provider configuration is not an object",
      }),
    );
  }
  if (
    typeof config["entryPoint"] !== "string" ||
    !config["entryPoint"].startsWith("https://")
  ) {
    return Result.err(
      new ConfigurationError({
        message: "SAML provider entryPoint must be an HTTPS URL",
      }),
    );
  }
  if (
    typeof config["cert"] !== "string" ||
    config["cert"].trim().length === 0
  ) {
    return Result.err(
      new ConfigurationError({
        message: "SAML provider configuration must include an IdP certificate",
      }),
    );
  }
  if (config["wantAssertionsSigned"] !== true) {
    return Result.err(
      new ConfigurationError({
        message: "SAML provider configuration must require signed assertions",
      }),
    );
  }
  if (
    config["overrideUserInfo"] !== undefined &&
    config["overrideUserInfo"] !== false
  ) {
    return Result.err(
      new ConfigurationError({
        message: "SAML provider configuration may not override user profiles",
      }),
    );
  }
  if (
    config["allowIdpInitiated"] !== undefined &&
    config["allowIdpInitiated"] !== false
  ) {
    return Result.err(
      new ConfigurationError({
        message:
          "SAML provider configuration may not allow identity-provider-initiated sign-in",
      }),
    );
  }
  return Result.ok(json);
};

/**
 * The Name ID formats a SAML provider may ask its identity provider for: the
 * plugin puts `identifierFormat` in the AuthnRequest's `NameIDPolicy` and in
 * the service-provider metadata.
 */
export const SAML_NAME_ID_FORMAT = {
  persistent: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
  emailAddress: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
} as const;

export type SamlNameIdFormat =
  (typeof SAML_NAME_ID_FORMAT)[keyof typeof SAML_NAME_ID_FORMAT];

const SAML_NAME_ID_FORMATS: ReadonlySet<string> = new Set(
  Object.values(SAML_NAME_ID_FORMAT),
);

/**
 * What a new or rewritten SAML provider configuration must also keep: an
 * explicit `identifierFormat`, one of {@link SAML_NAME_ID_FORMAT}. Without one
 * the plugin asks for an email-address Name ID, which an identity provider
 * fills with a sign-in name that can change or be reassigned, and the account
 * is keyed on it. Checked on write only, like the OIDC endpoints.
 */
export const admitNewSsoSamlConfig = (
  json: string,
): Result<string, ConfigurationError> =>
  admitSsoSamlConfig(json).andThen((admitted) => {
    const parsed = Result.try((): unknown => JSON.parse(admitted));
    const format =
      parsed.isOk() && isRecord(parsed.value)
        ? parsed.value["identifierFormat"]
        : undefined;
    return typeof format === "string" && SAML_NAME_ID_FORMATS.has(format)
      ? Result.ok(admitted)
      : Result.err(
          new ConfigurationError({
            message:
              "SAML provider configuration must name the Name ID format it asks for",
          }),
        );
  });
