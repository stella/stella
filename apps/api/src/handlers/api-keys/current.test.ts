import { describe, expect, mock, test } from "bun:test";

import { createCurrentMachineApiKeyHandler } from "@/api/handlers/api-keys/current";
import { createHttpApp } from "@/api/http/app";
import {
  CACHE_CONTROL_HEADER,
  PRIVATE_CACHE_CONTROL,
  responseCachePolicy,
} from "@/api/http/cache";
import { routes } from "@/api/http/route";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  API_KEY_KIND,
  MACHINE_API_KEY_GRANTABLE_AUDIENCES,
  MACHINE_API_KEY_PREFIX,
  PERSONAL_API_KEY_AUDIENCES,
} from "@/api/lib/machine-api-key-config";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { resolveOwnMachineApiKeyCredential } from "@/api/mcp/api-key-auth";
import {
  McpAuthenticationError,
  McpCredentialLimitedError,
} from "@/api/mcp/errors";
import { serveForTest } from "@/api/tests/helpers/test-server";

type ResolveCredential = typeof resolveOwnMachineApiKeyCredential;
type ResolveCredentialInput = Parameters<ResolveCredential>[0];

const expiresAt = new Date("2026-10-08T12:00:00.000Z");
const presentedCredential = `${MACHINE_API_KEY_PREFIX}secret-credential-value`;

// The pipeline's cache stage and error boundary, as production composes them.
const createApp = (resolveCredential: ResolveCredential) =>
  serveForTest(
    createHttpApp({
      routes: routes({
        "/current": {
          GET: createCurrentMachineApiKeyHandler(resolveCredential),
        },
      }),
      middleware: [responseCachePolicy, errorBoundary],
    }),
  );

const requestCurrent = (authorization?: string) =>
  new Request("http://localhost/current", {
    headers: authorization ? { authorization } : undefined,
  });

describe("GET /current", () => {
  test("returns only this credential's expiry with private caching", async () => {
    const resolvedInputs: ResolveCredentialInput[] = [];
    const resolveCredential: ResolveCredential = async (credential) => {
      resolvedInputs.push(credential);
      return {
        expiresAt,
        session: {
          userId: "user-secret",
          organizationId: "organization-secret",
          scopes: ["stella:read"],
          credential: {
            type: "machine_api_key",
            id: "key-secret",
            name: "Private key name",
            permissions: { workspace: ["read"] },
          },
        },
      };
    };
    await using app = createApp(resolveCredential);
    const response = await app.fetch(
      requestCurrent(`Bearer ${presentedCredential}`),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get(CACHE_CONTROL_HEADER)).toBe(
      PRIVATE_CACHE_CONTROL,
    );
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ expiresAt: expiresAt.toISOString() });
    expect(resolvedInputs).toEqual([presentedCredential]);
    expect(body).not.toContain("user-secret");
    expect(body).not.toContain("organization-secret");
    expect(body).not.toContain("key-secret");
    expect(body).not.toContain("Private key name");
    expect(body).not.toContain("secret-credential-value");
  });

  test("rejects missing, wrong-prefix, and overlong credentials before resolution", async () => {
    let resolverCalls = 0;
    const resolveCredential: ResolveCredential = async () => {
      resolverCalls += 1;
      return {
        expiresAt,
        session: { userId: "user-1", organizationId: "org-1", scopes: [] },
      };
    };
    await using app = createApp(resolveCredential);
    const invalidAuthorizations = [
      undefined,
      "Bearer stella_wrong_secret",
      `Bearer ${MACHINE_API_KEY_PREFIX}${"a".repeat(256)}`,
    ];

    for (const authorization of invalidAuthorizations) {
      const response = await app.fetch(requestCurrent(authorization));
      expect(response.status).toBe(401);
      expect(response.headers.get(CACHE_CONTROL_HEADER)).toBe(
        PRIVATE_CACHE_CONTROL,
      );
    }

    expect(resolverCalls).toBe(0);
  });

  test("maps authentication failures to 401, a limited key to 429 and unexpected tagged failures to 503", async () => {
    const appFor = (failure: Error) =>
      createApp(async () => {
        throw failure;
      });

    await using unauthorizedApp = appFor(
      new McpAuthenticationError({ message: "Invalid or expired API key" }),
    );
    await using limitedApp = appFor(
      new McpCredentialLimitedError({ message: "Limited", retryAfterMs: 1500 }),
    );
    await using unavailableApp = appFor(
      new HandlerError({
        status: 500,
        message: "credential store unavailable",
      }),
    );
    const unauthorized = await unauthorizedApp.fetch(
      requestCurrent(`Bearer ${presentedCredential}`),
    );
    const unavailable = await unavailableApp.fetch(
      requestCurrent(`Bearer ${presentedCredential}`),
    );

    expect(unauthorized.status).toBe(401);
    expect(unavailable.status).toBe(503);
    const limited = await limitedApp.fetch(
      requestCurrent(`Bearer ${presentedCredential}`),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("2");
    expect(await limited.json()).toMatchObject({ retryAfterMs: 1500 });
  });
});

describe("GET /current audience reach", () => {
  const createdAt = new Date("2026-09-01T12:00:00.000Z");
  const organizationId = "org-1";
  const machineMetadata = [
    { organizationId, scopes: ["stella:read"] },
    ...MACHINE_API_KEY_GRANTABLE_AUDIENCES.map((audience) => ({
      organizationId,
      scopes: ["stella:read"],
      audience,
    })),
  ];
  const personalMetadata = PERSONAL_API_KEY_AUDIENCES.map((audience) => ({
    organizationId,
    kind: API_KEY_KIND.personal,
    scopes: ["stella:read"],
    audience,
  }));

  // Every key a holder can mint must be able to read its own expiry, whatever
  // audience it is bound to; the binding limits resources, not self-metadata.
  test.each([...machineMetadata, ...personalMetadata])(
    "reads the expiry of a key with metadata %o",
    async (metadata) => {
      // Untyped like the security suite's mocks: both wrap the database.
      const verifyApiKey = mock();
      verifyApiKey.mockResolvedValue({
        valid: true,
        error: null,
        key: {
          id: "key-1",
          name: "Canary",
          enabled: true,
          referenceId: "user-1",
          metadata,
          permissions: { workspace: ["read"] },
          createdAt,
          expiresAt,
        },
      });
      const resolveAuthorization = mock();
      resolveAuthorization.mockResolvedValue({
        billingAccess: false,
        memberId: "member-1",
        email: "member@example.test",
        role: "member",
        workspace: null,
      });
      const resolveCredential: ResolveCredential = async (credential) =>
        await resolveOwnMachineApiKeyCredential(credential, {
          verifyApiKey,
          resolveAuthorization,
          resolvePersonalPolicy: async () => "enabled",
        });
      await using app = createApp(resolveCredential);
      const response = await app.fetch(
        requestCurrent(`Bearer ${presentedCredential}`),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        expiresAt: expiresAt.toISOString(),
      });
    },
  );
});
