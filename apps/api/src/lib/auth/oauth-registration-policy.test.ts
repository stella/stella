import type { TokenEndpointAuthMethod } from "@better-auth/oauth-provider";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { ACCOUNT_EXPORT_SCOPES } from "@stll/api-contract";
import { mobileClientMetadataUrl } from "@stll/api-contract/mobile-client";
import { cliClientMetadataUrl } from "@stll/cli/client-metadata-document";

import { getVerifiedOAuthOrigins } from "@/api/lib/auth/oauth-consent-info";
import {
  grantableScopes,
  inferredApplicationType,
  interactiveConsentPrompt,
  NATIVE_REDIRECT_URI_EXCEPTIONS,
  refusesFirstPartyRedirect,
  registrableScope,
  requiresNativeClientConsent,
} from "@/api/lib/auth/oauth-registration-policy";
import {
  OAUTH_REGISTRATION_SCOPE_POLICY,
  OPEN_REGISTRATION_SCOPES,
} from "@/api/lib/db/oauth-scope-policy";
import { OAUTH_CLIENT_REGISTRATION_FIXTURES } from "@/api/tests/helpers/oauth-client-registration-fixtures";

const AUTHENTICATION_CONSENT_CASES = {
  none: true,
  client_secret_basic: false,
  client_secret_post: false,
  private_key_jwt: false,
  client_secret_jwt: false,
} as const satisfies Record<TokenEndpointAuthMethod, boolean>;

describe("native authorization consent policy", () => {
  test.each(Object.entries(AUTHENTICATION_CONSENT_CASES))(
    "requires a fresh grant for native redirects authenticated with %s: %s",
    (method, requiresConsent) => {
      const client = { tokenEndpointAuthMethod: method };
      for (const redirect of [
        "http://127.0.0.1:3000/callback",
        "http://[::1]:3000/callback",
        "http://localhost:3000/callback",
        "com.example.app:/oauth/callback",
      ]) {
        expect(requiresNativeClientConsent(client, redirect)).toBe(
          requiresConsent,
        );
      }
      for (const redirect of [
        "https://app.example/callback",
        "https://127.0.0.1/callback",
        "http://app.example/callback",
        "http://localhost./callback",
        "invalid",
      ]) {
        expect(requiresNativeClientConsent(client, redirect)).toBe(false);
      }
    },
  );
});

const ALL_SCOPES = Object.keys(OAUTH_REGISTRATION_SCOPE_POLICY);
const ELEVATED = ALL_SCOPES.filter(
  (scope) => !OPEN_REGISTRATION_SCOPES.includes(scope),
);
const policy = {
  verifiedOrigins: getVerifiedOAuthOrigins(["https://stella.example"]),
  providerScopes: ALL_SCOPES,
};

const CLI_DOCUMENT = cliClientMetadataUrl("https://stella.example") ?? "";
const MOBILE_DOCUMENT = mobileClientMetadataUrl("https://stella.example") ?? "";
const CONNECTOR_DOCUMENT =
  "https://stella.example/v1/mcp/oauth/client-metadata.json";

const registered = (scopes?: string[]) => ({
  clientId: "example-client",
  clientDiscoveryId: null,
  scopes,
});
const documented = (clientId: string, scopes?: string[]) => ({
  clientId,
  clientDiscoveryId: "cimd",
  scopes,
});

