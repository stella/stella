import { needsRuntimeDiscovery } from "@better-auth/sso";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { ssoProvider } from "@/api/db/auth-schema";
import {
  encodeNewSsoOidcConfig,
  encodeNewSsoSamlConfig,
  parseSsoOidcConfig,
  SAML_NAME_ID_FORMAT,
  SSO_OIDC_CONFIG_ADMISSION,
  SSO_SAML_CONFIG_ADMISSION,
} from "@/api/lib/db/sso-provider-config";
import { isRecord } from "@/api/lib/type-guards";

const ENDPOINT_KEYS = [
  "authorizationEndpoint",
  "tokenEndpoint",
  "jwksEndpoint",
] as const;

/**
 * The key-by-key admission the parsers replaced, kept as the oracle: every
 * stored row it admitted must read the same way, and every value it refused
 * must be refused with the same message. Each returns the refusal message, or
 * undefined for an admitted value.
 */
const legacy = (() => {
  const record = (json: string) => {
    const parsed = Result.try((): unknown => JSON.parse(json));
    if (parsed.isErr()) {
      return "json";
    }
    return isRecord(parsed.value) ? parsed.value : "object";
  };
  const off = (value: unknown) => value !== undefined && value !== false;
  const oidcRead = (json: string): string | undefined => {
    const config = record(json);
    if (config === "json") {
      return "SSO provider configuration is not valid JSON";
    }
    if (config === "object") {
      return "SSO provider configuration is not an object";
    }
    if (off(config["overrideUserInfo"])) {
      return "SSO provider configuration may not override user profiles";
    }
    if (config["pkce"] !== true) {
      return "SSO provider configuration must require PKCE";
    }
    if (off(config["allowIdpInitiated"])) {
      return "SSO provider configuration may not allow identity-provider-initiated sign-in";
    }
    return undefined;
  };
  const lacksEndpoints = (json: string): boolean => {
    const config = record(json);
    return (
      typeof config === "string" ||
      ENDPOINT_KEYS.some((key) => {
        const value = config[key];
        return typeof value !== "string" || value === "";
      })
    );
  };
  const samlRead = (json: string): string | undefined => {
    const config = record(json);
    if (config === "json") {
      return "SAML provider configuration is not valid JSON";
    }
    if (config === "object") {
      return "SAML provider configuration is not an object";
    }
    const entryPoint = config["entryPoint"];
    if (typeof entryPoint !== "string" || !entryPoint.startsWith("https://")) {
      return "SAML provider entryPoint must be an HTTPS URL";
    }
    const cert = config["cert"];
    if (typeof cert !== "string" || cert.trim().length === 0) {
      return "SAML provider configuration must include an IdP certificate";
    }
    if (config["wantAssertionsSigned"] !== true) {
      return "SAML provider configuration must require signed assertions";
    }
    if (off(config["overrideUserInfo"])) {
      return "SAML provider configuration may not override user profiles";
    }
    if (off(config["allowIdpInitiated"])) {
      return "SAML provider configuration may not allow identity-provider-initiated sign-in";
    }
    return undefined;
  };
  const samlWrite = (json: string): string | undefined => {
    const refused = samlRead(json);
    if (refused !== undefined) {
      return refused;
    }
    const config = record(json);
    const format =
      typeof config === "string" ? undefined : config["identifierFormat"];
    return Object.values(SAML_NAME_ID_FORMAT).some((known) => known === format)
      ? undefined
      : "SAML provider configuration must name the Name ID format it asks for";
  };
  return { oidcRead, lacksEndpoints, samlRead, samlWrite };
})();

/** The refusal message of a result, or undefined when it admitted `json` unchanged. */
const refusalOf = <T extends string, E extends Error>(
  json: string,
  result: Result<T, E>,
) =>
  result.match({
    ok: (admitted) => {
      expect(json).toBe(admitted);
      return undefined;
    },
    err: (error) => error.message,
  });

/** JSON values that each key may hold, the awkward ones included. */
const anyValue = fc.constantFrom(
  true,
  false,
  null,
  0,
  1,
  "",
  "  ",
  "x",
  "true",
  "https://idp.example.test/x",
  "http://idp.example.test/x",
  "https://",
  SAML_NAME_ID_FORMAT.persistent,
  SAML_NAME_ID_FORMAT.emailAddress,
  "urn:oasis:names:tc:SAML:2.0:nameid-format:transient",
  [],
  ["openid"],
  {},
);

/**
 * Stored text: a valid configuration with a key or two changed or dropped,
 * arbitrary objects over its keys, other JSON, and text that is no JSON.
 */
