import { Result } from "better-result";
import { expect, test } from "bun:test";
import { generateKeyPair, SignJWT } from "jose";
import { createServer } from "node:net";

import { AGENT_AUTH_ID_JAG_JWT_TYP } from "@/api/agent-auth/constants";
import { verifyIdJagAssertion } from "@/api/agent-auth/id-jag";
import type { IdJagProfile } from "@/api/agent-auth/id-jag";

const AUDIENCE = "https://stella.example.test";

const assertionFrom = async (issuer: string) => {
  const { privateKey } = await generateKeyPair("ES256");
  return await new SignJWT({ sub: "subject", jti: Bun.randomUUIDv7() })
    .setProtectedHeader({ alg: "ES256", typ: AGENT_AUTH_ID_JAG_JWT_TYP })
    .setIssuer(issuer)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
};

/** A listener on this computer that counts who connects to it. */
const withListener = async (
  run: (listener: { port: number; connections: () => number }) => Promise<void>,
) => {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  const listening = Promise.withResolvers<undefined>();
  server.listen(0, "127.0.0.1", () => {
    listening.resolve(undefined);
  });
  await listening.promise;
  try {
    const address = server.address();
    expect(address).toMatchObject({ family: "IPv4" });
    if (address !== null && typeof address !== "string") {
      await run({ port: address.port, connections: () => connections });
    }
  } finally {
    server.close();
  }
};

test.each([
  ["a private address", "127.0.0.1", "issuer_jwks"],
  ["a private address", "127.0.0.1", "openid_configuration"],
  ["a name that resolves to one", "localhost", "issuer_jwks"],
  ["a name that resolves to one", "localhost", "openid_configuration"],
] as const)(
  "an issuer at %s (%s) is not asked for its %s",
  async (_kind, host, source) => {
    await withListener(async ({ port, connections }) => {
      const issuer = `https://${host}:${String(port)}`;
      const profile: IdJagProfile<{ issuer: string }> = {
        findTrustedIssuer: async (asked) =>
          await Promise.resolve({ issuer: asked }),
        keySource:
          source === "issuer_jwks"
            ? { kind: source }
            : { kind: source, jwksOrigins: [issuer] },
        maxLifetimeSeconds: null,
        algorithms: ["ES256"],
        requiredClaims: [],
        audience: AUDIENCE,
        singleAudience: true,
      };
      const verified = await verifyIdJagAssertion(
        await assertionFrom(issuer),
        profile,
      );
      expect(Result.isError(verified) && verified.error.reason).toBe(
        "keys_unavailable",
      );
      expect(connections()).toBe(0);
    });
  },
);
