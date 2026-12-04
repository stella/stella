import { panic, Result } from "better-result";
import * as v from "valibot";

import type { SealedTextAdmission } from "@/api/db/columns";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The one owner of an SSO provider's stored configuration. A configuration is
 * parsed here, once per read or write, into a typed value: the sealed columns
 * hold only the branded JSON these parsers produce, so a raw string or a
 * hand-built object never reaches them. The stored value stays the plugin's
 * JSON text, byte for byte: `@better-auth/sso` reads the column itself and
 * parses it on its own.
 */

/**
 * The message an object schema gives a required key its input lacks. Valibot
 * raises that issue on the object rather than on the key's schema, so the
 * object repeats the message the key's own schema gives a wrong value; any
 * other object-level issue gets `otherwise`.
 */
const requiredKeyMessage =
  (entries: v.ObjectEntries, otherwise: string) =>
  (issue: v.BaseIssue<unknown>): string => {
    const key = issue.path?.at(-1)?.key;
    const entry =
      typeof key === "string" && Object.hasOwn(entries, key)
        ? entries[key]
        : undefined;
    return entry !== undefined &&
      "message" in entry &&
      typeof entry.message === "string"
      ? entry.message
      : otherwise;
  };

/** An object whose unknown keys pass through: they are the plugin's own. */
const pluginObject = <const TEntries extends v.ObjectEntries>(
  entries: TEntries,
  otherwise: string,
) => v.looseObject(entries, requiredKeyMessage(entries, otherwise));

/** `schema`, read from the JSON text a sealed column holds. */
const storedJson = <const TSchema extends v.GenericSchema>(
  schema: TSchema,
  messages: { notJson: string; notObject: string },
) =>
  v.pipe(
    v.string(),
    v.parseJson(undefined, messages.notJson),
    v.check(isRecord, messages.notObject),
    schema,
  );

/** The first issue's message; every parse here runs with `abortEarly`. */
const configurationError = (issues: readonly v.BaseIssue<unknown>[]) =>
  new ConfigurationError({
    message: issues.at(0)?.message ?? panic("a failed parse reports an issue"),
  });

const OIDC_MESSAGE = {
  notJson: "SSO provider configuration is not valid JSON",
  notObject: "SSO provider configuration is not an object",
  overridesProfiles:
    "SSO provider configuration may not override user profiles",
  noPkce: "SSO provider configuration must require PKCE",
  idpInitiated:
    "SSO provider configuration may not allow identity-provider-initiated sign-in",
  noEndpoints:
    "SSO provider configuration must store its authorization, token and JWKS endpoints",
} as const;

/**
 * The invariants every stored OIDC provider configuration keeps, on every
 * write and every read of the sealed column, so a row that breaks one can
 * neither be stored nor used to sign anyone in:
 *
 * - `overrideUserInfo` is never on: an identity provider never rewrites the
 *   local email, name or picture of the account it signs in.
 * - `pkce` is on: the authorization code is bound to the sign-in that asked
 *   for it.
 * - `allowIdpInitiated` is never on: a sign-in starts here, so its state
 *   carries the nonce the ID token must repeat. The plugin restarts an
 *   identity-provider-initiated callback without that nonce, so it could
 *   never complete.
 *
 * The other typed fields are read for the settings summary only: a wrong
 * type there reads as absent, never as a refusal.
 */
const ssoOidcConfigSchema = pluginObject(
  {
    overrideUserInfo: v.exactOptional(
      v.literal(false, OIDC_MESSAGE.overridesProfiles),
    ),
    pkce: v.literal(true, OIDC_MESSAGE.noPkce),
    allowIdpInitiated: v.exactOptional(
      v.literal(false, OIDC_MESSAGE.idpInitiated),
    ),
    clientId: v.fallback(v.optional(v.string()), undefined),
    clientSecret: v.fallback(v.optional(v.string()), undefined),
    discoveryEndpoint: v.fallback(v.optional(v.string()), undefined),
    scopes: v.fallback(v.optional(v.array(v.unknown())), undefined),
  },
  OIDC_MESSAGE.notObject,
);

const storedOidcConfigSchema = storedJson(ssoOidcConfigSchema, OIDC_MESSAGE);

