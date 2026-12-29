import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  bindDiscoveredMetadata,
  buildAuthorizeUrl,
  buildMcpClientMetadataDocument,
  buildOAuthClientRegistrationRequest,
  clientRegistrationMode,
  createPkce,
  discoverOAuthMetadata,
  discoverOAuthMetadataForApproval,
  endpointsRequiringConfirmation,
  exchangeAuthorizationCode,
  getMcpClientMetadataDocumentUrl,
  getMcpOAuthRedirectUri,
  getOAuthEndpointOrigins,
  MCP_OAUTH_CLIENT_AUTH_UNSUPPORTED_CODE,
  MCP_OAUTH_CLIENT_METADATA_REJECTED_CODE,
  MCP_OAUTH_CODE_GRANT_UNSUPPORTED_CODE,
  MCP_OAUTH_INVALID_GRANT_CODE,
  MCP_OAUTH_REDIRECT_URI_REFUSED_CODE,
  MCP_OAUTH_REFRESH_REFUSED_CODE,
  MCP_OAUTH_REGISTRATION_REFUSED_CODE,
  MCP_OAUTH_REGISTRATION_UNUSABLE_CODE,
  oauthDomainsMatch,
  refreshOAuthToken,
  registerOAuthClient,
  revokeOAuthToken,
  tokenExpiresAt,
  validateApprovedOAuthIssuer,
} from "@/api/lib/mcp-upstream/oauth";
import type {
  TokenResponse,
  UpstreamAuthorizationServerMetadata,
} from "@/api/lib/mcp-upstream/oauth";
import { redactMcpOAuthRegistrationResponse } from "@/api/lib/mcp-upstream/oauth-registration-response";
import {
  canonicalMcpResourceUrl,
  mcpResourceMatchesConnector,
} from "@/api/lib/mcp-upstream/url-safety";
import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { SENSITIVE_LOG_ATTRIBUTE_KEY_PATTERN } from "@/api/lib/observability/log-attribute-policy";
import { logger } from "@/api/lib/observability/logger";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import { isTlsOrLoopbackUrl } from "@/api/lib/secure-service-url";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const OAUTH_SINK = failureSink({ event: "test.mcp_oauth", expected: [] });
const connectorUrl = "https://mcp.example.com/rpc";
const issuer = "https://as.example.com";
const outboundPermit = grantThirdPartyOutboundPermit();

const discoveryTransport = ({
  resource = connectorUrl,
  metadataIssuer = issuer,
  responseIssuerSupported = false,
  tokenEndpoint = `${issuer}/token`,
} = {}) => {
  const requests: { url: string; method: string }[] = [];
  const dependencies = {
    validateOutboundFetchTarget: async (url: string | URL) =>
      Result.ok({ addresses: [], url: new URL(url) }),
    safeOutboundFetchBytes: async ({
      url: rawUrl,
      method,
    }: {
      url: string | URL;
      method?: string | undefined;
    }) => {
      const url = new URL(rawUrl);
      requests.push({ url: url.toString(), method: method ?? "GET" });
      const responseData = () => {
        if (method === "POST") {
          return { access_token: "access", token_type: "Bearer" };
        }
        if (url.hostname === "mcp.example.com") {
          return { resource, authorization_servers: [issuer] };
        }
        return {
          issuer: metadataIssuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: tokenEndpoint,
          authorization_response_iss_parameter_supported:
            responseIssuerSupported,
        };
      };
      return Result.ok({
        body: new TextEncoder().encode(JSON.stringify(responseData())).buffer,
        headers: new Headers({ "Content-Type": "application/json" }),
        ok: true,
        status: 200,
      });
    },
  } satisfies NonNullable<
    Parameters<typeof discoverOAuthMetadata>[0]["dependencies"]
  >;
  return { dependencies, requests };
};

