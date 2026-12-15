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
import {
  McpAuthenticationError,
  McpTokenVerificationError,
} from "@/api/mcp/errors";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

const ISSUER = "https://issuer.example.test";
const AUDIENCE = "https://resource.example.test/mcp";

const KEY_OPTIONS = {
  EdDSA: { crv: "Ed25519" },
  ES256: {},
} as const;
type Alg = keyof typeof KEY_OPTIONS;

type SigningKey = {
  alg: Alg;
  kid: string;
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  jwk: JWK;
};

const signingKey = async (alg: Alg, kid: string): Promise<SigningKey> => {
  const { privateKey, publicKey } = await generateKeyPair(
    alg,
    KEY_OPTIONS[alg],
  );
  const jwk = { ...(await exportJWK(publicKey)), alg, kid, use: "sig" };
  return { alg, kid, privateKey, jwk };
};

/** A service token signed with `key`, naming it by its `kid`. */
const serviceToken = async ({ alg, kid, privateKey }: SigningKey) =>
  await new SignJWT({
    [SERVICE_CLIENT_PRINCIPAL_CLAIM]: SERVICE_CLIENT_PRINCIPAL,
  })
    .setProtectedHeader({ alg, kid })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

/**
 * An auth server whose JWT plugin publishes `published` keys, read the way
 * the provider reads a server's own keys: through the plugin's key endpoint,
 * in process. Its context carries an adapter, so the provider caches the
 * keys under it as it does for the real server. `reads` counts key reads;
 * `failWith` makes the next reads fail.
 */
const keyStore = (published: JWK[]) => {
  const state: {
    published: JWK[];
    reads: number;
    failWith: Error | null;
  } = { published, reads: 0, failWith: null };
  const context = {
    baseURL: ISSUER,
    adapter: {},
    getPlugin: (id: string) =>
      id === "jwt"
        ? {
            id,
            options: {},
            endpoints: {
              getJwks: async () => {
                state.reads += 1;
                if (state.failWith !== null) {
                  throw state.failWith;
                }
                return await Promise.resolve({ keys: state.published });
              },
            },
          }
        : undefined,
  };
  const authServer: TokenIssuer = {
    options: {},
    $context: Promise.resolve(context),
  };
  return { state, authServer };
};

/** Verifies with every request refused, and counts the requests it tried. */
const verify = async (token: string, authServer: () => TokenIssuer) => {
  const fetches = { count: 0 };
  const refuse = Object.assign(
    async () => {
      fetches.count += 1;
      return await Promise.reject(new Error("verification sent a request"));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  const verified = await withTestFetch(
    refuse,
    async () =>
      await verifyOAuthToken(token, {
        verifyOptions: { audience: AUDIENCE, issuer: ISSUER },
        authServer,
      }),
  );
  return { verified, requests: fetches.count };
};

const errorOf = <T, E>(result: Result<T, E>): E =>
  Result.isError(result)
    ? result.error
    : panic("Expected verification to fail");

describe("bearer token verification", () => {
  test("accepts a token signed with the configured key type, reading the keys without a request", async () => {
    expect(AUTH_JWT_KEY_PAIR.alg).toBe("EdDSA");
    const key = await signingKey("EdDSA", "current");
    const { authServer } = keyStore([key.jwk]);
    const { verified, requests } = await verify(
      await serviceToken(key),
      () => authServer,
    );
    expect(Result.isOk(verified)).toBe(true);
    expect(requests).toBe(0);
  });

  test("rejects a token whose published key declares another algorithm", async () => {
    const key = await signingKey("ES256", "other-alg");
    const { authServer } = keyStore([key.jwk]);
    const token = await serviceToken(key);
    // Control: without the pinned algorithm the provider verifier accepts
    // this token, so the rejection below comes from the pin alone.
    const unpinned = await oauthProviderResourceClient(authServer)
      .getActions()
      .verifyBearerToken(token, {
        verifyOptions: { audience: AUDIENCE, issuer: ISSUER },
      });
    expect(unpinned[SERVICE_CLIENT_PRINCIPAL_CLAIM]).toBe(
      SERVICE_CLIENT_PRINCIPAL,
    );

    const { verified, requests } = await verify(token, () => authServer);
    expect(errorOf(verified)).toBeInstanceOf(McpAuthenticationError);
    expect(requests).toBe(0);
  });

  test("reads the keys once and serves later tokens from the cache", async () => {
    const key = await signingKey("EdDSA", "cached");
    const { state, authServer } = keyStore([key.jwk]);
    for (let request = 0; request < 3; request += 1) {
      const { verified } = await verify(
        await serviceToken(key),
        () => authServer,
      );
      expect(Result.isOk(verified)).toBe(true);
    }
    expect(state.reads).toBe(1);
  });

  test("a token signed by a key rotated in after the cache filled reads the keys again and is accepted", async () => {
    const current = await signingKey("EdDSA", "current");
    const next = await signingKey("EdDSA", "next");
    const { state, authServer } = keyStore([current.jwk]);
    const warmed = await verify(await serviceToken(current), () => authServer);
    expect(Result.isOk(warmed.verified)).toBe(true);

    state.published = [current.jwk, next.jwk];
    const rotated = await verify(await serviceToken(next), () => authServer);
    expect(Result.isOk(rotated.verified)).toBe(true);
    expect(state.reads).toBe(2);
    expect(rotated.requests).toBe(0);
  });

  test("a token naming a key the server never published is rejected after one more read", async () => {
    const current = await signingKey("EdDSA", "current");
    const stranger = await signingKey("EdDSA", "stranger");
    const { state, authServer } = keyStore([current.jwk]);
    const warmed = await verify(await serviceToken(current), () => authServer);
    expect(Result.isOk(warmed.verified)).toBe(true);

    const { verified } = await verify(
      await serviceToken(stranger),
      () => authServer,
    );
    expect(errorOf(verified)).toBeInstanceOf(McpAuthenticationError);
    expect(state.reads).toBe(2);
  });

  test("a key store that cannot be read fails closed, as an outage and not as a bad token", async () => {
    const key = await signingKey("EdDSA", "unreadable");
    const { state, authServer } = keyStore([key.jwk]);
    state.failWith = new Error("The key store read failed");
    const { verified, requests } = await verify(
      await serviceToken(key),
      () => authServer,
    );
    expect(errorOf(verified)).toBeInstanceOf(McpTokenVerificationError);
    expect(requests).toBe(0);
  });

  test("an auth server that cannot be built is a typed outage", async () => {
    const key = await signingKey("EdDSA", "unbuilt");
    const { verified } = await verify(await serviceToken(key), () =>
      panic("The auth server could not be built"),
    );
    expect(errorOf(verified)).toBeInstanceOf(McpTokenVerificationError);
  });
});