const oidcEndpoint = v.pipe(
  v.string(OIDC_MESSAGE.noEndpoints),
  v.nonEmpty(OIDC_MESSAGE.noEndpoints),
);

/**
 * The endpoints sign-in needs, each present and non-empty, as the plugin's
 * `needsRuntimeDiscovery` decides it. The plugin would rediscover missing
 * ones, and it refuses discovery from any origin outside the auth trusted
 * origins (this app's own), so a provider without them can never sign anyone
 * in. Required on every new write, since creation runs discovery through the
 * SSRF-checked probe; a row stored before they were required still reads.
 */
const oidcEndpointsSchema = pluginObject(
  {
    authorizationEndpoint: oidcEndpoint,
    tokenEndpoint: oidcEndpoint,
    jwksEndpoint: oidcEndpoint,
  },
  OIDC_MESSAGE.noEndpoints,
);

const ssoOidcConfigJsonSchema = v.pipe(
  v.string(),
  v.brand("SsoOidcConfigJson"),
);

type SsoOidcConfigJson = v.InferOutput<typeof ssoOidcConfigJsonSchema>;

type SsoOidcConfig = v.InferOutput<typeof ssoOidcConfigSchema>;

/**
 * A stored OIDC configuration. `endpoints_missing` is a row stored before
 * endpoints were required: it stays readable, and sign-in refuses it with a
 * code that asks an administrator to set the connection up again.
 */
type ParsedSsoOidcConfig =
  | { type: "usable"; json: SsoOidcConfigJson; config: SsoOidcConfig }
  | {
      type: "endpoints_missing";
      json: SsoOidcConfigJson;
      config: SsoOidcConfig;
    };

/** Parses a stored OIDC configuration; every reader goes through here. */
export const parseSsoOidcConfig = (
  json: string,
): Result<ParsedSsoOidcConfig, ConfigurationError> => {
  const parsed = v.safeParse(storedOidcConfigSchema, json, {
    abortEarly: true,
  });
  if (!parsed.success) {
    return Result.err(configurationError(parsed.issues));
  }
  const admitted = v.parse(ssoOidcConfigJsonSchema, json);
  return Result.ok(
    v.is(oidcEndpointsSchema, parsed.output)
      ? { type: "usable", json: admitted, config: parsed.output }
      : { type: "endpoints_missing", json: admitted, config: parsed.output },
  );
};

/** Admits a new or rewritten OIDC configuration: only a usable one. */
const admitNewSsoOidcConfig = (
  json: string,
): Result<SsoOidcConfigJson, ConfigurationError> =>
  parseSsoOidcConfig(json).andThen((parsed) => {
    switch (parsed.type) {
      case "usable":
        return Result.ok(parsed.json);
      case "endpoints_missing":
        return Result.err(
          new ConfigurationError({ message: OIDC_MESSAGE.noEndpoints }),
        );
      default:
        parsed satisfies never;
        return panic("unknown stored OIDC configuration state");
    }
  });

/** Encodes a new OIDC configuration into the JSON the column stores. */
export const encodeNewSsoOidcConfig = (
  config: v.InferInput<typeof ssoOidcConfigSchema> &
    v.InferInput<typeof oidcEndpointsSchema>,
): Result<SsoOidcConfigJson, ConfigurationError> =>
  admitNewSsoOidcConfig(JSON.stringify(config));

/** How the sealed `oidc_config` column parses what it reads and writes. */
export const SSO_OIDC_CONFIG_ADMISSION = {
  read: (json) => parseSsoOidcConfig(json).map((parsed) => parsed.json),
  write: admitNewSsoOidcConfig,
} satisfies SealedTextAdmission<SsoOidcConfigJson>;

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

const SAML_MESSAGE = {
  notJson: "SAML provider configuration is not valid JSON",
  notObject: "SAML provider configuration is not an object",
  entryPoint: "SAML provider entryPoint must be an HTTPS URL",
  cert: "SAML provider configuration must include an IdP certificate",
  unsignedAssertions:
    "SAML provider configuration must require signed assertions",
  overridesProfiles:
    "SAML provider configuration may not override user profiles",
  idpInitiated:
    "SAML provider configuration may not allow identity-provider-initiated sign-in",
  nameIdFormat:
    "SAML provider configuration must name the Name ID format it asks for",
} as const;

