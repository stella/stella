import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  DESKTOP_ACCOUNT_LINK_PROTOCOL,
  DESKTOP_ACCOUNT_POLICY,
  DESKTOP_ACCOUNT_PROTOCOL_HEADER,
} from "@stll/api-contract/desktop-registry";

import { createDesktopLinkRedeemHandler } from "@/api/handlers/desktop-registry/redeem-link";
import { createHttpApp } from "@/api/http/app";
import { PRIVATE_CACHE_CONTROL, responseCachePolicy } from "@/api/http/cache";
import { routes } from "@/api/http/route";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandActorSessionIdentity } from "@/api/lib/safe-id-boundaries";
import {
  claimFixtureDeviceProof,
  createDesktopDeviceSigner,
} from "@/api/tests/helpers/desktop-device-proof";
import { serveForTest } from "@/api/tests/helpers/test-server";

type RedemptionServices = NonNullable<
  Parameters<typeof createDesktopLinkRedeemHandler>[0]
>;
type RedemptionScenario =
  | "credential"
  | "invalid-credential"
  | "connected"
  | "other-user"
  | "other-organization"
  | "issue-failure";

const createRedemptionFixture = async (
  scenario: RedemptionScenario,
  protocol: string | null = String(DESKTOP_ACCOUNT_POLICY.linkProtocol),
) => {
  const device = await createDesktopDeviceSigner();
  const identity = {
    deviceJkt: device.deviceJkt,
    ...brandActorSessionIdentity({
      userId: "user-1",
      organizationId: "organization-1",
    }),
    sessionId: "issuing-session",
  };
  const key = "stella_dr_fixture";
  const expiresAt = new Date("2026-10-08T12:00:00.000Z");
  const serviceCalls: string[] = [];
  const grantBodies: unknown[] = [];
  const mintIdentities: unknown[] = [];
  const services = {
    authorizeGrant: async (body, request, proof) => {
      expect(request.headers.has("DPoP")).toBe(true);
      if (
        ["connected", "other-user", "other-organization"].includes(scenario)
      ) {
        expect(proof?.proof.thumbprint).toBe(device.deviceJkt);
        expect(proof?.proof.nonce).toBe("90123344-5566-7788-9900-aabbccddeeff");
      } else {
        expect(proof).toBeUndefined();
      }
      serviceCalls.push("authorizeGrant");
      grantBodies.push(body);
      return Result.ok(identity);
    },
    authorizeLinkedAccount: async (request) => {
      serviceCalls.push("authorizeLinkedAccount");
      expect(request.headers.get("authorization")).toBe(
        "Bearer stella_dr_existing",
      );
      if (scenario === "invalid-credential") {
        return Result.err(
          new HandlerError({
            status: 401,
            message: "Desktop account is unavailable",
          }),
        );
      }
      const linkedIdentity = brandActorSessionIdentity({
        userId: scenario === "other-user" ? "user-2" : identity.userId,
        organizationId:
          scenario === "other-organization"
            ? "organization-2"
            : identity.organizationId,
      });
      return Result.ok({
        featureAccessSnapshot: buildFeatureAccessSnapshot({
          organizationId: linkedIdentity.organizationId,
          userId: linkedIdentity.userId,
          identity: {
            email: `${linkedIdentity.userId}@example.test`,
            emailVerified: true,
          },
          enrolments: [],
        }),
        ...linkedIdentity,
        memberRole: sessionMemberRole("member"),
        keyId: "existing-key",
        consumedProof: await claimFixtureDeviceProof({
          request,
          deviceJkt: device.deviceJkt,
          keyId: "existing-key",
          credential: "stella_dr_existing",
        }),
        // Every service owns its persistence, so an accidental database call
        // must fail this test.
        scopedDb: async () =>
          panic("Unexpected database call in redemption fixture"),
      });
    },
    issueCredential: async (issuedIdentity, request) => {
      serviceCalls.push("issueCredential");
      expect(request.headers.has("DPoP")).toBe(true);
      mintIdentities.push(issuedIdentity);
      return scenario === "issue-failure"
        ? Result.err(
            new HandlerError({
              status: 503,
              code: "internal_error",
              message: "Could not connect desktop account",
            }),
          )
        : Result.ok({
            account: { email: "lawyer@example.com", name: "Example Lawyer" },
            organizationName: "Example Organization",
            key,
            expiresAt,
          });
    },
  } satisfies RedemptionServices;
  const route = createDesktopLinkRedeemHandler(services);
  // The production stages that decide every answer's Cache-Control and
  // answer failures, around the redemption route alone.
  const serve = () =>
    serveForTest(
      createHttpApp({
        routes: routes({ "/redeem-link": { POST: route } }),
        middleware: [responseCachePolicy, errorBoundary],
      }),
    );
  const body = {
    correlationId: "90123344-5566-7788-9900-aabbccddeeff",
    verifier: "a".repeat(64),
    deviceJkt: device.deviceJkt,
    expectedUserId: identity.userId,
    expectedOrganizationId: identity.organizationId,
  };
  const unsignedRequest = new Request("http://localhost/redeem-link", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(protocol === null
        ? {}
        : { [DESKTOP_ACCOUNT_PROTOCOL_HEADER]: protocol }),
      ...([
        "connected",
        "other-user",
        "other-organization",
        "invalid-credential",
      ].includes(scenario) && { authorization: "Bearer stella_dr_existing" }),
    },
    body: JSON.stringify(body),
  });
  const request = await device.signRequest({
    request: unsignedRequest,
    nonce: body.correlationId,
    ...(unsignedRequest.headers.has("authorization")
      ? { credential: "stella_dr_existing" }
      : {}),
  });
  return {
    serve,
    request,
    body,
    identity,
    key,
    expiresAt,
    serviceCalls,
    grantBodies,
    mintIdentities,
  };
};

