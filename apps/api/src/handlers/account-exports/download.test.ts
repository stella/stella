import { APIError } from "better-call";
import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { ACCOUNT_EXPORT_SCOPES } from "@stll/api-contract";
import { AI_CLIENT_ACCESS_STATUS } from "@stll/api-contract/ai-client-access";
import type { AiClientAccessStatus } from "@stll/api-contract/ai-client-access";

import { envBase } from "@/api/env-base";
import { createDownloadPersonalDataExport } from "@/api/handlers/account-exports/download";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { status } from "@/api/http/status";
import * as captureModule from "@/api/lib/analytics/capture";
import {
  AI_CLIENT_ACCESS_REJECTION_BODY,
  AUTH_REJECTION_BODY,
} from "@/api/lib/auth";
import type { OrganizationRefusalAudit } from "@/api/lib/auth/organization-refusal-audit";
import type { AiClientLookup } from "@/api/lib/db/ai-client-access";
import { recordContentDeliveryReceipt } from "@/api/lib/files/content-delivery";
import { logger } from "@/api/lib/observability/logger";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { openS3ObjectStreamIfPresent } from "@/api/lib/s3";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { authenticateAccountExportRequest } from "@/api/mcp/auth";
import { McpTokenVerificationError } from "@/api/mcp/errors";
import { admittedOAuthCredentialForTest } from "@/api/tests/helpers/admitted-oauth-credential";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { serveForTest } from "@/api/tests/helpers/test-server";

const EXPORT_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_USER_ID = "33333333-3333-4333-8333-333333333333";
const ORGANIZATION_ID = brandPersistedOrganizationId(
  "44444444-4444-4444-8444-444444444444",
);
const MEMBER_ID = "55555555-5555-4555-8555-555555555555";
const ARCHIVE = "account export archive";

const oauthCredential = await admittedOAuthCredentialForTest("cli");

const tokenSession = (userId: string, scopes: string[]) =>
  Result.ok({
    userId,
    organizationId: ORGANIZATION_ID,
    memberId: MEMBER_ID,
    scopes,
    credential: oauthCredential,
  });

const causeChain = (error: unknown): unknown[] => {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current instanceof Error && chain.length < 8) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
};

type MembershipFixture = {
  currentId: string | null;
  /** The organization's answer for the token's client; unset, not decided. */
  aiClientStatus?: AiClientAccessStatus;
  /** Every lookup's client, and every recorded AI assistant refusal. */
  lookups?: AiClientLookup[];
  refusals?: OrganizationRefusalAudit[];
};

const OBJECT_KEY = `account-exports/${OWNER_ID}/${EXPORT_ID}/archive.zip`;

type OpenArchive = typeof openS3ObjectStreamIfPresent;

const openArchive: OpenArchive = async () => ({
  body: new Blob([ARCHIVE]).stream(),
  contentLength: ARCHIVE.length,
});

const createDownloadRoute = (
  membership: MembershipFixture,
  openObjectStream: OpenArchive,
) =>
  createDownloadPersonalDataExport({
    authenticateOAuth: async (token) => {
      switch (token) {
        case "consented":
          return tokenSession(OWNER_ID, [ACCOUNT_EXPORT_SCOPES.read]);
        case "unscoped":
          return tokenSession(OWNER_ID, []);
        case "other-user":
          return tokenSession(OTHER_USER_ID, [ACCOUNT_EXPORT_SCOPES.read]);
        case "jwks-unreachable":
          return await authenticateAccountExportRequest(token, {
            verifyToken: async () => {
              throw new TypeError("fetch failed");
            },
          });
        case "bad-signature":
          return await authenticateAccountExportRequest(token, {
            verifyToken: async () => {
              throw new APIError("UNAUTHORIZED");
            },
          });
        default:
          return tokenSession(OWNER_ID, []);
      }
    },
    authenticateBrowserSession: async () => ({
      ok: false,
      answer: status(401, AUTH_REJECTION_BODY[401]),
    }),
    resolveOAuthMembership: async ({ userId, organizationId, aiClient }) => {
      expect(organizationId).toBe(ORGANIZATION_ID);
      membership.lookups?.push(aiClient);
      return membership.currentId === null
        ? null
        : {
            memberId: membership.currentId,
            email: `${userId}@example.test`,
            role: "member",
            billingAccess: false,
            workspace: null,
            emailVerified: true,
            userDeleted: false,
            enrolledFeatureIds: [],
            professionalUse: { status: "required" },
            ssoAccess: { status: "not_evaluated" },
            twoFactorAccess: { status: "not_required" },
            aiClientAccess: {
              status: membership.aiClientStatus ?? "not_evaluated",
            },
          };
    },
    recordAiClientRefusal: async (refusal) => {
      membership.refusals?.push(refusal);
    },
    recordDownload: async ({ id, userId }) => {
      if (id !== EXPORT_ID || userId !== OWNER_ID) {
        return null;
      }
      recordContentDeliveryReceipt();
      return {
        id,
        userId,
        kind: "account",
        organizationId: null,
        auditRowCount: null,
        auditCoveredThrough: null,
        downloadedAt: null,
        status: "ready",
        attemptCount: 1,
        claimToken: null,
        leaseExpiresAt: null,
        objectKey: OBJECT_KEY,
        attemptObjectKeys: [],
        expiresAt: new Date("2030-01-01T00:00:00.000Z"),
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      };
    },
    openObjectStream,
  });

