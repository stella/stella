import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  deriveDiscoveryEndpoint,
  probeOidcDiscovery,
} from "@/api/lib/auth/sso-discovery";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";

const okJsonBody = (value: unknown): ArrayBuffer => {
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  return encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength,
  );
};

describe("probeOidcDiscovery", () => {
  test("derives /.well-known/openid-configuration from issuer and rejects non-HTTPS", () => {
    const ok = deriveDiscoveryEndpoint(
      "https://idp.example.com/oauth2/default/",
    );
    expect(ok.isOk()).toBe(true);
    if (ok.isOk()) {
      expect(ok.value).toBe(
        "https://idp.example.com/oauth2/default/.well-known/openid-configuration",
      );
    }

    const insecure = deriveDiscoveryEndpoint("http://idp.example.com");
    expect(insecure.isErr()).toBe(true);
    if (insecure.isErr()) {
      expect(insecure.error.reason).toBe("invalid_url");
    }
  });

  test("validates a matching discovery document", async () => {
    const result = await probeOidcDiscovery({
      issuer: "https://idp.example.com",
      permit: grantThirdPartyOutboundPermit(),
      fetchBytes: async () =>
        Result.ok({
          status: 200,
          ok: true,
          headers: new Headers({ "content-type": "application/json" }),
          body: okJsonBody({
            issuer: "https://idp.example.com/",
            authorization_endpoint: "https://idp.example.com/authorize",
            token_endpoint: "https://idp.example.com/token",
            jwks_uri: "https://idp.example.com/jwks",
          }),
        }),
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      // ID tokens are checked against the document's issuer exactly.
      expect(result.value.issuer).toBe("https://idp.example.com/");
      expect(result.value.authorizationEndpoint).toBe(
        "https://idp.example.com/authorize",
      );
      expect(result.value.jwksUri).toBe("https://idp.example.com/jwks");
      expect(result.value.tokenEndpointAuthentication).toBe(
        "client_secret_basic",
      );
      expect(result.value.claimMapping).toBeUndefined();
    }
  });

  const probeDocument = async (issuer: string, document: object) =>
    await probeOidcDiscovery({
      issuer,
      permit: grantThirdPartyOutboundPermit(),
      fetchBytes: async () =>
        Result.ok({
          status: 200,
          ok: true,
          headers: new Headers({ "content-type": "application/json" }),
          body: okJsonBody(document),
        }),
    });

  test("keeps an Entra ID tenant's endpoints, without its user-info endpoint", async () => {
    const tenant = "0a1b2c3d-0000-4000-8000-00000000000e";
    const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
    const result = await probeDocument(issuer, {
      issuer,
      authorization_endpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
      token_endpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      jwks_uri: `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`,
      userinfo_endpoint: "https://graph.microsoft.com/oidc/userinfo",
      token_endpoint_auth_methods_supported: [
        "client_secret_post",
        "private_key_jwt",
        "client_secret_basic",
      ],
    });
    expect(result.isOk() ? result.value : result.error).toEqual({
      issuer,
      discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
      authorizationEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
      tokenEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      jwksUri: `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`,
      tokenEndpointAuthentication: "client_secret_basic",
      // The plugin reads the address's verification from xms_edov.
      claimMapping: { emailVerified: "xms_edov" },
    });
  });

  test("refuses an Entra ID document whose issuer is not the tenant's exact v2.0 issuer", async () => {
    const issuer =
      "https://login.microsoftonline.com/0a1b2c3d-0000-4000-8000-00000000000e/v2.0/";
    const result = await probeDocument(issuer, {
      issuer,
      authorization_endpoint: "https://login.microsoftonline.com/authorize",
      token_endpoint: "https://login.microsoftonline.com/token",
      jwks_uri: "https://login.microsoftonline.com/keys",
    });
    expect(result.isErr() ? result.error.reason : result.value).toBe(
      "unsupported_issuer",
    );
  });

  test.each([
    "https://login.microsoftonline.com/common/v2.0",
    "https://login.microsoftonline.com/organizations/v2.0",
    "https://login.microsoftonline.com/consumers/v2.0",
    "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0",
    "https://login.microsoftonline.com/0a1b2c3d-0000-4000-8000-00000000000e/",
    "https://sts.windows.net/0a1b2c3d-0000-4000-8000-00000000000e/",
  ])(
    "refuses the Entra ID issuer %s before fetching anything",
    async (issuer) => {
      let fetched = false;
      const result = await probeOidcDiscovery({
        issuer,
        permit: grantThirdPartyOutboundPermit(),
        fetchBytes: async () => {
          fetched = true;
          return Result.ok({
            status: 404,
            ok: false,
            headers: new Headers(),
            body: new ArrayBuffer(0),
          });
        },
      });
      expect(result.isErr() ? result.error.reason : result.value).toBe(
        "unsupported_issuer",
      );
      expect(fetched).toBe(false);
    },
  );

  const endpoints = {
    issuer: "https://idp.example.com",
    authorization_endpoint: "https://idp.example.com/authorize",
    token_endpoint: "https://idp.example.com/token",
    jwks_uri: "https://idp.example.com/jwks",
  };

  test("authenticates with client_secret_post when that is the only secret method", async () => {
    const result = await probeDocument(endpoints.issuer, {
      ...endpoints,
      token_endpoint_auth_methods_supported: [
        "private_key_jwt",
        "client_secret_post",
      ],
    });
    expect(
      result.isOk() ? result.value.tokenEndpointAuthentication : result.error,
    ).toBe("client_secret_post");
  });

  test.each([
    {
      name: "a token endpoint that takes no client secret",
      document: {
        ...endpoints,
        token_endpoint_auth_methods_supported: ["private_key_jwt"],
      },
    },
    {
      name: "an endpoint without HTTPS",
      document: { ...endpoints, jwks_uri: "http://idp.example.com/jwks" },
    },
  ])("rejects $name", async ({ document }) => {
    const result = await probeDocument(endpoints.issuer, document);
    expect(result.isErr() ? result.error.reason : result.value).toBe(
      "invalid_document",
    );
  });

  test("rejects when discovery document issuer mismatches configured issuer", async () => {
    const result = await probeOidcDiscovery({
      issuer: "https://idp.example.com",
      permit: grantThirdPartyOutboundPermit(),
      fetchBytes: async () =>
        Result.ok({
          status: 200,
          ok: true,
          headers: new Headers(),
          body: okJsonBody({
            issuer: "https://evil.example.com",
            authorization_endpoint: "https://idp.example.com/authorize",
            token_endpoint: "https://idp.example.com/token",
            jwks_uri: "https://idp.example.com/jwks",
          }),
        }),
    });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.reason).toBe("issuer_mismatch");
    }
  });
});
