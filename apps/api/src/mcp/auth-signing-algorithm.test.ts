import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import { AUTH_JWT_KEY_PAIR } from "@/api/lib/auth/jwt-signing-key";
import {
  SERVICE_CLIENT_PRINCIPAL,
  SERVICE_CLIENT_PRINCIPAL_CLAIM,
} from "@/api/lib/db/service-client-contract";
import { verifyOAuthToken } from "@/api/mcp/auth";
import { McpAuthenticationError } from "@/api/mcp/errors";

const ISSUER = "https://issuer.example.test";
const AUDIENCE = "https://resource.example.test/mcp";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(async () => {
  await Promise.all(servers.map(async (server) => await server.stop(true)));
});

const KEY_OPTIONS = {
  EdDSA: { crv: "Ed25519" },
  ES256: {},
} as const;

/**
 * Serves a JWKS whose only key declares `alg` and returns a service token
 * signed with it, so the real bearer verifier fetches and trusts that key.
 */
const tokenSignedWith = async (alg: keyof typeof KEY_OPTIONS) => {
  const { privateKey, publicKey } = await generateKeyPair(
    alg,
    KEY_OPTIONS[alg],
  );
  const jwk = { ...(await exportJWK(publicKey)), alg, kid: alg, use: "sig" };
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json({ keys: [jwk] }),
  });
  servers.push(server);
  const token = await new SignJWT({
    [SERVICE_CLIENT_PRINCIPAL_CLAIM]: SERVICE_CLIENT_PRINCIPAL,
  })
    .setProtectedHeader({ alg, kid: alg })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return { token, jwksUrl: server.url.href };
};

const verify = async ({
  token,
  jwksUrl,
}: Awaited<ReturnType<typeof tokenSignedWith>>) =>
  await verifyOAuthToken(token, {
    verificationOptions: {
      jwksUrl,
      verifyOptions: { audience: AUDIENCE, issuer: ISSUER },
    },
  });

describe("bearer token signing algorithm", () => {
  test("accepts a token signed with the configured key type", async () => {
    expect(AUTH_JWT_KEY_PAIR.alg).toBe("EdDSA");
    const verified = await verify(await tokenSignedWith("EdDSA"));
    expect(Result.isOk(verified)).toBe(true);
  });

  test("rejects a token whose published key declares another algorithm", async () => {
    const signed = await tokenSignedWith("ES256");
    // Control: without the pinned algorithm the provider verifier accepts
    // this token, so the rejection below comes from the pin alone.
    const unpinned = await oauthProviderResourceClient()
      .getActions()
      .verifyBearerToken(signed.token, {
        jwksUrl: signed.jwksUrl,
        verifyOptions: { audience: AUDIENCE, issuer: ISSUER },
      });
    expect(unpinned[SERVICE_CLIENT_PRINCIPAL_CLAIM]).toBe(
      SERVICE_CLIENT_PRINCIPAL,
    );

    const verified = await verify(signed);
    const error = Result.isError(verified)
      ? verified.error
      : panic("Expected the ES256 token to be rejected");
    expect(error).toBeInstanceOf(McpAuthenticationError);
  });
});