const { minimum, current } = DESKTOP_ACCOUNT_LINK_PROTOCOL;
const ACCEPTED_PROTOCOLS = Array.from(
  { length: current - minimum + 1 },
  (_, index) => String(minimum + index),
);
const REFUSED_PROTOCOLS = [
  null,
  "invalid",
  String(minimum - 1),
  String(current + 1),
];

describe("desktop link redemption over HTTP", () => {
  test("installed desktops and this build speak an accepted protocol", () => {
    expect(ACCEPTED_PROTOCOLS).toEqual(["6", "7", "8"]);
  });

  for (const scenario of ["credential", "connected"] as const) {
    for (const protocol of [...ACCEPTED_PROTOCOLS, ...REFUSED_PROTOCOLS]) {
      test(`${scenario} redemption requires supported protocol ${String(protocol)}`, async () => {
        const fixture = await createRedemptionFixture(scenario, protocol);
        await using server = fixture.serve();
        const response = await server.fetch(fixture.request);
        if (protocol !== null && ACCEPTED_PROTOCOLS.includes(protocol)) {
          expect(response.status).toBe(200);
          expect(fixture.grantBodies).toEqual([fixture.body]);
          if (scenario === "credential") {
            expect(fixture.mintIdentities).toEqual([fixture.identity]);
          } else {
            expect(fixture.serviceCalls).toContain("authorizeLinkedAccount");
            expect(fixture.mintIdentities).toEqual([]);
          }
          return;
        }
        expect(response.status).toBe(426);
        expect(fixture.serviceCalls).toEqual([]);
        expect(fixture.grantBodies).toEqual([]);
        expect(fixture.mintIdentities).toEqual([]);
        const payload: unknown = await response.json();
        expect(payload).toMatchObject({
          code: "desktop_update_required",
          message: "Update stella desktop",
          retryable: false,
        });
        expect(payload).not.toHaveProperty("key");
      });
    }
  }

  test("issues an audited account credential with organization display data and no-store", async () => {
    const fixture = await createRedemptionFixture("credential");
    await using server = fixture.serve();
    const response = await server.fetch(fixture.request);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(PRIVATE_CACHE_CONTROL);
    const payload: unknown = await response.json();
    expect(payload).toMatchObject({
      status: "credential",
      account: { email: "lawyer@example.com", name: "Example Lawyer" },
      organizationName: "Example Organization",
      key: fixture.key,
      expiresAt: fixture.expiresAt.toISOString(),
    });
    expect(fixture.grantBodies).toEqual([fixture.body]);
    expect(fixture.mintIdentities).toEqual([fixture.identity]);
  });

  test("an existing credential for the same identity confirms the link without minting", async () => {
    const fixture = await createRedemptionFixture("connected");
    await using server = fixture.serve();
    const response = await server.fetch(fixture.request);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(PRIVATE_CACHE_CONTROL);
    expect(await response.json()).toEqual({
      status: "connected",
      identity: {
        userId: fixture.identity.userId,
        organizationId: fixture.identity.organizationId,
      },
    });
    expect(fixture.grantBodies).toEqual([fixture.body]);
    expect(fixture.mintIdentities).toEqual([]);
  });

  test("a bearer for another user or organization cannot confirm the granted identity", async () => {
    for (const scenario of ["other-user", "other-organization"] as const) {
      const fixture = await createRedemptionFixture(scenario);
      await using server = fixture.serve();
      const response = await server.fetch(fixture.request);
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe(PRIVATE_CACHE_CONTROL);
      expect(await response.json()).toEqual({
        message: "Desktop account is unavailable",
      });
      expect(fixture.grantBodies).toEqual([fixture.body]);
      expect(fixture.mintIdentities).toEqual([]);
    }
  });

  test("an unavailable linked credential leaves the connection request unclaimed", async () => {
    const fixture = await createRedemptionFixture("invalid-credential");
    await using server = fixture.serve();
    const response = await server.fetch(fixture.request);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe(PRIVATE_CACHE_CONTROL);
    expect(fixture.grantBodies).toEqual([]);
    expect(fixture.mintIdentities).toEqual([]);
  });

  test("a credential issuer failure returns its refusal without a credential", async () => {
    const fixture = await createRedemptionFixture("issue-failure");
    await using server = fixture.serve();
    const response = await server.fetch(fixture.request);
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe(PRIVATE_CACHE_CONTROL);
    expect(await response.json()).toEqual({
      code: "internal_error",
      message: "Could not connect desktop account",
    });
    expect(fixture.mintIdentities).toEqual([fixture.identity]);
  });
});
