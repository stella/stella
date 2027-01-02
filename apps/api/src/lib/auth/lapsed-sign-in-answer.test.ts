import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthMiddleware } from "better-auth/api";
import { expect, test } from "bun:test";

import { isSignInLapsed } from "@stll/api-contract/oauth-refresh-refusal";
import { sha256Hex } from "@stll/sha256/bun";

import { createLapsedSignInAnswerPlugin } from "@/api/lib/auth/lapsed-sign-in-answer";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

const CLIENT_ID = "phone";
const TOKEN = "fixture-refresh-value";

/** The answer to a refresh with a token that stands so, with and without the plugin. */
const answers = async (
  stored: Record<string, unknown> | undefined,
  admits: Parameters<typeof createLapsedSignInAnswerPlugin>[1] = async () =>
    await Promise.resolve(true),
) =>
  await Promise.all(
    [[createLapsedSignInAnswerPlugin(createAuthMiddleware, admits)], []].map(
      async (plugins) => {
        const auth = betterAuth({
          baseURL: "http://localhost:3001",
          secret: "test-secret-that-is-long-enough-for-better-auth",
          database: memoryAdapter({
            user: [],
            session: [],
            account: [],
            verification: [],
            oauthClient: [],
            oauthAccessToken: [],
            oauthRefreshToken: [],
            oauthConsent: [],
            oauthResource: [],
            oauthClientResource: [],
          }),
          rateLimit: { enabled: false },
          plugins: [
            oauthProvider({
              loginPage: "/sign-in",
              consentPage: "/consent",
              disableJwtPlugin: true,
              resourceSeedMode: "none",
              scopes: ["offline_access", "read"],
              storeTokens: { hash: async (value) => sha256Hex(value) },
              refreshTokenReuseInterval: 30,
            }),
            ...plugins,
          ],
        });
        const { adapter } = await auth.$context;
        await adapter.create({
          model: "oauthClient",
          data: {
            clientId: CLIENT_ID,
            tokenEndpointAuthMethod: "none",
            scopes: ["offline_access", "read"],
            grantTypes: ["refresh_token"],
            redirectUris: ["https://client.example.test/callback"],
            disabled: false,
          },
        });
        if (stored !== undefined) {
          await adapter.create({
            model: "oauthRefreshToken",
            data: {
              token: sha256Hex(TOKEN),
              clientId: CLIENT_ID,
              authorizationCodeId: "grant",
              userId: "fixture-user",
              referenceId: "fixture-organization",
              scopes: ["offline_access", "read"],
              resources: null,
              expiresAt: new Date("2100-01-01"),
              createdAt: new Date(0),
              ...stored,
            },
          });
        }
        const response = await sendAuthRequest(
          auth,
          new Request("http://localhost:3001/api/auth/oauth2/token", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              client_id: CLIENT_ID,
              refresh_token: TOKEN,
            }),
          }),
        );
        const body: unknown = await response.json();
        return {
          status: response.status,
          cache: response.headers.get("cache-control"),
          body,
        };
      },
    ),
  );

test.each([
  ["its token is past its time", { expiresAt: new Date(0) }],
  [
    "the answer that renewed it was lost",
    { revoked: new Date(0), rotatedAt: new Date(0) },
  ],
])("says that a sign-in ran out when %s", async (_why, stored) => {
  const [told, before] = await answers(stored);
  expect(isSignInLapsed(told?.body)).toBe(true);
  // All a client that does not know the code reads stays as it was.
  expect(told).toEqual({
    status: 400,
    cache: before?.cache ?? null,
    body: {
      error: "invalid_grant",
      error_description: "invalid refresh token",
      stella_refusal: "sign_in_lapsed",
    },
  });
  expect(before?.body).toEqual({
    error: "invalid_grant",
    error_description: "invalid refresh token",
  });
});

test.each([
  ["a revoked token", { revoked: new Date(0) }],
  ["a token of a removed person, which is gone", undefined],
  ["another client's expired token", { clientId: "x", expiresAt: new Date(0) }],
  [
    "an expired token of no organization",
    { referenceId: null, expiresAt: new Date(0) },
  ],
])("says nothing more of %s", async (_why, stored) => {
  const [told, before] = await answers(stored);
  expect(told).toEqual(before);
  expect(told?.status).toBe(400);
  expect(isSignInLapsed(told?.body)).toBe(false);
});

test("asks about the person, organization and session the token stood for", async () => {
  const asked: unknown[] = [];
  await answers({ expiresAt: new Date(0) }, async (grant) => {
    asked.push(grant);
    return await Promise.resolve(true);
  });
  expect(asked).toEqual([
    {
      clientId: CLIENT_ID,
      userId: "fixture-user",
      referenceId: "fixture-organization",
      sessionId: null,
      scopes: ["offline_access", "read"],
    },
  ]);
});

test.each([
  ["is refused now", async () => await Promise.resolve(false)],
  [
    "cannot be looked up",
    async () => await Promise.reject(new TypeError("synthetic")),
  ],
])("says nothing more when the person %s", async (_why, admits) => {
  const [told, before] = await answers({ expiresAt: new Date(0) }, admits);
  expect(told).toEqual(before);
  expect(isSignInLapsed(told?.body)).toBe(false);
});