const createRoute = (
  membership: MembershipFixture,
  openObjectStream = openArchive,
) =>
  routes(
    {
      "/:exportId/download": {
        GET: createDownloadRoute(membership, openObjectStream),
      },
    },
    { prefix: "/me/data-exports" },
  );

describe("an archive deleted around its download", () => {
  let store: FakeS3;
  beforeEach(() => {
    store = startFakeS3();
  });
  afterEach(() => {
    store.stop();
  });

  const archive = new Uint8Array(8 * 1024 * 1024).fill(7);

  /** A server whose route reads through the real storage client. */
  const serveArchive = (beforeOpening: () => void) => {
    store.put(envBase.S3_BUCKET, OBJECT_KEY, archive, "application/zip");
    return serveForTest(
      createHttpApp({
        routes: createRoute({ currentId: MEMBER_ID }, async (key, signal) => {
          beforeOpening();
          return await openS3ObjectStreamIfPresent(key, signal);
        }),
        middleware: [errorBoundary],
      }),
    );
  };

  const downloadRequest = () =>
    new Request(`http://localhost/me/data-exports/${EXPORT_ID}/download`, {
      headers: { authorization: "Bearer consented" },
    });

  test("a download begun before the archive is deleted gets all of it", async () => {
    await using server = serveArchive(() => undefined);
    const response = await server.fetch(downloadRequest());

    store.objects.clear();

    expect(response.status).toBe(200);
    expect((await response.bytes()).byteLength).toBe(archive.byteLength);
  });

  test("a download the deletion overtakes is told that the export expired", async () => {
    await using server = serveArchive(() => {
      store.objects.clear();
    });
    const response = await server.fetch(downloadRequest());

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      code: "account_export_download_unavailable",
      message: "Export is unavailable or expired.",
    });
  });
});