const storedText = (valid: Readonly<Record<string, unknown>>) => {
  const keys = Object.keys(valid);
  return fc.oneof(
    fc
      .tuple(
        fc.dictionary(fc.constantFrom(...keys), anyValue, { maxKeys: 2 }),
        fc.subarray(keys, { maxLength: 1 }),
      )
      .map(([changed, dropped]) =>
        JSON.stringify({
          ...Object.fromEntries(
            Object.entries(valid).filter(([key]) => !dropped.includes(key)),
          ),
          ...changed,
        }),
      ),
    fc
      .dictionary(fc.constantFrom(...keys), anyValue, { maxKeys: keys.length })
      .map((config) => JSON.stringify(config)),
    fc.constantFrom(
      "null",
      "[]",
      "[1]",
      "1",
      '"text"',
      "true",
      "",
      "{",
      "not json",
    ),
    fc.string(),
  );
};

const VALID_OIDC = {
  overrideUserInfo: false,
  pkce: true,
  allowIdpInitiated: false,
  authorizationEndpoint: "https://idp.example.test/authorize",
  tokenEndpoint: "https://idp.example.test/token",
  jwksEndpoint: "https://idp.example.test/jwks",
  clientId: "client",
  clientSecret: "secret",
  discoveryEndpoint:
    "https://idp.example.test/.well-known/openid-configuration",
  scopes: ["openid"],
};

const VALID_SAML = {
  entryPoint: "https://idp.example.test/saml",
  cert: "CERT",
  wantAssertionsSigned: true,
  overrideUserInfo: false,
  allowIdpInitiated: false,
  identifierFormat: SAML_NAME_ID_FORMAT.persistent,
};

describe("stored OIDC configuration", () => {
  test("reads and writes exactly what the key-by-key OIDC admission did", async () => {
    const seen = new Set<string>();
    await assertProperty(
      "reads and writes exactly what the key-by-key OIDC admission did",
      fc.property(storedText(VALID_OIDC), (json) => {
        const readRefusal = legacy.oidcRead(json);
        if (readRefusal !== undefined) {
          seen.add("refused");
        } else {
          seen.add(
            legacy.lacksEndpoints(json) ? "endpoints_missing" : "usable",
          );
        }
        expect(refusalOf(json, SSO_OIDC_CONFIG_ADMISSION.read(json))).toBe(
          readRefusal,
        );
        expect(refusalOf(json, SSO_OIDC_CONFIG_ADMISSION.write(json))).toBe(
          readRefusal ??
            (legacy.lacksEndpoints(json)
              ? "SSO provider configuration must store its authorization, token and JWKS endpoints"
              : undefined),
        );
        const parsed = parseSsoOidcConfig(json);
        if (parsed.isOk()) {
          expect(json).toBe(parsed.value.json);
          expect(parsed.value.type).toBe(
            legacy.lacksEndpoints(json) ? "endpoints_missing" : "usable",
          );
        }
      }),
      {
        examples: [
          [JSON.stringify(VALID_OIDC)],
          [JSON.stringify({ ...VALID_OIDC, jwksEndpoint: "" })],
          ["not json"],
        ],
      },
    );
    expect([...seen].toSorted()).toEqual([
      "endpoints_missing",
      "refused",
      "usable",
    ]);
  });

  test("lacking endpoints means what the plugin's runtime discovery decides", async () => {
    const endpoint = fc.oneof(
      fc.constant(undefined),
      fc.constant(""),
      fc.webUrl(),
    );
    await assertProperty(
      "lacking endpoints means what the plugin's runtime discovery decides",
      fc.property(
        fc.record({
          authorizationEndpoint: endpoint,
          tokenEndpoint: endpoint,
          jwksEndpoint: endpoint,
        }),
        (endpoints) => {
          const config = Object.fromEntries(
            ENDPOINT_KEYS.flatMap((key) =>
              endpoints[key] === undefined ? [] : [[key, endpoints[key]]],
            ),
          );
          const parsed = parseSsoOidcConfig(
            JSON.stringify({ pkce: true, ...config }),
          ).unwrap();
          expect(parsed.type === "endpoints_missing").toBe(
            needsRuntimeDiscovery(config),
          );
        },
      ),
    );
  });

  // Every shape the settings writer has stored: the first, before endpoints
  // were stored, and the current one, with and without a claim mapping.
  const firstStored = {
    issuer: "https://idp.example.test",
    pkce: true,
    clientId: "client",
    clientSecret: "secret",
    discoveryEndpoint:
      "https://idp.example.test/.well-known/openid-configuration",
    scopes: ["openid", "email", "profile"],
    overrideUserInfo: false,
    allowIdpInitiated: false,
  };
  const current = {
    issuer: "https://idp.example.test",
    pkce: true,
    clientId: "client",
    clientSecret: "secret",
    discoveryEndpoint:
      "https://idp.example.test/.well-known/openid-configuration",
    authorizationEndpoint: "https://idp.example.test/authorize",
    tokenEndpoint: "https://idp.example.test/token",
    jwksEndpoint: "https://idp.example.test/jwks",
    tokenEndpointAuthentication: "client_secret_basic",
    scopes: ["openid", "email", "profile"],
    overrideUserInfo: false,
    allowIdpInitiated: false,
  } satisfies Parameters<typeof encodeNewSsoOidcConfig>[0];
  const currentWithMapping = {
    ...current,
    mapping: { emailVerified: "xms_edov" },
  };

  test.each([
    {
      name: "first settings shape",
      config: firstStored,
      type: "endpoints_missing",
    },
    { name: "current settings shape", config: current, type: "usable" },
    {
      name: "with a claim mapping",
      config: currentWithMapping,
      type: "usable",
    },
  ])("a stored $name still reads, byte for byte", ({ config, type }) => {
    const json = JSON.stringify(config);
    const parsed = parseSsoOidcConfig(json).unwrap();
    expect(type).toBe(parsed.type);
    expect(json).toBe(parsed.json);
    expect(json).toBe(SSO_OIDC_CONFIG_ADMISSION.read(json).unwrap());
  });

  test("encodes a new configuration as the plugin's JSON, unchanged", () => {
    for (const config of [current, currentWithMapping]) {
      expect(JSON.stringify(config)).toBe(
        encodeNewSsoOidcConfig(config).unwrap(),
      );
    }
    const { jwksEndpoint: _omitted, ...withoutJwks } = current;
    expect(
      encodeNewSsoOidcConfig({ ...withoutJwks, jwksEndpoint: "" }).isErr(),
    ).toBe(true);
    // @ts-expect-error -- a new configuration must store every endpoint.
    expect(encodeNewSsoOidcConfig(withoutJwks).isErr()).toBe(true);
    // @ts-expect-error -- a new configuration must require PKCE.
    expect(encodeNewSsoOidcConfig({ ...current, pkce: false }).isErr()).toBe(
      true,
    );
  });

  test("the column holds only a parsed configuration", () => {
    type StoredOidcConfig = NonNullable<
      (typeof ssoProvider.$inferInsert)["oidcConfig"]
    >;
    // @ts-expect-error -- raw JSON text is not a parsed configuration.
    const raw: StoredOidcConfig = JSON.stringify(current);
    const parsed: StoredOidcConfig = encodeNewSsoOidcConfig(current).unwrap();
    expect(parsed).toBe(raw);
  });
});

