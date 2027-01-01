import { defaultKeyHasher } from "@better-auth/api-key";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";

import {
  DESKTOP_ACCOUNT_POLICY,
  DESKTOP_ACCOUNT_PROTOCOL_HEADER,
} from "@stll/api-contract/desktop-registry";
import { sha256Hex } from "@stll/sha256/bun";

import {
  apikey,
  member,
  organization,
  session,
  user,
  verification,
} from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import { desktopDeviceProofReplays } from "@/api/db/schema/desktop-device-proof-replay";
import { createDesktopLinkRedeemHandler } from "@/api/handlers/desktop-registry/redeem-link";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { revokeAllUserDurableCredentials } from "@/api/lib/auth-artifacts";
import {
  DESKTOP_REGISTRY_KEY_CONFIG,
  DESKTOP_REGISTRY_KEY_PREFIX,
  DESKTOP_REGISTRY_KEY_SECONDS,
} from "@/api/lib/business-registries/desktop/config";
import { createDesktopLinkGrant } from "@/api/lib/business-registries/desktop/link-grant-store";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createDesktopDeviceSigner } from "@/api/tests/helpers/desktop-device-proof";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { serveForTest } from "@/api/tests/helpers/test-server";

// Every authorization operation and credential write here uses the production
// handler and its real database owners, including initial grant claims and
// existing account authorization.
const postgresUrl = process.env["DATABASE_URL"];
describe.skipIf(
  process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true" || !postgresUrl,
)("desktop link proof authorization boundary (postgres)", () => {
  // The device kinds a server meets: this release's desktop with the default
  // key, the same desktop when the operator chose ES256, and a desktop of
  // link protocol 7, which only has ES256 keys.
  const devices = [
    { algorithm: "ML-DSA-65", protocol: DESKTOP_ACCOUNT_POLICY.linkProtocol },
    { algorithm: "ES256", protocol: DESKTOP_ACCOUNT_POLICY.linkProtocol },
    { algorithm: "ES256", protocol: 7 },
  ] as const;
  // "reset-before-redeem": an access reset ended the browser session that
  // requested the link before the desktop redeemed it.
  const links = ["initial", "existing-account", "reset-before-redeem"] as const;
  const cases = devices.flatMap((device) =>
    links.flatMap((link) =>
      (["missing", "valid"] as const).map((proofState) => ({
        ...device,
        link,
        proofState,
      })),
    ),
  );
  for (const { algorithm, protocol, link, proofState } of cases) {
    test(`${algorithm} protocol ${protocol}: ${link} link ${proofState} proof is authorized before grant claim`, async () => {
      if (!postgresUrl) {
        panic("DATABASE_URL required");
      }
      await withGatedTestClients(postgresUrl, async ({ openClient }) => {
        const db = openClient().db;
        const device = await createDesktopDeviceSigner(algorithm);
        const userId = mintAuthProviderId<"user">();
        const organizationId = mintAuthProviderId<"organization">();
        const correlationId = Bun.randomUUIDv7();
        const verifier = "a".repeat(64);
        const credential = `${DESKTOP_REGISTRY_KEY_PREFIX}${randomBytes(64).toHex()}`;
        const keyId = mintAuthProviderIdValue();
        const sessionId = mintAuthProviderIdValue();
        await db.transaction(async (tx) => {
          await tx.insert(user).values({
            id: userId,
            name: "Proof boundary fixture",
            email: `${userId}@example.test`,
            emailVerified: true,
          });
          await tx.insert(organization).values({
            id: organizationId,
            name: "Proof boundary fixture",
            slug: organizationId,
            createdAt: new Date(),
          });
          await tx.insert(member).values({
            id: mintAuthProviderIdValue(),
            userId,
            organizationId,
            role: "member",
            createdAt: new Date(),
          });
          await tx.insert(session).values({
            id: sessionId,
            token: `token-${sessionId}`,
            userId,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
            updatedAt: new Date(),
          });
          if (link === "existing-account") {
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
                deviceJkt: device.deviceJkt,
                inactivityExpiresAt: new Date(
                  Date.now() + DESKTOP_REGISTRY_KEY_SECONDS * 1000,
                ).toISOString(),
              }),
            });
          }
        });
        try {
          const issued = await createDesktopLinkGrant({
            db,
            correlationId,
            verifierHash: sha256Hex(verifier),
            deviceJkt: device.deviceJkt,
            userId,
            organizationId,
            sessionId,
          });
          expect(issued.isOk()).toBe(true);
          if (link === "reset-before-redeem") {
            await db.transaction(
              async (tx) => await revokeAllUserDurableCredentials(tx, userId),
            );
          }
          const body = {
            correlationId,
            verifier,
            deviceJkt: device.deviceJkt,
            expectedUserId: userId,
            expectedOrganizationId: organizationId,
          };
          await using server = serveForTest(
            createHttpApp({
              routes: routes({
                "/redeem-link": { POST: createDesktopLinkRedeemHandler() },
              }),
              middleware: [errorBoundary],
            }),
          );
          const headers = new Headers({
            "content-type": "application/json",
            [DESKTOP_ACCOUNT_PROTOCOL_HEADER]: String(protocol),
          });
          if (link === "existing-account") {
            headers.set("authorization", `Bearer ${credential}`);
          }
          const requestOptions = {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          };
          const unsigned = new Request(
            "http://localhost/redeem-link",
            requestOptions,
          );
          const signed = await device.signRequest({
            request: new Request(unsigned.url, requestOptions),
            nonce: correlationId,
            ...(link === "existing-account" ? { credential } : {}),
          });
          const request = new Request(unsigned.url, requestOptions);
          if (proofState !== "missing") {
            request.headers.set(
              "DPoP",
              signed.headers.get("DPoP") ?? panic("Proof header required"),
            );
          }
          const response = await server.fetch(request);
          const payload: unknown = await response.json();
          const issues =
            proofState === "valid" && link !== "reset-before-redeem";
          expect(response.status).toBe(issues ? 200 : 401);
          const grant = await db
            .select({ id: verification.id })
            .from(verification)
            .where(eq(verification.id, `desktop-link:${correlationId}`));
          const keys = await db
            .select({ id: apikey.id })
            .from(apikey)
            .where(eq(apikey.referenceId, userId));
          const audit = await db
            .select({ id: auditLogs.id })
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId));
          if (proofState === "valid" && link === "reset-before-redeem") {
            expect(payload).toMatchObject({
              message: "Sign in again to connect stella desktop",
            });
            expect(grant).toEqual([]);
            expect(keys).toEqual([]);
            expect(audit).toEqual([]);
          } else if (proofState === "valid") {
            expect(payload).toMatchObject({
              status: link === "existing-account" ? "connected" : "credential",
            });
            expect(grant).toEqual([]);
            expect(keys).toHaveLength(1);
            expect(audit).toHaveLength(link === "existing-account" ? 0 : 1);
          } else {
            expect(payload).toMatchObject({
              code: "desktop_proof_invalid",
            });
            expect(grant).toHaveLength(1);
            expect(keys).toHaveLength(link === "existing-account" ? 1 : 0);
            expect(audit).toEqual([]);
          }
        } finally {
          await db
            .delete(verification)
            .where(eq(verification.id, `desktop-link:${correlationId}`));
          await db
            .delete(desktopDeviceProofReplays)
            .where(eq(desktopDeviceProofReplays.jkt, device.deviceJkt));
          await db
            .delete(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId));
          await db.delete(apikey).where(eq(apikey.referenceId, userId));
          await db.delete(member).where(eq(member.userId, userId));
          await deleteOrganizationsForTest(db, [organizationId]);
          await db.delete(user).where(eq(user.id, userId));
        }
      });
    });
  }
});
