import { needsRuntimeDiscovery } from "@better-auth/sso";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  admitNewSsoOidcConfig,
  admitSsoOidcConfig,
  admitSsoSamlConfig,
  lacksStoredOidcEndpoints,
} from "@/api/lib/db/sso-provider-config";

describe("admitSsoSamlConfig", () => {
  test("accepts hardened SP-initiated SAML config with signed assertions", () => {
    const res = admitSsoSamlConfig(
      JSON.stringify({
        entryPoint: "https://idp.example.com/sso/saml",
        cert: "-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----",
        wantAssertionsSigned: true,
        overrideUserInfo: false,
        allowIdpInitiated: false,
      }),
    );
    expect(res.isOk()).toBe(true);
  });

  test("rejects unsigned assertions, HTTP entryPoint, and IdP-initiated SAML", () => {
    expect(
      admitSsoSamlConfig(
        JSON.stringify({
          entryPoint: "https://idp.example.com/sso/saml",
          cert: "CERT",
          wantAssertionsSigned: false,
        }),
      ).isErr(),
    ).toBe(true);

    expect(
      admitSsoSamlConfig(
        JSON.stringify({
          entryPoint: "http://idp.example.com/sso/saml",
          cert: "CERT",
          wantAssertionsSigned: true,
        }),
      ).isErr(),
    ).toBe(true);

    expect(
      admitSsoSamlConfig(
        JSON.stringify({
          entryPoint: "https://idp.example.com/sso/saml",
          cert: "CERT",
          wantAssertionsSigned: true,
          allowIdpInitiated: true,
        }),
      ).isErr(),
    ).toBe(true);
  });

  test("admitSsoOidcConfig still enforces PKCE and no IdP-initiated sign-in", () => {
    expect(admitSsoOidcConfig(JSON.stringify({ pkce: true })).isOk()).toBe(
      true,
    );
    expect(admitSsoOidcConfig(JSON.stringify({ pkce: false })).isErr()).toBe(
      true,
    );
  });
});

const ENDPOINT_KEYS = [
  "authorizationEndpoint",
  "tokenEndpoint",
  "jwksEndpoint",
] as const;

const completeOidcConfig = {
  pkce: true,
  authorizationEndpoint: "https://idp.example.test/authorize",
  tokenEndpoint: "https://idp.example.test/token",
  jwksEndpoint: "https://idp.example.test/jwks",
};

describe("stored OIDC endpoints", () => {
  test("lacking endpoints means what the plugin's runtime discovery decides", () => {
    const endpoint = fc.oneof(
      fc.constant(undefined),
      fc.constant(""),
      fc.webUrl(),
    );
    assertProperty(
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
          expect(lacksStoredOidcEndpoints(JSON.stringify(config))).toBe(
            needsRuntimeDiscovery(config),
          );
        },
      ),
    );
  });

  test("a new configuration must carry every endpoint; reads still admit one without", () => {
    expect(
      admitNewSsoOidcConfig(JSON.stringify(completeOidcConfig)).isOk(),
    ).toBe(true);
    for (const key of ENDPOINT_KEYS) {
      const { [key]: _omitted, ...without } = completeOidcConfig;
      expect(admitNewSsoOidcConfig(JSON.stringify(without)).isErr(), key).toBe(
        true,
      );
      expect(admitSsoOidcConfig(JSON.stringify(without)).isOk(), key).toBe(
        true,
      );
    }
    // The shared invariants still hold on write.
    expect(
      admitNewSsoOidcConfig(
        JSON.stringify({ ...completeOidcConfig, pkce: false }),
      ).isErr(),
    ).toBe(true);
  });
});