describe("upstream metadata binding", () => {
  test("uses confirmed endpoint origins for metadata binding", async () => {
    for (const [tokenEndpoint, confirmedEndpointOrigins, accepted] of [
      ["https://tokens.example.com/token", [], true],
      ["https://tokens.example.net/token", [], false],
      [
        "https://tokens.example.net/token",
        ["https://tokens.example.net"],
        true,
      ],
      [
        "https://tokens.example.net/token",
        ["https://tokens.example.net:8443"],
        false,
      ],
      [
        "https://tokens.example.net/token",
        ["https://other.example.net"],
        false,
      ],
      [
        "https://tokens.example.net/token",
        ["http://tokens.example.net"],
        false,
      ],
    ] as const) {
      const transport = discoveryTransport({ tokenEndpoint });
      const result = await discoverOAuthMetadata({
        rawMcpUrl: connectorUrl,
        permit: outboundPermit,
        dependencies: transport.dependencies,
        confirmedEndpointOrigins,
      });
      expect(Result.isOk(result)).toBe(accepted);
      if (Result.isError(result)) {
        expect(result.error.status).toBe(409);
        expect(result.error.code).toBe("mcp_authorization_approval_required");
      }
      const review = await discoverOAuthMetadataForApproval({
        rawMcpUrl: connectorUrl,
        permit: outboundPermit,
        dependencies: transport.dependencies,
      });
      expect(Result.isOk(review)).toBe(true);
      if (Result.isOk(review)) {
        expect(getOAuthEndpointOrigins(review.value)).toContain(
          new URL(tokenEndpoint).origin,
        );
        expect(endpointsRequiringConfirmation(review.value)).toEqual(
          new URL(tokenEndpoint).hostname === "tokens.example.net"
            ? ["https://tokens.example.net"]
            : [],
        );
      }
      expect(transport.requests.every(({ method }) => method === "GET")).toBe(
        true,
      );
    }
  });

  test("compares OAuth endpoint domains using private suffix boundaries", () => {
    for (const [first, second, matches] of [
      ["https://accounts.example.co.uk", "https://tokens.example.co.uk", true],
      ["https://first.github.io", "https://second.github.io", false],
      ["https://first.github.io", "https://tokens.first.github.io", true],
      ["http://localhost:3000", "http://localhost:4000", false],
      ["https://notexample.com", "https://example.com", false],
      ["https://example.com.evil.net", "https://example.com", false],
      ["https://192.0.2.1", "https://example.com", false],
      ["https://192.0.2.1", "https://192.0.2.2", false],
      ["https://[2001:db8::1]", "https://example.com", false],
      ["https://192.0.2.1", "https://192.0.2.1:8443", false],
    ] as const) {
      expect(oauthDomainsMatch(first, second)).toBe(matches);
    }
  });

  test("mcp-oauth-endpoints.confirmation", async () => {
    await assertProperty(
      "mcp-oauth-endpoints.confirmation",
      fc.property(
        fc.record({
          endpoint: fc.constantFrom(
            "authorization_endpoint",
            "token_endpoint",
            "registration_endpoint",
          ),
          domainKind: fc.constantFrom("same", "external"),
          confirmationKind: fc.constantFrom(
            "none",
            "exact",
            "scheme",
            "port",
            "host",
          ),
          subdomain: fc.integer({ min: 1, max: 100_000 }),
        }),
        ({ endpoint, domainKind, confirmationKind, subdomain }) => {
          const domain = domainKind === "same" ? "example.com" : "example.net";
          const origin = `https://endpoint${subdomain}.${domain}`;
          const confirmations = {
            none: [],
            exact: [origin],
            scheme: [`http://endpoint${subdomain}.${domain}`],
            port: [`${origin}:8443`],
            host: [`https://other${subdomain}.${domain}`],
          };
          const result = bindDiscoveredMetadata({
            connectorUrl,
            protectedResource: {
              resource: connectorUrl,
              authorization_servers: [issuer],
            },
            authorizationServer: authorizationServer({
              [endpoint]: `${origin}/endpoint`,
            }),
            confirmedEndpointOrigins: confirmations[confirmationKind],
          });
          expect(Result.isOk(result)).toBe(
            domainKind === "same" || confirmationKind === "exact",
          );
        },
      ),
    );
  });

  test("mcp-resource-url.syntax", async () => {
    await assertProperty(
      "mcp-resource-url.syntax",
      fc.property(
        fc.record({
          segment: fc.constantFrom(".", "..", "item"),
          encoded: fc.boolean(),
          username: fc.boolean(),
          password: fc.boolean(),
          separator: fc.constantFrom("/", "\\"),
        }),
        ({ segment, encoded, username, password, separator }) => {
          const rawSegment = encoded ? segment.replaceAll(".", "%2e") : segment;
          const credentials =
            username || password
              ? `${username ? "member" : ""}${password ? ":value" : ""}@`
              : "";
          const resourceUrl = `https://${credentials}mcp.example.com/rpc${separator}${rawSegment}`;
          const normalized = new URL(resourceUrl);
          const expected =
            !username &&
            !password &&
            !(encoded && segment !== "item") &&
            (normalized.pathname === "/" || normalized.pathname === "/rpc/");
          expect(
            mcpResourceMatchesConnector({ connectorUrl, resourceUrl }),
          ).toBe(expected);
        },
      ),
    );
  });

  test("uses only metadata issued for the connector", async () => {
    const transport = discoveryTransport({
      resource: "https://mcp.example.com/other",
    });
    const result = await discoverOAuthMetadata({
      rawMcpUrl: connectorUrl,
      permit: outboundPermit,
      dependencies: transport.dependencies,
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.status).toBe(502);
      expect(result.error.message).toContain("resource metadata");
    }
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests.every(({ method }) => method === "GET")).toBe(
      true,
    );
  });

  test("accepts origin-level resource metadata", async () => {
    const transport = discoveryTransport({
      resource: "https://mcp.example.com",
    });
    const result = await discoverOAuthMetadata({
      rawMcpUrl: connectorUrl,
      permit: outboundPermit,
      dependencies: transport.dependencies,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value.protectedResource.resource).toBe(
        "https://mcp.example.com",
      );
    }
  });

  test("accepts configured resource paths", () => {
    const configuredUrl = "https://mcp.example.com/mcp/v1";
    for (const [resourceUrl, accepted] of [
      ["https://mcp.example.com", true],
      ["https://mcp.example.com/mcp", true],
      ["https://mcp.example.com/mcp/v1/", true],
      ["https://other.example.com/mcp", false],
      ["https://mcp.example.com/other", false],
      ["https://mcp.example.com/mc", false],
    ] as const) {
      expect(
        mcpResourceMatchesConnector({
          connectorUrl: configuredUrl,
          resourceUrl,
        }),
      ).toBe(accepted);
    }
  });

  test("mcp-resource-url.segment-prefix", async () => {
    await assertProperty(
      "mcp-resource-url.segment-prefix",
      fc.property(
        fc.record({
          scheme: fc.constantFrom("http", "https"),
          host: fc.integer({ min: 1, max: 100_000 }),
          segments: fc.array(fc.integer({ min: 1, max: 100_000 }), {
            minLength: 1,
            maxLength: 5,
          }),
          prefixLength: fc.nat({ max: 5 }),
          pathKind: fc.constantFrom("prefix", "sibling", "partial", "child"),
          originKind: fc.constantFrom("same", "host", "scheme", "port"),
          queryKind: fc.constantFrom(
            "absent",
            "same",
            "different",
            "reordered",
          ),
          queryVersion: fc.integer({ min: 1, max: 100_000 }),
          slashes: fc.nat({ max: 3 }),
        }),
        ({
          scheme,
          host,
          segments,
          prefixLength,
          pathKind,
          originKind,
          queryKind,
          queryVersion,
          slashes,
        }) => {
          const parts = segments.map((part) => `rpc${part}segment`);
          const connectorPath = `/${parts.join("/")}`;
          const prefix = parts.slice(0, prefixLength);
          const resourcePaths = {
            prefix: `/${prefix.join("/")}`,
            sibling: "/other",
            partial: connectorPath.slice(0, -1),
            child: `${connectorPath}/other`,
          };
          const resourceOrigins = {
            same: `${scheme.toUpperCase()}://SERVER${host}.EXAMPLE.COM:${scheme === "https" ? 443 : 80}`,
            host: `${scheme}://other${host}.example.com`,
            scheme: `${scheme === "https" ? "http" : "https"}://server${host}.example.com`,
            port: `${scheme}://server${host}.example.com:8443`,
          };
          const query = `?version=${queryVersion}&mode=read`;
          const resourceQueries = {
            absent: "",
            same: query,
            different: `?version=${queryVersion + 1}&mode=read`,
            reordered: `?mode=read&version=${queryVersion}`,
          };
          const configuredUrl = `${scheme}://server${host}.example.com${connectorPath}${query}`;
          const resourceUrl = `${resourceOrigins[originKind]}${resourcePaths[pathKind]}${"/".repeat(slashes)}${resourceQueries[queryKind]}`;
          const expected =
            originKind === "same" &&
            pathKind === "prefix" &&
            (queryKind === "absent" || queryKind === "same");
          expect(
            mcpResourceMatchesConnector({
              connectorUrl: configuredUrl,
              resourceUrl,
            }),
          ).toBe(expected);
          const binding = bindDiscoveredMetadata({
            connectorUrl: configuredUrl,
            protectedResource: {
              resource: resourceUrl,
              authorization_servers: [issuer],
            },
            authorizationServer: authorizationServer({}),
          });
          expect(Result.isOk(binding)).toBe(expected);
        },
      ),
    );
  });

  test("uses only metadata issued by the selected server", async () => {
    const transport = discoveryTransport({
      metadataIssuer: "https://as.example.com/other",
    });
    const result = await discoverOAuthMetadata({
      rawMcpUrl: connectorUrl,
      permit: outboundPermit,
      dependencies: transport.dependencies,
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.status).toBe(502);
      expect(result.error.message).toContain("selected issuer");
    }
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests.every(({ method }) => method === "GET")).toBe(
      true,
    );
  });

  test("builds authorization requests from configured metadata", async () => {
    const transport = discoveryTransport();
    const result = await discoverOAuthMetadata({
      rawMcpUrl: connectorUrl,
      permit: outboundPermit,
      dependencies: transport.dependencies,
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    const url = new URL(
      buildAuthorizeUrl({
        metadata: result.value,
        clientId: "client",
        codeChallenge: "challenge",
        connectorSlug: "registry",
        redirectUri: "https://app.example.com/callback",
        requestedScopes: ["read"],
        state: "state",
      }),
    );
    expect(url.origin).toBe(issuer);
    expect(url.searchParams.get("resource")).toBe(connectorUrl);
    expect(url.searchParams.get("scope")).toBe("read");
    expect(
      Result.isOk(
        validateApprovedOAuthIssuer(result.value, {
          type: "approved",
          issuer,
          endpointOrigins: [],
        }),
      ),
    ).toBe(true);
    for (const approvedIssuer of [
      `${issuer}/other`,
      `${issuer}/`,
      "https://AS.example.com",
      "https://as.example.com:443",
      "http://as.example.com",
    ]) {
      const approval = validateApprovedOAuthIssuer(result.value, {
        type: "approved",
        issuer: approvedIssuer,
        endpointOrigins: [],
      });
      expect(Result.isError(approval)).toBe(true);
      if (Result.isError(approval)) {
        expect(approval.error.status).toBe(409);
        expect(approval.error.code).toBe("mcp_authorization_approval_required");
      }
    }
  });

  test("mcp-resource-url.equivalence", async () => {
    await assertProperty(
      "mcp-resource-url.equivalence",
      fc.property(
        fc.record({
          scheme: fc.constantFrom("http", "https"),
          host: fc.integer({ min: 1, max: 100_000 }),
          path: fc.integer({ min: 1, max: 100_000 }),
          equivalent: fc.boolean(),
          distinctPart: fc.constantFrom("path", "query", "port", "host"),
          slashes: fc.integer({ min: 1, max: 4 }),
        }),
        ({ scheme, host, path, equivalent, slashes, distinctPart }) => {
          const base = `${scheme}://server${host}.example.com/rpc${path}`;
          const distinctResources = {
            path: `${base}/other`,
            query: `${base}?mode=read`,
            port: `${scheme}://server${host}.example.com:8443/rpc${path}`,
            host: `${scheme}://other${host}.example.com/rpc${path}`,
          };
          const resource = equivalent
            ? `${scheme.toUpperCase()}://SERVER${host}.EXAMPLE.COM:${scheme === "https" ? 443 : 80}/rpc${path}${"/".repeat(slashes)}`
            : distinctResources[distinctPart];
          expect(resource).not.toBe(base);
          expect(
            canonicalMcpResourceUrl(resource) === canonicalMcpResourceUrl(base),
          ).toBe(equivalent);
          expect(
            canonicalMcpResourceUrl(canonicalMcpResourceUrl(resource)),
          ).toBe(canonicalMcpResourceUrl(resource));
        },
      ),
    );
  });
});

