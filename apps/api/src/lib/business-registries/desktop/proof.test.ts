import { defaultKeyHasher } from "@better-auth/api-key";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  calculateJwkThumbprint,
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  SignJWT,
} from "jose";
import { randomBytes } from "node:crypto";

import { DESKTOP_ACCOUNT_POLICY } from "@stll/api-contract/desktop-registry";
import { sha256Base64Url } from "@stll/sha256/bun";

import { apikey, member, organization, user } from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import { desktopDeviceProofReplays } from "@/api/db/schema/desktop-device-proof-replay";
import { env } from "@/api/env";
import renewDesktopAccount from "@/api/handlers/desktop-registry/renew";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { serveForTest } from "@/api/tests/helpers/test-server";

import {
  DESKTOP_REGISTRY_KEY_CONFIG,
  DESKTOP_REGISTRY_KEY_PREFIX,
  DESKTOP_REGISTRY_KEY_SECONDS,
  DESKTOP_REGISTRY_ROTATION_INTERVAL_SECONDS,
} from "./config";
import { desktopProofRequestUrl, VerifiedDesktopDeviceProof } from "./proof";

const NOW = new Date("2026-10-06T12:00:00.000Z");
const IAT = NOW.getTime() / 1000;
const PROOF_URL = "https://api.example.test/v1/desktop-account/renew";
const CREDENTIAL = `stella_dr_${"1".repeat(128)}`;
const ATH = sha256Base64Url(CREDENTIAL);

const DEFAULT_ACCOUNT_BINDING = {
  type: "account",
  keyId: "fixture-key",
  credential: CREDENTIAL,
} as const;

/** The key a desktop makes now, and the one installed desktops linked with. */
const DEVICE_ALGORITHMS = ["ML-DSA-65", "ES256"] as const;
type DeviceAlgorithm = (typeof DEVICE_ALGORITHMS)[number];

const fixture = async (alg: DeviceAlgorithm = "ML-DSA-65") => {
  const keys = await generateKeyPair(alg, { extractable: true });
  const jwk = await exportJWK(keys.publicKey);
  const thumbprint = await calculateJwkThumbprint(jwk);
  const sign = async (payload: Record<string, unknown>) =>
    await new SignJWT(payload)
      .setProtectedHeader({ typ: "dpop+jwt", alg, jwk })
      .sign(keys.privateKey);
  const verify = async (compact: string, now = NOW) =>
    await VerifiedDesktopDeviceProof.verify({
      request: new Request(`${PROOF_URL}?view=one`, {
        method: "POST",
        headers: { DPoP: compact },
      }),
      expectedUrl: `${PROOF_URL}?view=one#fragment`,
      expectedThumbprint: thumbprint,
      binding: DEFAULT_ACCOUNT_BINDING,
      now,
    });
  return { keys, jwk, thumbprint, sign, verify };
};

const claims = () => ({
  htm: "POST",
  htu: PROOF_URL,
  iat: IAT,
  jti: Bun.randomUUIDv7(),
  ath: ATH,
});
type ProofResult = Awaited<
  ReturnType<typeof VerifiedDesktopDeviceProof.verify>
>;
const expectRefusal = (result: ProofResult, code = "desktop_proof_invalid") => {
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error).toMatchObject({ status: 401, code, retryable: false });
  }
};