describe("grantableScopes", () => {
  test("a request naming no scope gets the open part of the client's list", () => {
    expect(grantableScopes(registered(ALL_SCOPES), undefined, policy)).toEqual(
      OPEN_REGISTRATION_SCOPES,
    );
    expect(grantableScopes(registered(), undefined, policy)).toEqual(
      OPEN_REGISTRATION_SCOPES,
    );
    expect(
      grantableScopes(
        registered(["stella:read", "stella:admin_write"]),
        undefined,
        policy,
      ),
    ).toEqual(["stella:read"]);
  });

  test("a request naming scopes keeps only the open ones for registered clients", () => {
    expect(
      grantableScopes(
        registered(ALL_SCOPES),
        ["openid", ...ELEVATED, "stella:read"],
        policy,
      ),
    ).toEqual(["openid", "stella:read"]);
    // An empty list names nothing, so the client's own (open) list applies.
    expect(grantableScopes(registered(ALL_SCOPES), [], policy)).toEqual(
      OPEN_REGISTRATION_SCOPES,
    );
  });

  test("only documented or first-party metadata documents keep every scope", () => {
    for (const [clientId, keeps] of [
      ["https://claude.ai/oauth/claude-code-client-metadata", true],
      // Verified for the consent screen, but granted what Claude is granted
      // when it registers its hosted callback.
      ["https://claude.ai/oauth/mcp-oauth-client-metadata", false],
      ["https://chatgpt.com/oauth/client.json", true],
      ["https://chatgpt.com/oauth/codex/client.json", true],
      [CLI_DOCUMENT, true],
      [MOBILE_DOCUMENT, true],
      [CONNECTOR_DOCUMENT, true],
      // Other documents on stella's own origin are not first-party clients.
      ["https://stella.example/oauth/client.json", false],
      ["https://connector.example/oauth/client.json", false],
      ["https://claude.ai/oauth/other-client-metadata", false],
      ["https://user@stella.example/oauth/client.json", false],
      ["http://stella.example/oauth/client.json", false],
      ["not a url", false],
    ] as const) {
      const client = documented(clientId, ALL_SCOPES);
      const expected = keeps ? ALL_SCOPES : OPEN_REGISTRATION_SCOPES;
      const offered = grantableScopes(client, ALL_SCOPES, policy);
      const needsChoice = offered.includes("stella:organization_create");
      for (const prompt of [undefined, "none"] as const) {
        const parameters = {
          prompt,
          redirect_uri: "https://client.example/callback",
        };
        expect(
          interactiveConsentPrompt(null, parameters, needsChoice),
          clientId,
        ).toBe(keeps ? (prompt ?? "consent") : undefined);
      }
      expect(grantableScopes(client, undefined, policy), clientId).toEqual(
        expected,
      );
      expect(grantableScopes(client, ALL_SCOPES, policy), clientId).toEqual(
        expected,
      );
    }
  });

  test("self-registered clients never obtain personal data export scopes", () => {
    const exportScopes = new Set<string>(Object.values(ACCOUNT_EXPORT_SCOPES));
    const exportGrants = (scopes: string[]) =>
      scopes.filter((scope) => exportScopes.has(scope));
    for (const client of [
      registered(ALL_SCOPES),
      registered([...exportScopes]),
      documented("https://connector.example/oauth/client.json", ALL_SCOPES),
    ]) {
      for (const requested of [undefined, [...exportScopes], ALL_SCOPES]) {
        expect(
          exportGrants(grantableScopes(client, requested, policy)),
        ).toEqual([]);
      }
    }
  });

  test("a registered client using a documented location stays registered", () => {
    expect(grantableScopes(registered(ALL_SCOPES), ELEVATED, policy)).toEqual(
      [],
    );
    expect(
      grantableScopes(
        {
          clientId: "https://claude.ai/oauth/claude-code-client-metadata",
          clientDiscoveryId: null,
          scopes: ALL_SCOPES,
        },
        ELEVATED,
        policy,
      ),
    ).toEqual([]);
  });
});

describe("first-party redirects", () => {
  const refuses = (clientId: string, redirectUri: unknown) =>
    refusesFirstPartyRedirect({
      clientId,
      redirectUri,
      verifiedOrigins: policy.verifiedOrigins,
    });

  test("a first-party client id with a redirect outside its shape is refused", () => {
    for (const [clientId, redirectUri] of [
      [CLI_DOCUMENT, "https://connector.example/callback"],
      [CLI_DOCUMENT, "http://127.0.0.1:43123/other"],
      [MOBILE_DOCUMENT, "com.example.app:/oauth/callback"],
      [CONNECTOR_DOCUMENT, "https://connector.example/v1/mcp/oauth/callback"],
    ] as const) {
      expect(refuses(clientId, redirectUri), redirectUri).toBe(true);
    }
  });

  test("a first-party client keeps its own redirects", () => {
    for (const [clientId, redirectUri] of [
      [CLI_DOCUMENT, "http://127.0.0.1:43123/callback"],
      [MOBILE_DOCUMENT, "app.stll:/oauth/callback"],
      [CONNECTOR_DOCUMENT, "https://stella.example/v1/mcp/oauth/callback"],
    ] as const) {
      expect(refuses(clientId, redirectUri), redirectUri).toBe(false);
    }
  });

  test("other clients are left to the provider's redirect checks", () => {
    for (const clientId of [
      "registered-client",
      "https://connector.example/oauth/client.json",
      CLI_DOCUMENT.replace("https://stella.example", "https://other.example"),
    ]) {
      expect(refuses(clientId, "https://connector.example/callback")).toBe(
        false,
      );
    }
    expect(refuses(CLI_DOCUMENT, undefined)).toBe(false);
  });
});