test("classifies refresh outcomes from the token endpoint", async () => {
  // A description longer than any excerpt, ahead of the name it must not hide.
  const errorDescription = "d".repeat(2000);
  for (const [status, error, code] of [
    [400, "invalid_grant", MCP_OAUTH_INVALID_GRANT_CODE],
    [503, "temporarily_unavailable", "upstream_unavailable"],
    [429, "slow_down", "upstream_unavailable"],
    [408, "request_timeout", "upstream_unavailable"],
    [400, "invalid_client", MCP_OAUTH_REFRESH_REFUSED_CODE],
    [401, "unauthorized_client", MCP_OAUTH_REFRESH_REFUSED_CODE],
    // A successful answer that is not a token breaks the contract: reported, not retried.
    [200, "not_a_token", undefined],
  ] as const) {
    const transport = discoveryTransport();
    const metadata = await discoverOAuthMetadata({
      rawMcpUrl: connectorUrl,
      permit: outboundPermit,
      dependencies: transport.dependencies,
    });
    expect(Result.isOk(metadata)).toBe(true);
    if (Result.isError(metadata)) {
      return;
    }
    const result = await refreshOAuthToken({
      metadata: metadata.value,
      permit: outboundPermit,
      dependencies: {
        ...transport.dependencies,
        safeOutboundFetchBytes: async () =>
          Result.ok({
            body: new TextEncoder().encode(
              JSON.stringify({ error_description: errorDescription, error }),
            ).buffer,
            headers: new Headers(),
            ok: status < 400,
            status,
          }),
      },
      clientId: "client",
      clientSecret: null,
      refreshToken:
        asTestRaw<Parameters<typeof refreshOAuthToken>[0]["refreshToken"]>(
          "refresh",
        ),
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe(code);
      expect(result.error.status).toBe(code === undefined ? 500 : 502);
    }
  }
});

type UpstreamCall = (
  status: number,
  body: string,
) => Promise<Result<unknown, HandlerError>>;

describe("a third party's answer at its OAuth endpoints", () => {
  const answering = (status: number, body: string) => ({
    ...discoveryTransport().dependencies,
    safeOutboundFetchBytes: async () =>
      Result.ok({
        body: new TextEncoder().encode(body).buffer,
        headers: new Headers(),
        ok: status < 400,
        status,
      }),
  });
  const dynamicClientMetadata = async () => {
    const metadata = await discoverOAuthMetadata({
      rawMcpUrl: connectorUrl,
      permit: outboundPermit,
      dependencies: discoveryTransport().dependencies,
    });
    if (Result.isError(metadata)) {
      return panic("Fixture metadata did not resolve");
    }
    return metadata.value;
  };
  const register = async (
    status: number,
    body: string,
  ): Promise<Result<unknown, HandlerError<409 | 502>>> =>
    await registerOAuthClient({
      metadata: await dynamicClientMetadata(),
      permit: outboundPermit,
      dependencies: answering(status, body),
      connectorSlug: "example",
      redirectUri: "https://app.example.com/callback",
      registrationEndpoint: `${issuer}/register`,
      requestedScopes: [],
    });
  const exchange = async (
    status: number,
    body: string,
  ): Promise<Result<unknown, HandlerError<502>>> =>
    await exchangeAuthorizationCode({
      metadata: await dynamicClientMetadata(),
      permit: outboundPermit,
      dependencies: answering(status, body),
      clientId: "client",
      clientSecret: null,
      code: "code",
      codeVerifier: "verifier",
      responseIssuer: undefined,
      redirectUri: "https://app.example.com/callback",
    });

  test("a refused code exchange grades as the upstream, not a defect here", async () => {
    const result = await exchange(400, '{"error":"invalid_request"}');
    if (!Result.isError(result)) {
      panic("Expected a refusal");
    }
    expect(result.error.code).toBe("upstream_unavailable");
    expect(gradeFailure(readEvidence(result.error), OAUTH_SINK)).toMatchObject({
      reason: "upstream_unavailable",
      grade: "transient",
    });
  });

  const refused = {
    status: 409,
    code: MCP_OAUTH_REGISTRATION_REFUSED_CODE,
    grade: "client",
  } as const;
  const redirectRefused = {
    status: 409,
    code: MCP_OAUTH_REDIRECT_URI_REFUSED_CODE,
    grade: "client",
  } as const;
  const metadataRejected = {
    status: 502,
    code: MCP_OAUTH_CLIENT_METADATA_REJECTED_CODE,
    grade: "defect",
  } as const;
  const unavailable = {
    status: 502,
    code: "upstream_unavailable",
    grade: "transient",
  } as const;
  const unusable = {
    status: 502,
    code: MCP_OAUTH_REGISTRATION_UNUSABLE_CODE,
    grade: "defect",
  } as const;

  for (const [status, body, outcome] of [
    [400, '{"error":"unapproved_software_statement"}', refused],
    [400, '{"error":"invalid_software_statement"}', refused],
    [400, '{"error":"temporarily_closed"}', refused],
    [400, "not json", refused],
    [401, '{"error":"invalid_token"}', refused],
    [403, "", refused],
    [400, '{"error":"invalid_redirect_uri"}', redirectRefused],
    [403, '{"error":"invalid_redirect_uri"}', redirectRefused],
    [400, '{"error":"invalid_client_metadata"}', metadataRejected],
    [422, '{"error":"invalid_client_metadata"}', metadataRejected],
    [408, "", unavailable],
    [429, "", unavailable],
    [500, '{"error":"invalid_client_metadata"}', unavailable],
    [503, "", unavailable],
    [200, '{"unexpected":true}', unusable],
    [200, "<html></html>", unusable],
    [201, '{"client_id":""}', unusable],
    [201, '{"client_id":" \\t "}', unusable],
  ] as const) {
    test(`a registration answered with ${status} ${body} is ${outcome.code}`, async () => {
      const result = await register(status, body);
      if (!Result.isError(result)) {
        panic("Expected a refusal");
      }
      expect({
        status: result.error.status,
        code: result.error.code,
        grade: gradeFailure(readEvidence(result.error), OAUTH_SINK).grade,
      }).toEqual(outcome);
      expect(result.error.hint).toBeTruthy();
    });
  }

  test("an error name is read past a description of any length", async () => {
    const result = await register(
      400,
      JSON.stringify({
        error_description: "d".repeat(2000),
        error: "invalid_client_metadata",
      }),
    );
    expect(Result.isError(result) ? result.error.code : null).toBe(
      MCP_OAUTH_CLIENT_METADATA_REJECTED_CODE,
    );
  });

  test("a registered client id is kept exactly as issued", async () => {
    const result = await register(201, '{"client_id":" id-1 "}');
    expect(Result.isOk(result) ? result.value : null).toMatchObject({
      clientId: " id-1 ",
    });
  });

  test("a refusal records the specified error name it gave", async () => {
    const result = await register(
      400,
      JSON.stringify({
        error: "unapproved_software_statement",
        error_description: "account 58213",
      }),
    );
    if (!Result.isError(result)) {
      panic("Expected a refusal");
    }
    expect(result.error.cause).toMatchObject({
      _tag: "McpDiscoveryError",
      reason: "unapproved_software_statement",
    });
  });

  test("a refused redirect URI names the address to approve", async () => {
    const result = await register(400, '{"error":"invalid_redirect_uri"}');
    expect(Result.isError(result) ? result.error.hint : null).toContain(
      "https://app.example.com/callback",
    );
  });

  test("a code exchange answer that breaks the contract stays reported", async () => {
    const result = await exchange(200, '{"unexpected":true}');
    if (!Result.isError(result)) {
      panic("Expected a contract failure");
    }
    expect(result.error.code).toBe("internal_error");
  });

  test("a failed registration records the connector, the server and the error name only", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      await register(
        400,
        JSON.stringify({
          error: "invalid_client_metadata",
          error_description: "account 58213 may not register clients",
          registration_access_token: "reg-6f1d2c",
        }),
      );
      await register(400, '{"error":"Bearer eyJhbGciOi is not allowed"}');
      expect(warn.mock.calls).toEqual([
        [
          "mcp.oauth.registration_failed",
          {
            connectorSlug: "example",
            upstreamHost: "as.example.com",
            upstreamStatus: 400,
            oauthError: "invalid_client_metadata",
            refusalCode: MCP_OAUTH_CLIENT_METADATA_REJECTED_CODE,
            requestedAuthMethod: "none",
            requestedGrantTypes: ["authorization_code", "refresh_token"],
            requestedScopeCount: 0,
          },
        ],
        [
          "mcp.oauth.registration_failed",
          expect.objectContaining({
            upstreamStatus: 400,
            oauthError: undefined,
          }),
        ],
      ]);
      for (const [, attributes] of warn.mock.calls) {
        for (const key of Object.keys(attributes ?? {})) {
          expect(key).not.toMatch(SENSITIVE_LOG_ATTRIBUTE_KEY_PATTERN);
        }
      }
    } finally {
      warn.mockRestore();
    }
  });

  const refresh: UpstreamCall = async (status, body) =>
    await refreshOAuthToken({
      metadata: await dynamicClientMetadata(),
      permit: outboundPermit,
      dependencies: answering(status, body),
      clientId: "client",
      clientSecret: null,
      refreshToken:
        asTestRaw<Parameters<typeof refreshOAuthToken>[0]["refreshToken"]>(
          "refresh",
        ),
    });
  const revoke: UpstreamCall = async (status, body) =>
    await revokeOAuthToken({
      permit: outboundPermit,
      dependencies: answering(status, body),
      clientId: "client",
      clientSecret: null,
      endpoint: new URL(`${issuer}/revoke`),
      revocable: {
        token:
          asTestRaw<Parameters<typeof refreshOAuthToken>[0]["refreshToken"]>(
            "refresh",
          ),
        tokenTypeHint: "refresh_token",
      },
    });
  const discover: UpstreamCall = async (status, body) =>
    await discoverOAuthMetadata({
      rawMcpUrl: connectorUrl,
      permit: outboundPermit,
      dependencies: answering(status, body),
    });
  const discoverServer: UpstreamCall = async (status, body) => {
    const resource = discoveryTransport().dependencies;
    const refusing = answering(status, body);
    return await discoverOAuthMetadata({
      rawMcpUrl: connectorUrl,
      permit: outboundPermit,
      dependencies: {
        ...resource,
        safeOutboundFetchBytes: async (request) =>
          new URL(request.url).hostname === "mcp.example.com"
            ? await resource.safeOutboundFetchBytes(request)
            : await refusing.safeOutboundFetchBytes(),
      },
    });
  };
  // Every function of this module that sends a request to a connector's servers.
  const upstreamCalls = {
    registration: register,
    "code exchange": exchange,
    "token refresh": refresh,
    "token revocation": revoke,
    "resource discovery": discover,
    "server discovery": discoverServer,
  } satisfies Record<string, UpstreamCall>;

  const oauthErrorNames = fc.oneof(
    fc.constantFrom(
      "invalid_redirect_uri",
      "invalid_client_metadata",
      "invalid_software_statement",
      "unapproved_software_statement",
      "invalid_request",
      "invalid_client",
      "invalid_grant",
      "invalid_token",
      "access_denied",
    ),
    fc.string(),
  );
  const refusalBodies = fc.oneof(
    fc
      .record({ error: oauthErrorNames, error_description: fc.string() })
      .map((answer) => JSON.stringify(answer)),
    fc.json(),
    fc.string(),
  );

  test("mcp-upstream.refusal-code", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      await assertProperty(
        "mcp-upstream.refusal-code",
        fc.asyncProperty(
          fc.integer({ min: 400, max: 499 }),
          refusalBodies,
          async (status, body) => {
            for (const [name, call] of Object.entries(upstreamCalls)) {
              const result = await call(status, body);
              const code = Result.isError(result) ? result.error.code : null;
              expect(code, name).toBeString();
              expect(code, name).not.toBe("internal_error");
            }
          },
        ),
        { numRuns: 60 },
      );
    } finally {
      warn.mockRestore();
    }
  });

  for (const [failure, error, code] of [
    [
      "a URL the outbound policy rejects",
      new SafeOutboundFetchError({ message: "URL host is not allowed" }),
      "internal_error",
    ],
    [
      "a response over the size limit",
      new SafeOutboundFetchError({
        message: "Response body exceeded size limit",
      }),
      "internal_error",
    ],
    [
      "a request that timed out",
      new SafeOutboundFetchError({ message: "Request timed out" }),
      "upstream_unavailable",
    ],
    [
      "a transport failure",
      new SafeOutboundFetchError({
        message: "Outbound request failed",
        cause: new Error("connection reset"),
      }),
      "upstream_unavailable",
    ],
  ] as const) {
    test(`${failure} at the token endpoint answers ${code}`, async () => {
      const result = await exchangeAuthorizationCode({
        metadata: await dynamicClientMetadata(),
        permit: outboundPermit,
        dependencies: {
          ...discoveryTransport().dependencies,
          safeOutboundFetchBytes: async () => Result.err(error),
        },
        clientId: "client",
        clientSecret: null,
        code: "code",
        codeVerifier: "verifier",
        responseIssuer: undefined,
        redirectUri: "https://app.example.com/callback",
      });
      if (!Result.isError(result)) {
        panic("Expected a failure");
      }
      expect(result.error.code).toBe(code);
    });
  }

  test("a server whose metadata rules out stella's sign-in is refused before any request", async () => {
    const metadata = await dynamicClientMetadata();
    let requests = 0;
    const result = await registerOAuthClient({
      metadata: {
        ...metadata,
        authorizationServer: {
          ...metadata.authorizationServer,
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
        },
      },
      permit: outboundPermit,
      dependencies: {
        ...discoveryTransport().dependencies,
        safeOutboundFetchBytes: async () => {
          requests += 1;
          return panic("A refused registration sends no request");
        },
      },
      connectorSlug: "example",
      redirectUri: "https://app.example.com/callback",
      registrationEndpoint: `${issuer}/register`,
      requestedScopes: [],
    });
    expect(Result.isError(result) ? result.error.code : null).toBe(
      MCP_OAUTH_CLIENT_AUTH_UNSUPPORTED_CODE,
    );
    expect(requests).toBe(0);
  });

  test("a refused token refresh grades as the upstream", () => {
    expect(
      gradeFailure(
        readEvidence(
          new HandlerError({
            status: 502,
            code: MCP_OAUTH_REFRESH_REFUSED_CODE,
            message: "Failed to refresh MCP access token",
          }),
        ),
        OAUTH_SINK,
      ),
    ).toMatchObject({ reason: "upstream_unavailable", grade: "transient" });
  });
});