/**
 * The invariants every stored SAML 2.0 provider configuration keeps, on every
 * write and every read of the sealed column:
 *
 * - `entryPoint` is an HTTPS URL.
 * - `cert` is a non-empty signing certificate.
 * - `wantAssertionsSigned` is true: unsigned SAML assertions are never admitted.
 * - `overrideUserInfo` is never on.
 * - `allowIdpInitiated` is never on (SAML2Int hardened: SP-initiated only).
 */
const ssoSamlConfigSchema = pluginObject(
  {
    entryPoint: v.pipe(
      v.string(SAML_MESSAGE.entryPoint),
      v.startsWith("https://", SAML_MESSAGE.entryPoint),
    ),
    cert: v.pipe(
      v.string(SAML_MESSAGE.cert),
      v.check((cert) => cert.trim().length > 0, SAML_MESSAGE.cert),
    ),
    wantAssertionsSigned: v.literal(true, SAML_MESSAGE.unsignedAssertions),
    overrideUserInfo: v.exactOptional(
      v.literal(false, SAML_MESSAGE.overridesProfiles),
    ),
    allowIdpInitiated: v.exactOptional(
      v.literal(false, SAML_MESSAGE.idpInitiated),
    ),
  },
  SAML_MESSAGE.notObject,
);

const storedSamlConfigSchema = storedJson(ssoSamlConfigSchema, SAML_MESSAGE);

/**
 * What a new or rewritten SAML configuration must also keep: an explicit
 * `identifierFormat`, one of {@link SAML_NAME_ID_FORMAT}. Without one the
 * plugin asks for an email-address Name ID, which an identity provider fills
 * with a sign-in name that can change or be reassigned, and the account is
 * keyed on it. Required on write only, like the OIDC endpoints.
 */
const samlNameIdFormatSchema = pluginObject(
  {
    identifierFormat: v.picklist(
      Object.values(SAML_NAME_ID_FORMAT),
      SAML_MESSAGE.nameIdFormat,
    ),
  },
  SAML_MESSAGE.nameIdFormat,
);

const ssoSamlConfigJsonSchema = v.pipe(
  v.string(),
  v.brand("SsoSamlConfigJson"),
);

type SsoSamlConfigJson = v.InferOutput<typeof ssoSamlConfigJsonSchema>;

/** A stored SAML configuration: its admitted JSON and whether it names its Name ID format. */
type ParsedSsoSamlConfig = {
  json: SsoSamlConfigJson;
  namesNameIdFormat: boolean;
};

const parseSsoSamlConfig = (
  json: string,
): Result<ParsedSsoSamlConfig, ConfigurationError> => {
  const parsed = v.safeParse(storedSamlConfigSchema, json, {
    abortEarly: true,
  });
  return parsed.success
    ? Result.ok({
        json: v.parse(ssoSamlConfigJsonSchema, json),
        namesNameIdFormat: v.is(samlNameIdFormatSchema, parsed.output),
      })
    : Result.err(configurationError(parsed.issues));
};

/** Admits a new or rewritten SAML configuration: it must name its Name ID format. */
const admitNewSsoSamlConfig = (
  json: string,
): Result<SsoSamlConfigJson, ConfigurationError> =>
  parseSsoSamlConfig(json).andThen((parsed) =>
    parsed.namesNameIdFormat
      ? Result.ok(parsed.json)
      : Result.err(
          new ConfigurationError({ message: SAML_MESSAGE.nameIdFormat }),
        ),
  );

/** Encodes a new SAML configuration into the JSON the column stores. */
export const encodeNewSsoSamlConfig = (
  config: v.InferInput<typeof ssoSamlConfigSchema> &
    v.InferInput<typeof samlNameIdFormatSchema>,
): Result<SsoSamlConfigJson, ConfigurationError> =>
  admitNewSsoSamlConfig(JSON.stringify(config));

/** How the sealed `saml_config` column parses what it reads and writes. */
export const SSO_SAML_CONFIG_ADMISSION = {
  read: (json) => parseSsoSamlConfig(json).map((parsed) => parsed.json),
  write: admitNewSsoSamlConfig,
} satisfies SealedTextAdmission<SsoSamlConfigJson>;