describe("desktop account request proofs", () => {
  test.each(DEVICE_ALGORITHMS)(
    "a valid signed %s account proof is accepted",
    async (alg) => {
      const { sign, verify, thumbprint } = await fixture(alg);
      const payload = claims();
      const result = await verify(await sign(payload));
      if (result.isErr()) {
        panic(result.error.message);
      }
      expect(result.value).toBeInstanceOf(VerifiedDesktopDeviceProof);
      expect(result.value).toMatchObject({
        thumbprint,
        jti: payload.jti,
        binding: {
          type: "account",
          keyId: "fixture-key",
          credentialHash: await defaultKeyHasher(CREDENTIAL),
        },
      });
      expect(result.value.expiresAt).toEqual(new Date(NOW.getTime() + 61_000));
    },
  );

  test("a linked device's key is never replaced by one of another type", async () => {
    const devices = {
      "ML-DSA-65": await fixture("ML-DSA-65"),
      ES256: await fixture("ES256"),
    };
    for (const [linked, other] of [
      ["ML-DSA-65", "ES256"],
      ["ES256", "ML-DSA-65"],
    ] as const) {
      expectRefusal(
        await devices[linked].verify(await devices[other].sign(claims())),
        "desktop_device_mismatch",
      );
    }
  });

  test.each(DEVICE_ALGORITHMS)("a changed %s proof is refused", async (alg) => {
    const { sign, verify } = await fixture(alg);
    const segments = (await sign(claims())).split(".");
    const otherPayload =
      (await sign(claims())).split(".").at(1) ?? panic("Empty payload");
    expectRefusal(await verify(segments.with(1, otherPayload).join(".")));
  });

  test("a header whose algorithm, key and key size disagree is refused", async () => {
    const { keys, jwk, verify } = await fixture();
    const classical = await fixture("ES256");
    const smaller = await generateKeyPair("ML-DSA-44", { extractable: true });
    const smallerJwk = await exportJWK(smaller.publicKey);
    const signAs = async (
      header: { alg: string; jwk: object },
      key: CryptoKey,
    ) =>
      await new SignJWT(claims())
        .setProtectedHeader({ typ: "dpop+jwt", ...header })
        .sign(key);
    for (const proof of [
      await signAs({ alg: "ML-DSA-65", jwk: classical.jwk }, keys.privateKey),
      await signAs({ alg: "ES256", jwk }, classical.keys.privateKey),
      await signAs(
        { alg: "ML-DSA-65", jwk: { ...jwk, alg: "ML-DSA-44" } },
        keys.privateKey,
      ),
      await signAs({ alg: "ML-DSA-44", jwk: smallerJwk }, smaller.privateKey),
      await signAs(
        { alg: "ML-DSA-65", jwk: { ...jwk, pub: jwk.pub?.slice(4) } },
        keys.privateKey,
      ),
    ]) {
      expectRefusal(await verify(proof));
    }
  });

  test("an oversized proof is refused", async () => {
    const { sign, verify } = await fixture();
    expectRefusal(
      await verify(await sign({ ...claims(), padding: "a".repeat(2048) })),
    );
  });

  test("a proof beyond the future-skew allowance is refused", async () => {
    const { sign, verify } = await fixture();
    expectRefusal(
      await verify(
        await sign({
          ...claims(),
          iat: IAT + DESKTOP_ACCOUNT_POLICY.clockSkewSeconds + 1,
        }),
      ),
      "desktop_proof_expired",
    );
  });

  test("rejects non-canonical base64url", async () => {
    const { sign, verify } = await fixture();
    const compact = await sign(claims());
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const segments = compact.split(".");
    // A segment whose length is not a multiple of four ends in a character
    // with unused low bits; flipping one keeps the decoded bytes identical.
    const variants = segments.flatMap((segment, index) => {
      if (segment.length % 4 === 0) {
        return [];
      }
      const last = alphabet.indexOf(segment.at(-1) ?? panic("Empty segment"));
      const flipped = last % 2 === 0 ? last + 1 : last - 1;
      const siblingCharacter =
        alphabet.at(flipped) ?? panic("Invalid base64url character");
      const sibling = `${segment.slice(0, -1)}${siblingCharacter}`;
      expect(Buffer.from(sibling, "base64url")).toEqual(
        Buffer.from(segment, "base64url"),
      );
      return [segments.with(index, sibling).join(".")];
    });
    expect(variants.length).toBeGreaterThan(0);
    for (const variant of [...variants, `${compact}AAA`]) {
      expectRefusal(await verify(variant));
    }
    expect((await verify(compact)).isOk()).toBe(true);
  });

  test("a missing request proof is refused", async () => {
    const { thumbprint } = await fixture();
    expectRefusal(
      await VerifiedDesktopDeviceProof.verify({
        request: new Request(PROOF_URL, { method: "POST" }),
        expectedUrl: PROOF_URL,
        expectedThumbprint: thumbprint,
        binding: DEFAULT_ACCOUNT_BINDING,
        now: NOW,
      }),
    );
  });
});

const databaseUrl = process.env["DATABASE_URL"];
const postgresEnabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