describe("authorization response metadata", () => {
  for (const supported of [false, true]) {
    for (const responseIssuer of [undefined, issuer, `${issuer}/other`]) {
      const presentKind = responseIssuer === issuer ? "matching" : "different";
      const responseKind =
        responseIssuer === undefined ? "absent" : presentKind;
      test(`processes configured issuer responses (${supported}, ${responseKind})`, async () => {
        const transport = discoveryTransport({
          responseIssuerSupported: supported,
        });
        const metadata = await discoverOAuthMetadata({
          rawMcpUrl: connectorUrl,
          permit: outboundPermit,
          dependencies: transport.dependencies,
        });
        expect(Result.isOk(metadata)).toBe(true);
        if (Result.isError(metadata)) {
          return;
        }
        const result = await exchangeAuthorizationCode({
          metadata: metadata.value,
          permit: outboundPermit,
          dependencies: transport.dependencies,
          clientId: "client",
          clientSecret: null,
          code: "code",
          codeVerifier: "verifier",
          responseIssuer,
          redirectUri: "https://app.example.com/callback",
        });
        const valid =
          responseIssuer === issuer ||
          (!supported && responseIssuer === undefined);
        expect(Result.isOk(result)).toBe(valid);
        expect(
          transport.requests.filter(({ method }) => method === "POST"),
        ).toHaveLength(valid ? 1 : 0);
        if (Result.isError(result)) {
          expect(result.error.status).toBe(502);
          expect(result.error.message).toContain("response issuer");
        }
      });
    }
  }
});

