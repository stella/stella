import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWK } from "jose";

import { AUTH_JWT_KEY_PAIR } from "@/api/lib/auth/jwt-signing-key";
import { verifyOAuthToken } from "@/api/lib/auth/oauth-token-verification";
import type { TokenIssuer } from "@/api/lib/auth/oauth-token-verification";
import {
  SERVICE_CLIENT_PRINCIPAL,
  SERVICE_CLIENT_PRINCIPAL_CLAIM,
} from "@/api/lib/db/service-client-contract";
import { McpAuthenticationError } from "@/api/mcp/errors";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

const ISSUER = "https://issuer.example.test";
const AUDIENCE = "https://resource.example.test/mcp";

const KEY_OPTIONS = {
  EdDSA: { crv: "Ed25519" },
  ES256: {},
} as const;

/**
 * An auth server whose JWT plugin publishes `jwk` as its only signing key,
 * read the way the provider reads a server's own keys: through the plugin's
 * key endpoint, in process.
 */
const authServerPublishing = (jwk: JWK): TokenIssuer => {
  const context = {
    baseURL: ISSUER,
    getPlugin: (id: string) =>
      id === "jwt"
        ? {
            id,
            options: {},
            endpoints: { getJwks: async () => ({ keys: [jwk] }) },
          }
        : undefined,
  };
  return { options: {}, $context: Promise.resolve(context) };
};

/** A service token signed with a fresh `alg` key its server publishes. */
const tokenSignedWith = async (alg: keyof typeof KEY_OPTIONS) => {
  const { privateKey, publicKey } = await generateKeyPair(
    alg,
    KEY_OPTIONS[alg],
  );
  const jwk = { ...(await exportJWK(publicKey)), alg, kid: alg, use: "sig" };
  const token = await new SignJWT({
    [SERVICE_CLIENT_PRINCIPAL_CLAIM]: SERVICE_CLIENT_PRINCIPAL,
  })
    .setProtectedHeader({ alg, kid: alg })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return { token, authServer: authServerPublishing(jwk) };
};

/** Verifies with every request refused, and counts the requests it tried. */
const verify = async ({
  token,
  authServer,
}: Awaited<ReturnType<typeof tokenSignedWith>>) => {
  let requests = 0;
  const refuse = Object.assign(
    async () => {
      requests += 1;
      return await Promise.reject(new Error("verification sent a request"));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  const verified = await withTestFetch(
    refuse,
    async () =>
      await verifyOAuthToken(token, {
        verifyOptions: { audience: AUDIENCE, issuer: ISSUER },
        authServer: () => authServer,
      }),
  );
  return { verified, requests };
};

describe("bearer token verification", () => {
  test("accepts a token signed with the configured key type, reading the keys without a request", async () => {
    expect(AUTH_JWT_KEY_PAIR.alg).toBe("EdDSA");
    const { verified, requests } = await verify(await tokenSignedWith("EdDSA"));
    expect(Result.isOk(verified)).toBe(true);
    expect(requests).toBe(0);
  });

  test("rejects a token whose published key declares another algorithm", async () => {
    const signed = await tokenSignedWith("ES256");
    // Control: without the pinned algorithm the provider verifier accepts
    // this token, so the rejection below comes from the pin alone.
    const unpinned = await oauthProviderResourceClient(signed.authServer)
      .getActions()
      .verifyBearerToken(signed.token, {
        verifyOptions: { audience: AUDIENCE, issuer: ISSUER },
      });
    expect(unpinned[SERVICE_CLIENT_PRINCIPAL_CLAIM]).toBe(
      SERVICE_CLIENT_PRINCIPAL,
    );

    const { verified, requests } = await verify(signed);
    const error = Result.isError(verified)
      ? verified.error
      : panic("Expected the ES256 token to be rejected");
    expect(error).toBeInstanceOf(McpAuthenticationError);
    expect(requests).toBe(0);
  });
});