describe("account export download route", () => {
  test("admits only a consented OAuth token for the archive owner", async () => {
    await using server = serveForTest(
      createHttpApp({
        routes: createRoute({ currentId: MEMBER_ID }),
        middleware: [errorBoundary],
      }),
    );
    const request = async (token?: string) =>
      await server.fetch(
        new Request(
          `http://localhost/me/data-exports/${EXPORT_ID}/download`,
          token === undefined
            ? undefined
            : { headers: { authorization: `Bearer ${token}` } },
        ),
      );

    const consented = await request("consented");
    expect(consented.status).toBe(200);
    expect(consented.headers.get("content-type")).toBe("application/zip");
    expect(await consented.text()).toBe(ARCHIVE);

    const unscoped = await request("unscoped");
    expect(unscoped.status).toBe(403);

    const badSignature = await request("bad-signature");
    expect(badSignature.status).toBe(403);

    const otherUser = await request("other-user");
    expect(otherUser.status).toBe(404);

    const unauthenticated = await request();
    expect(unauthenticated.status).toBe(401);
  });

  test("refuses an AI assistant the organization does not allow the member to connect", async () => {
    const membership: MembershipFixture = {
      currentId: MEMBER_ID,
      aiClientStatus: AI_CLIENT_ACCESS_STATUS.memberAllowed,
      lookups: [],
      refusals: [],
    };
    await using server = serveForTest(
      createHttpApp({
        routes: createRoute(membership),
        middleware: [errorBoundary],
      }),
    );
    const request = async () =>
      await server.fetch(
        new Request(`http://localhost/me/data-exports/${EXPORT_ID}/download`, {
          headers: { authorization: "Bearer consented" },
        }),
      );
    // Allowed, the assistant downloads the archive.
    expect((await request()).status).toBe(200);

    // Not allowed, it is refused with the next step, and the refusal is
    // recorded for the organization.
    membership.aiClientStatus = AI_CLIENT_ACCESS_STATUS.notAllowed;
    const refused = await request();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual(AI_CLIENT_ACCESS_REJECTION_BODY);
    expect(membership.refusals).toEqual([
      expect.objectContaining({
        organizationId: ORGANIZATION_ID,
        userId: OWNER_ID,
        surface: "route",
        credential: "app_token",
      }),
    ]);
    // Every lookup was made for the token's client, decided by the policy.
    expect(new Set(membership.lookups)).toEqual(new Set(["ai_client"]));
  });

  test.each([null, "replacement-member"])(
    "requires the token's current membership: %s",
    async (currentId) => {
      const membership: { currentId: string | null } = { currentId: MEMBER_ID };
      await using server = serveForTest(
        createHttpApp({
          routes: createRoute(membership),
          middleware: [errorBoundary],
        }),
      );
      const request = async () =>
        await server.fetch(
          new Request(
            `http://localhost/me/data-exports/${EXPORT_ID}/download`,
            { headers: { authorization: "Bearer consented" } },
          ),
        );
      expect((await request()).status).toBe(200);
      membership.currentId = currentId;
      const refused = await request();
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual(AUTH_REJECTION_BODY[403]);
    },
  );

  test("observes unavailable verification keys as a typed server failure", async () => {
    const logged = spyOn(logger, "error").mockImplementation(() => undefined);
    const captured = spyOn(
      captureModule,
      "captureObservedError",
    ).mockImplementation(() => undefined);
    try {
      await using server = serveForTest(
        createHttpApp({
          routes: createRoute({ currentId: MEMBER_ID }),
          middleware: [errorBoundary],
        }),
      );
      const response = await server.fetch(
        new Request(`http://localhost/me/data-exports/${EXPORT_ID}/download`, {
          headers: { authorization: "Bearer jwks-unreachable" },
        }),
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(AUTH_REJECTION_BODY[500]);
      expect(logged).toHaveBeenCalledWith(
        "account_export.download_verification_unavailable",
        expect.objectContaining({
          "error.type": "McpTokenVerificationError",
          "failure.sink": "account_export.download_verification_unavailable",
        }),
      );
      const observed = captured.mock.calls.map(([error]) => error);
      expect(observed).toHaveLength(1);
      expect(observed.at(0)).toBeInstanceOf(McpTokenVerificationError);
    } finally {
      logged.mockRestore();
      captured.mockRestore();
    }
  });

  test("observes a failed membership read as a server failure", async () => {
    const logged = spyOn(logger, "error").mockImplementation(() => undefined);
    const captured = spyOn(
      captureModule,
      "captureObservedError",
    ).mockImplementation(() => undefined);
    const membershipReadFailure = new TypeError("membership read failed");
    let recorded = 0;
    try {
      await using server = serveForTest(
        createHttpApp({
          routes: routes(
            {
              "/:exportId/download": {
                GET: createDownloadPersonalDataExport({
                  authenticateOAuth: async () =>
                    tokenSession(OWNER_ID, [ACCOUNT_EXPORT_SCOPES.read]),
                  resolveOAuthMembership: async () => {
                    throw membershipReadFailure;
                  },
                  recordDownload: async () => {
                    recorded += 1;
                    return null;
                  },
                }),
              },
            },
            { prefix: "/me/data-exports" },
          ),
          middleware: [errorBoundary],
        }),
      );
      const response = await server.fetch(
        new Request(`http://localhost/me/data-exports/${EXPORT_ID}/download`, {
          headers: { authorization: "Bearer consented" },
        }),
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(AUTH_REJECTION_BODY[500]);
      expect(recorded).toBe(0);
      expect(logged).toHaveBeenCalledWith(
        "account_export.download_membership_unavailable",
        expect.objectContaining({
          "failure.sink": "account_export.download_membership_unavailable",
        }),
      );
      const observed = captured.mock.calls.map(([error]) => error);
      expect(observed).toHaveLength(1);
      expect(causeChain(observed.at(0))).toContain(membershipReadFailure);
    } finally {
      logged.mockRestore();
      captured.mockRestore();
    }
  });
});