const authorizationServer = (
  overrides: Partial<UpstreamAuthorizationServerMetadata>,
): UpstreamAuthorizationServerMetadata => ({
  issuer: "https://as.example.com",
  authorization_endpoint: "https://as.example.com/authorize",
  token_endpoint: "https://as.example.com/token",
  ...overrides,
});

describe("clientRegistrationMode", () => {
  test("prefers CIMD when the server advertises support", () => {
    expect(
      clientRegistrationMode(
        authorizationServer({
          client_id_metadata_document_supported: true,
          registration_endpoint: "https://as.example.com/register",
        }),
      ),
    ).toEqual({ type: "cimd" });
  });

  test("falls back to dynamic registration at the endpoint the server names", () => {
    expect(
      clientRegistrationMode(
        authorizationServer({
          registration_endpoint: "https://as.example.com/register",
        }),
      ),
    ).toEqual({
      type: "dcr",
      registrationEndpoint: "https://as.example.com/register",
    });
  });

  test("reports unsupported when neither mechanism is offered", () => {
    expect(clientRegistrationMode(authorizationServer({}))).toEqual({
      type: "unsupported",
    });
    expect(
      clientRegistrationMode(
        authorizationServer({
          client_id_metadata_document_supported: false,
        }),
      ),
    ).toEqual({ type: "unsupported" });
  });
});

