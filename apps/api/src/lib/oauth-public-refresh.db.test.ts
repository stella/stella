import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { and, eq, isNotNull } from "drizzle-orm";
import { createLocalJWKSet, jwtVerify } from "jose";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  queryCountLogger,
  runWithQueryCounter,
} from "@/api/lib/db-query-counter";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

const REGISTRATION_QUERY_BUDGET = 13;
// A cold metadata grant includes client discovery, consent, token writes,
// the organization's SSO, two-factor and AI assistant decisions (two-factor
// reads at authorization, consent, the signed token and each stored token;
// the AI assistant decision one read at consent and one per token) and the
// session that granted it: measured at 88 for the coldest.
const GRANT_QUERY_BUDGET = 89;
// A rotation includes the two-factor decision and the granting session for
// the stored token: measured at 23.
const REFRESH_QUERY_BUDGET = 24;

const DOCUMENT_URL = "https://client.example.com/oauth/refresh-client.json";
const REDIRECT_URI = "https://connector.example.test/oauth/callback";

await mock.module("@better-auth/cimd/node", () => ({
  fetchClientMetadataResource: () =>
    Response.json({
      client_id: DOCUMENT_URL,
      client_name: "Public refresh client",
      grant_types: ["authorization_code", "refresh_token"],
      redirect_uris: [REDIRECT_URI],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
}));

const { getAuth } = await import("@/api/lib/auth");
const { getAuthEndpointUrl, getAuthIssuerUrl } =
  await import("@/api/lib/auth/auth-paths");
const { oauthRefreshToken, oauthAccessToken } =
  await import("@/api/db/auth-schema");
const { rootDb } = await import("@/api/db/root");
const { getMcpResourceUrl, MCP_MODES } = await import("@/api/mcp/constants");
const { getMcpAccessTokenVerificationOptions } = await import("@/api/mcp/auth");
const { createHumanSession } =
  await import("@/api/tests/helpers/human-session");
const { grantOAuthClient, refreshOAuthGrant, registerOAuthClient } =
  await import("@/api/tests/helpers/oauth-grant");
const { initAgentAuthTestDb, releaseAgentAuthTestDb } =
  await import("@/api/tests/helpers/mock-agent-auth-db");

beforeAll(async () => {
  await initAgentAuthTestDb({ logger: queryCountLogger });
});
afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const tokensSchema = v.looseObject({
  access_token: v.pipe(v.string(), v.nonEmpty()),
  refresh_token: v.pipe(v.string(), v.nonEmpty()),
  scope: v.string(),
});

/**
 * Better Auth sweeps expired verification rows during a verification lookup,
 * at most once a minute per auth instance. Where that sweep lands depends on
 * the clock, so trigger it with a lookup for an identifier no flow uses just
 * before a measured window: the window then counts only its own queries. The
 * lookup reads no client, consent or token row, so the grant stays cold.
 */
const settleVerificationSweep = async () => {
  const { internalAdapter } = await getAuth().$context;
  await internalAdapter.findVerificationValue(
    `public-refresh-sweep-${Bun.randomUUIDv7()}`,
  );
};

const fixture = async (
  registration: "dynamic" | "metadata" | "confidential",
) => {
  const { browser } = await createHumanSession({
    email: `public-refresh-${Bun.randomUUIDv7()}@example.test`,
    orgName: "Public refresh",
    orgSlugPrefix: "public-refresh",
  });
  await settleVerificationSweep();
  const client = await runWithQueryCounter(async (counter) => {
    const registered =
      registration !== "metadata"
        ? await registerOAuthClient(
            undefined,
            registration === "confidential" ? "client_secret_post" : "none",
          )
        : { clientId: DOCUMENT_URL };
    if (registration !== "metadata") {
      expect(counter.count).toBeGreaterThan(0);
    }
    expect(counter.count).toBeLessThanOrEqual(REGISTRATION_QUERY_BUDGET);
    return registered;
  });
  await settleVerificationSweep();
  const grant = await runWithQueryCounter(async (counter) => {
    const granted = await grantOAuthClient(browser, client);
    expect(counter.count).toBeGreaterThan(0);
    expect(counter.count).toBeLessThanOrEqual(GRANT_QUERY_BUDGET);
    return granted;
  });
  expect(grant.scope.split(" ")).toContain("offline_access");
  return { client, grant, userId: browser.userId };
};

const countTokenRows = async ({
  clientId,
  userId,
}: {
  clientId: string;
  userId: string;
}) => {
  const database = await initAgentAuthTestDb({ logger: queryCountLogger });
  return {
    refresh: await database.$count(
      oauthRefreshToken,
      and(
        eq(oauthRefreshToken.clientId, clientId),
        eq(oauthRefreshToken.userId, userId),
      ),
    ),
    access: await database.$count(
      oauthAccessToken,
      and(
        eq(oauthAccessToken.clientId, clientId),
        eq(oauthAccessToken.userId, userId),
      ),
    ),
  };
};

describe("resource-bound refresh grants", () => {
  test.each([
    ["dynamic", 1],
    ["dynamic", 2],
    ["metadata", 1],
    ["metadata", 2],
    ["confidential", 1],
    ["confidential", 2],
  ] as const)(
    "rotates %s grants %s times and replays each response identically within the window",
    async (registration, rotations) => {
      const { client, grant, userId } = await fixture(registration);
      let refreshToken = grant.refreshToken;
      for (let round = 0; round < rotations; round += 1) {
        const tokenForRound = refreshToken;
        await settleVerificationSweep();
        const response = await runWithQueryCounter(async (counter) => {
          const refreshed = await refreshOAuthGrant({
            client,
            refreshToken: tokenForRound,
          });
          expect(counter.count).toBeGreaterThan(0);
          expect(counter.count).toBeLessThanOrEqual(REFRESH_QUERY_BUDGET);
          return refreshed;
        });
        expect(response.status).toBe(200);
        const tokens = v.parse(tokensSchema, await response.json());
        expect(tokens.refresh_token).not.toBe(refreshToken);
        expect(tokens.scope.split(" ")).toContain("offline_access");
        const rowsBefore = await countTokenRows({
          clientId: client.clientId,
          userId,
        });
        const replay = await refreshOAuthGrant({ client, refreshToken });
        expect(replay.status).toBe(200);
        const replayTokens = v.parse(tokensSchema, await replay.json());
        expect(replayTokens.access_token === tokens.access_token).toBe(true);
        expect(replayTokens.refresh_token === tokens.refresh_token).toBe(true);
        expect(
          await countTokenRows({ clientId: client.clientId, userId }),
        ).toEqual(rowsBefore);
        refreshToken = tokens.refresh_token;
      }
      const stored = await rootDb
        .select()
        .from(oauthRefreshToken)
        .where(
          and(
            eq(oauthRefreshToken.clientId, client.clientId),
            eq(oauthRefreshToken.userId, userId),
          ),
        );
      expect(stored.filter((row) => row.rotatedAt !== null)).toHaveLength(
        rotations,
      );
      for (const rotated of stored.filter((row) => row.rotatedAt !== null)) {
        expect(rotated.rotationReplayExpiresAt).not.toBeNull();
        expect(rotated.rotationReplayResponse).not.toBeNull();
      }
    },
  );

  test.each(["dynamic", "metadata", "confidential"] as const)(
    "expires the %s replay window and ends the whole refresh family",
    async (registration) => {
      const { client, grant, userId } = await fixture(registration);
      const rotation = await refreshOAuthGrant({
        client,
        refreshToken: grant.refreshToken,
      });
      expect(rotation.status).toBe(200);
      const successor = v.parse(tokensSchema, await rotation.json());
      await rootDb
        .update(oauthRefreshToken)
        .set({ rotationReplayExpiresAt: new Date(0) })
        .where(
          and(
            eq(oauthRefreshToken.clientId, client.clientId),
            eq(oauthRefreshToken.userId, userId),
            isNotNull(oauthRefreshToken.rotatedAt),
          ),
        );
      for (const refreshToken of [
        grant.refreshToken,
        successor.refresh_token,
      ]) {
        const response = await refreshOAuthGrant({ client, refreshToken });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_grant" });
      }
      expect(
        await countTokenRows({ clientId: client.clientId, userId }),
      ).toEqual({
        refresh: 0,
        access: 0,
      });
    },
  );

  test("a different client never receives the replay", async () => {
    const { client, grant, userId } = await fixture("dynamic");
    const rotation = await refreshOAuthGrant({
      client,
      refreshToken: grant.refreshToken,
    });
    expect(rotation.status).toBe(200);
    const successor = v.parse(tokensSchema, await rotation.json());
    const otherClient = await registerOAuthClient(undefined, "none");
    const rowsBefore = await countTokenRows({
      clientId: client.clientId,
      userId,
    });
    const response = await refreshOAuthGrant({
      client: otherClient,
      refreshToken: grant.refreshToken,
    });
    expect(response.status).toBe(400);
    const refusal = await response.json();
    expect(refusal).toMatchObject({ error: "invalid_grant" });
    expect(refusal).not.toHaveProperty("access_token");
    expect(refusal).not.toHaveProperty("refresh_token");
    expect(await countTokenRows({ clientId: client.clientId, userId })).toEqual(
      rowsBefore,
    );
    const valid = await refreshOAuthGrant({
      client,
      refreshToken: successor.refresh_token,
    });
    expect(valid.status).toBe(200);
  });

  test.each(["unknown", "expired", "revoked"] as const)(
    "answers invalid_grant for a %s refresh token",
    async (state) => {
      const { client, grant } = await fixture("dynamic");
      switch (state) {
        case "unknown":
          break;
        case "expired":
          await rootDb
            .update(oauthRefreshToken)
            .set({ expiresAt: new Date(0) })
            .where(eq(oauthRefreshToken.clientId, client.clientId));
          break;
        case "revoked":
          await rootDb
            .update(oauthRefreshToken)
            .set({ revoked: new Date() })
            .where(eq(oauthRefreshToken.clientId, client.clientId));
          break;
        default: {
          const exhaustive: never = state;
          panic(`Unknown refresh token state: ${String(exhaustive)}`);
        }
      }
      const response = await refreshOAuthGrant({
        client,
        refreshToken:
          state === "unknown" ? "unknown-refresh-token" : grant.refreshToken,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_grant" });
    },
  );

  test("accepts form grants with a resource and binds the signed audience to that resource", async () => {
    const { client, grant } = await fixture("dynamic");
    const response = await sendAuthRequest(
      getAuth(),
      new Request(getAuthEndpointUrl("jwks")),
    );
    expect(response.status).toBe(200);
    const keys = createLocalJWKSet(
      v.parse(
        v.object({ keys: v.array(v.looseObject({ kty: v.string() })) }),
        await response.json(),
      ),
    );
    const refreshed = await refreshOAuthGrant({
      client,
      refreshToken: grant.refreshToken,
    });
    expect(refreshed.status).toBe(200);
    const successor = v.parse(tokensSchema, await refreshed.json());
    for (const accessToken of [grant.accessToken, successor.access_token]) {
      const accepted = await jwtVerify(accessToken, keys, {
        issuer: getAuthIssuerUrl(),
        audience: getMcpResourceUrl(),
      });
      expect(accepted.payload.aud).toBe(getMcpResourceUrl());
      for (const mode of MCP_MODES) {
        const { verifyOptions } = getMcpAccessTokenVerificationOptions(mode);
        if (mode === "default") {
          expect(
            await jwtVerify(accessToken, keys, verifyOptions),
          ).toMatchObject({ payload: { aud: getMcpResourceUrl() } });
          continue;
        }
        expect(
          await rejectionOf(jwtVerify(accessToken, keys, verifyOptions)),
        ).toMatchObject({
          code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
          claim: "aud",
        });
      }
    }
  });
});