describe("stored SAML configuration", () => {
  test("reads and writes exactly what the key-by-key SAML admission did", async () => {
    const seen = new Set<string>();
    await assertProperty(
      "reads and writes exactly what the key-by-key SAML admission did",
      fc.property(storedText(VALID_SAML), (json) => {
        const readRefusal = legacy.samlRead(json);
        const writeRefusal = legacy.samlWrite(json);
        if (readRefusal !== undefined) {
          seen.add("refused");
        } else {
          seen.add(writeRefusal === undefined ? "writable" : "read only");
        }
        expect(refusalOf(json, SSO_SAML_CONFIG_ADMISSION.read(json))).toBe(
          readRefusal,
        );
        expect(refusalOf(json, SSO_SAML_CONFIG_ADMISSION.write(json))).toBe(
          writeRefusal,
        );
      }),
      {
        examples: [
          [JSON.stringify(VALID_SAML)],
          [JSON.stringify({ ...VALID_SAML, identifierFormat: undefined })],
          ["not json"],
        ],
      },
    );
    expect([...seen].toSorted()).toEqual(["read only", "refused", "writable"]);
  });

  // The settings writer's shape before it named a Name ID format, and now.
  const beforeNameIdFormat = {
    issuer: "https://sts.windows.net/00000000-0000-0000-0000-000000000000/",
    entryPoint: "https://login.example.test/saml2",
    cert: "CERT",
    callbackUrl: "https://app.example.test/api/auth/sso/saml2/sp/acs/sso_x",
    wantAssertionsSigned: true,
    overrideUserInfo: false,
    allowIdpInitiated: false,
    mapping: { email: "http://schemas.example.test/claims/emailaddress" },
    idpMetadata: {
      entityID: "https://sts.windows.net/00000000-0000-0000-0000-000000000000/",
      singleSignOnService: [
        {
          Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect",
          Location: "https://login.example.test/saml2",
        },
      ],
      cert: "CERT",
    },
    spMetadata: { entityID: "https://app.example.test/sp/sso_x" },
  } as const;
  const current = {
    ...beforeNameIdFormat,
    identifierFormat: SAML_NAME_ID_FORMAT.persistent,
  };

  test("a configuration stored before Name ID formats still reads; a new one must name one", () => {
    const before = JSON.stringify(beforeNameIdFormat);
    expect(before).toBe(SSO_SAML_CONFIG_ADMISSION.read(before).unwrap());
    expect(SSO_SAML_CONFIG_ADMISSION.write(before).isErr()).toBe(true);
    const json = JSON.stringify(current);
    expect(json).toBe(SSO_SAML_CONFIG_ADMISSION.read(json).unwrap());
    expect(json).toBe(encodeNewSsoSamlConfig(current).unwrap());
    // @ts-expect-error -- a new configuration must name its Name ID format.
    expect(encodeNewSsoSamlConfig(beforeNameIdFormat).isErr()).toBe(true);
  });
});