describe.skipIf(!postgresEnabled)(
  "desktop proof refusal persistence (postgres)",
  () => {
    test("an invalid signature is refused without changing account state", async () => {
      if (!databaseUrl) {
        panic("DATABASE_URL required");
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const db = openClient().db;
        const device = await fixture();
        const unrelatedKeys = await generateKeyPair("ML-DSA-65");
        const userId = mintAuthProviderId<"user">();
        const organizationId = mintAuthProviderId<"organization">();
        const keyId = mintAuthProviderIdValue();
        const credential = `${DESKTOP_REGISTRY_KEY_PREFIX}${randomBytes(64).toHex()}`;
        const successorKey = `${DESKTOP_REGISTRY_KEY_PREFIX}${randomBytes(64).toHex()}`;
        const now = new Date();
        await db.transaction(async (tx) => {
          await tx.insert(user).values({
            id: userId,
            name: "Proof fixture",
            email: `${userId}@example.test`,
            emailVerified: true,
          });
          await tx.insert(organization).values({
            id: organizationId,
            name: "Proof fixture",
            slug: organizationId,
            createdAt: now,
          });
          await tx.insert(member).values({
            id: mintAuthProviderIdValue(),
            userId,
            organizationId,
            role: "member",
            createdAt: now,
          });
          await tx.insert(apikey).values({
            id: keyId,
            configId: DESKTOP_REGISTRY_KEY_CONFIG,
            referenceId: userId,
            key: await defaultKeyHasher(credential),
            enabled: true,
            expiresAt: null,
            rateLimitEnabled: true,
            rateLimitTimeWindow: 60_000,
            rateLimitMax: 60,
            requestCount: 0,
            metadata: JSON.stringify({
              purpose: DESKTOP_REGISTRY_KEY_CONFIG,
              organizationId,
              deviceJkt: device.thumbprint,
              inactivityExpiresAt: new Date(
                now.getTime() +
                  (DESKTOP_REGISTRY_KEY_SECONDS -
                    DESKTOP_REGISTRY_ROTATION_INTERVAL_SECONDS -
                    1) *
                    1000,
              ).toISOString(),
            }),
          });
        });
        try {
          const requestOptions = {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${credential}`,
            },
            body: JSON.stringify({ type: "rotate", successorKey }),
          };
          const request = new Request("http://localhost/renew", requestOptions);
          const expectedUrl = desktopProofRequestUrl(
            request,
            env.PUBLIC_URL ?? env.BETTER_AUTH_URL,
          );
          const payload = {
            ...claims(),
            htu: expectedUrl,
            iat: Math.floor(now.getTime() / 1000),
            ath: sha256Base64Url(credential),
          };
          const valid = await device.sign(payload);
          const invalid = await new SignJWT(payload)
            .setProtectedHeader({
              typ: "dpop+jwt",
              alg: "ML-DSA-65",
              jwk: device.jwk,
            })
            .sign(unrelatedKeys.privateKey);
          expect(invalid).not.toBe(valid);
          expect(decodeProtectedHeader(invalid)).toEqual(
            decodeProtectedHeader(valid),
          );
          const invalidPayload = decodeJwt(invalid);
          expect(invalidPayload).toEqual(payload);
          const verification = {
            request: new Request("http://localhost/renew", requestOptions),
            expectedUrl,
            expectedThumbprint: device.thumbprint,
            binding: { type: "account", keyId, credential },
            now,
          } as const;
          verification.request.headers.set("DPoP", valid);
          expect(
            (await VerifiedDesktopDeviceProof.verify(verification)).isOk(),
          ).toBe(true);
          verification.request.headers.set("DPoP", invalid);
          expectRefusal(await VerifiedDesktopDeviceProof.verify(verification));
          const credentialColumns = {
            id: apikey.id,
            key: apikey.key,
            enabled: apikey.enabled,
            expiresAt: apikey.expiresAt,
            metadata: apikey.metadata,
          };
          const before = await db
            .select(credentialColumns)
            .from(apikey)
            .where(eq(apikey.referenceId, userId));
          expect(before).toHaveLength(1);
          request.headers.set("DPoP", invalid);
          await using server = serveForTest(
            createHttpApp({
              middleware: [errorBoundary],
              routes: routes({ "/renew": { POST: renewDesktopAccount } }),
            }),
          );
          const response = await server.fetch(request);
          expect(response.status).toBe(401);
          expect(await response.json()).toMatchObject({
            code: "desktop_proof_invalid",
          });
          expect(
            await db
              .select(credentialColumns)
              .from(apikey)
              .where(eq(apikey.referenceId, userId)),
          ).toEqual(before);
          expect(
            await db
              .select({ jti: desktopDeviceProofReplays.jti })
              .from(desktopDeviceProofReplays)
              .where(eq(desktopDeviceProofReplays.jkt, device.thumbprint)),
          ).toEqual([]);
          expect(
            await db
              .select({ id: auditLogs.id })
              .from(auditLogs)
              .where(eq(auditLogs.organizationId, organizationId)),
          ).toEqual([]);
        } finally {
          await db
            .delete(desktopDeviceProofReplays)
            .where(eq(desktopDeviceProofReplays.jkt, device.thumbprint));
          await db
            .delete(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId));
          await db.delete(apikey).where(eq(apikey.referenceId, userId));
          await deleteOrganizationsForTest(db, [organizationId]);
          await db.delete(user).where(eq(user.id, userId));
        }
      });
    });
  },
);