test("two upstream PKCE verifiers differ", () => {
  expect(createPkce().codeVerifier).not.toBe(createPkce().codeVerifier);
});

describe("buildMcpClientMetadataDocument", () => {
  test("client_id equals the URL the document is served from", () => {
    const document = buildMcpClientMetadataDocument();

    expect(document.client_id).toBe(getMcpClientMetadataDocumentUrl());
    expect(new URL(document.client_id).pathname).toBe(
      "/v1/mcp/oauth/client-metadata.json",
    );
  });

  test("describes a public client without any shared secret", () => {
    const document = buildMcpClientMetadataDocument();

    expect(document.token_endpoint_auth_method).toBe("none");
    expect(document.redirect_uris).toEqual([getMcpOAuthRedirectUri()]);
    expect(Object.keys(document)).not.toContain("client_secret");
  });
});

describe("buildOAuthClientRegistrationRequest", () => {
  const registrationInput = {
    authorizationServer: {},
    clientUri: "https://app.example.com",
    connectorSlug: "example-connector",
    redirectUri: "https://app.example.com/api/mcp-upstream/callback",
    requestedScopes: ["openid", "profile"],
  };

  test("mcp-oauth-registration.offered-metadata", async () => {
    const authMethods = fc.constantFrom(
      "none",
      "client_secret_post",
      "client_secret_basic",
      "private_key_jwt",
    );
    const grants = fc.constantFrom(
      "authorization_code",
      "refresh_token",
      "client_credentials",
    );
    await assertProperty(
      "mcp-oauth-registration.offered-metadata",
      fc.property(
        fc.option(fc.uniqueArray(authMethods), { nil: undefined }),
        fc.option(fc.uniqueArray(grants), { nil: undefined }),
        (methods, grantTypes) => {
          const request = buildOAuthClientRegistrationRequest({
            ...registrationInput,
            authorizationServer: {
              token_endpoint_auth_methods_supported: methods,
              grant_types_supported: grantTypes,
            },
          });
          const usable = methods?.filter(
            (method) => method === "none" || method === "client_secret_post",
          );
          if (usable?.length === 0) {
            expect(Result.isError(request) ? request.error.code : null).toBe(
              MCP_OAUTH_CLIENT_AUTH_UNSUPPORTED_CODE,
            );
            return;
          }
          if (
            grantTypes !== undefined &&
            !grantTypes.includes("authorization_code")
          ) {
            expect(Result.isError(request) ? request.error.code : null).toBe(
              MCP_OAUTH_CODE_GRANT_UNSUPPORTED_CODE,
            );
            return;
          }
          const sent = request.unwrap();
          expect(usable?.map(String) ?? ["none"]).toContain(
            sent.token_endpoint_auth_method,
          );
          expect(sent.grant_types).toContain("authorization_code");
          expect(sent.grant_types.includes("refresh_token")).toBe(
            grantTypes?.includes("refresh_token") ?? true,
          );
        },
      ),
    );
  });

  test("the registered redirect URI is one a server can accept", () => {
    const redirect = new URL(getMcpOAuthRedirectUri());
    expect(redirect.hash).toBe("");
    expect(redirect.username).toBe("");
    expect(
      isTlsOrLoopbackUrl(redirect.href, {
        plaintextProtocol: "http:",
        tlsProtocol: "https:",
      }),
    ).toBe(true);
  });

  test("registers a public client that names the connector it is for", () => {
    const request = buildOAuthClientRegistrationRequest(registrationInput);

    expect(request.unwrap()).toEqual({
      client_name: "stella",
      client_uri: "https://app.example.com",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: ["https://app.example.com/api/mcp-upstream/callback"],
      response_types: ["code"],
      scope: "openid profile",
      software_id: "stella-example-connector",
      token_endpoint_auth_method: "none",
    });
  });

  test.each([
    [undefined, "none"],
    [["none"], "none"],
    [["client_secret_post", "none"], "none"],
    [["client_secret_basic", "client_secret_post"], "client_secret_post"],
  ] as const)(
    "registers with a method the server supports: %p gives %s",
    (supported, method) => {
      expect(
        buildOAuthClientRegistrationRequest({
          ...registrationInput,
          authorizationServer:
            supported === undefined
              ? {}
              : { token_endpoint_auth_methods_supported: [...supported] },
        }).unwrap().token_endpoint_auth_method,
      ).toBe(method);
    },
  );

  test.each([
    [["private_key_jwt"], "private_key_jwt"],
    [["client_secret_basic", "x-vendor"], "client_secret_basic"],
    [[], "lists no token endpoint authentication method"],
  ] as const)(
    "refuses a server whose methods exclude stella's: %p",
    (supported, named) => {
      const request = buildOAuthClientRegistrationRequest({
        ...registrationInput,
        authorizationServer: {
          token_endpoint_auth_methods_supported: [...supported],
        },
      });
      if (!Result.isError(request)) {
        panic("Expected a refusal");
      }
      expect({
        status: request.error.status,
        code: request.error.code,
      }).toEqual({ status: 409, code: MCP_OAUTH_CLIENT_AUTH_UNSUPPORTED_CODE });
      expect(request.error.message).toContain(named);
      expect(request.error.message).not.toContain("x-vendor");
    },
  );

  test("asks for refresh tokens unless the server says it has none", () => {
    const grantTypes = (grantTypesSupported: string[]) =>
      buildOAuthClientRegistrationRequest({
        ...registrationInput,
        authorizationServer: { grant_types_supported: grantTypesSupported },
      }).unwrap().grant_types;

    expect(grantTypes(["authorization_code"])).toEqual(["authorization_code"]);
    expect(grantTypes(["authorization_code", "refresh_token"])).toEqual([
      "authorization_code",
      "refresh_token",
    ]);
  });

  test.each([[["client_credentials", "refresh_token"]], [[]]])(
    "refuses a server without the authorization code grant: %p",
    (grantTypesSupported) => {
      const request = buildOAuthClientRegistrationRequest({
        ...registrationInput,
        authorizationServer: { grant_types_supported: grantTypesSupported },
      });
      expect(
        Result.isError(request)
          ? { status: request.error.status, code: request.error.code }
          : null,
      ).toEqual({
        status: 409,
        code: MCP_OAUTH_CODE_GRANT_UNSUPPORTED_CODE,
      });
    },
  );

  test("omits contacts and scope rather than sending them empty", () => {
    // RFC 7591 §2 makes both optional, and an authorization server that
    // rejects an empty array would refuse the whole registration.
    const request = buildOAuthClientRegistrationRequest({
      ...registrationInput,
      requestedScopes: [],
    }).unwrap();

    expect(Object.keys(request)).not.toContain("contacts");
    expect(Object.keys(request)).not.toContain("scope");
  });
});