describe("unoffered scopes", () => {
  test("registration drops scopes the server does not offer", () => {
    expect(registrableScope("mcp:tools")).toBe("");
    expect(
      registrableScope("openid profile email name picture offline_access"),
    ).toBe("openid profile email offline_access");
    expect(registrableScope(ELEVATED.join(" "))).toBe("");
    expect(registrableScope(OPEN_REGISTRATION_SCOPES.join(" "))).toBe(
      OPEN_REGISTRATION_SCOPES.join(" "),
    );
  });

  test("authorization drops scopes the client was not offered", () => {
    expect(
      grantableScopes(
        registered(["openid", "stella:read"]),
        ["stella:read", "stella:search", "mcp:tools", "picture"],
        policy,
      ),
    ).toEqual(["stella:read"]);
    expect(
      grantableScopes(registered(ALL_SCOPES), ["mcp:tools"], policy),
    ).toEqual(OPEN_REGISTRATION_SCOPES);
    expect(
      grantableScopes(
        registered(["openid", "stella:read"]),
        ["mcp:tools", "picture"],
        policy,
      ),
    ).toEqual(["openid", "stella:read"]);
  });
});

const CURSOR_BODY = OAUTH_CLIENT_REGISTRATION_FIXTURES.cursorDesktop.body;

describe("inferred application type", () => {
  test("a public client listing a private-use redirect is native", () => {
    expect(inferredApplicationType({ ...CURSOR_BODY })).toBe("native");
    expect(
      inferredApplicationType({
        ...CURSOR_BODY,
        redirect_uris: ["com.example.app:/oauth/callback"],
      }),
    ).toBe("native");
  });

  test.each([
    ["a stated web type", { ...CURSOR_BODY, application_type: "web" }],
    ["a stated native type", { ...CURSOR_BODY, application_type: "native" }],
    [
      "a confidential client",
      { ...CURSOR_BODY, token_endpoint_auth_method: "client_secret_post" },
    ],
    [
      "an unstated auth method",
      { ...CURSOR_BODY, token_endpoint_auth_method: undefined },
    ],
    [
      "https-only redirects",
      {
        ...CURSOR_BODY,
        redirect_uris: ["https://assistant.example.com/oauth/callback"],
      },
    ],
    [
      "loopback-only redirects",
      { ...CURSOR_BODY, redirect_uris: ["http://localhost:8787/callback"] },
    ],
    ["no redirects", { ...CURSOR_BODY, redirect_uris: undefined }],
    ["non-string redirects", { ...CURSOR_BODY, redirect_uris: [42] }],
  ])("leaves %s to the provider", (_label, body) => {
    expect(inferredApplicationType(body)).toBeUndefined();
  });
});

describe("native redirect URI exceptions", () => {
  test.each(
    NATIVE_REDIRECT_URI_EXCEPTIONS.map(
      (entry) => [entry.client, entry] as const,
    ),
  )("%s is pinned by its client's registration fixture", (_client, entry) => {
    const pinned = Object.values(OAUTH_CLIENT_REGISTRATION_FIXTURES).some(
      (fixture) =>
        // Origin first: matching the client narrows the fixture union.
        fixture.origin !== "synthetic" &&
        fixture.client === entry.client &&
        v
          .parse(v.array(v.string()), fixture.body.redirect_uris)
          .includes(entry.redirectUri),
    );
    expect(pinned).toBe(true);
  });
});