describe("redactMcpOAuthRegistrationResponse", () => {
  test("removes client credentials from dynamic registration metadata", () => {
    const redacted = redactMcpOAuthRegistrationResponse({
      client_id: "client-123",
      client_secret: "secret",
      nested: {
        registration_access_token: "token",
        safe_value: "kept",
      },
      token_endpoint_auth_method: "none",
    });

    expect(redacted).toEqual({
      client_id: "client-123",
      client_secret: "[redacted]",
      nested: {
        registration_access_token: "[redacted]",
        safe_value: "kept",
      },
      token_endpoint_auth_method: "none",
    });
  });

  test("redacts secrets inside an array of objects, preserving siblings", () => {
    const redacted = redactMcpOAuthRegistrationResponse({
      keys: [{ client_secret: "x", kid: "ok" }],
    });
    expect(redacted).toEqual({
      keys: [{ client_secret: "[redacted]", kid: "ok" }],
    });
  });

  test("redacts suffix-matched keys case-insensitively", () => {
    const redacted = redactMcpOAuthRegistrationResponse({
      app_secret: "x",
      DB_PASSWORD: "y",
      jwt_assertion: "z",
      keep_me: "ok",
    });
    expect(redacted).toEqual({
      app_secret: "[redacted]",
      DB_PASSWORD: "[redacted]",
      jwt_assertion: "[redacted]",
      keep_me: "ok",
    });
  });
});

describe("tokenExpiresAt", () => {
  const token = (expires_in: number | undefined): TokenResponse =>
    asTestRaw<TokenResponse>({
      access_token: "a",
      token_type: "Bearer",
      expires_in,
    });

  test("returns null when expires_in is absent or non-positive", () => {
    expect(tokenExpiresAt(token(undefined))).toBeNull();
    expect(tokenExpiresAt(token(0))).toBeNull();
    expect(tokenExpiresAt(token(-5))).toBeNull();
  });

  test("returns a future instant ~expires_in seconds out", () => {
    const before = Date.now();
    const result = tokenExpiresAt(token(3600));
    const after = Date.now();
    expect(result).not.toBeNull();
    const ms = result?.getTime() ?? 0;
    expect(ms).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(ms).toBeLessThanOrEqual(after + 3_600_000);
  });
});
