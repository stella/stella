import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";
import { systemClock } from "@stll/test-kit";

import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
  sharepointOAuthState,
} from "@/api/db/schema";
import { createMembershipSafeDb } from "@/api/db/scoped";
import { createSharepointOAuthCallback } from "@/api/handlers/sharepoint/oauth-callback";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import {
  grantedCapabilities,
  scopeSet,
} from "@/api/lib/auth/microsoft365/capabilities";
import {
  decryptSharepointSecret,
  encryptSharepointSecret,
} from "@/api/lib/auth/microsoft365/crypto";
import {
  ensureSharepointAccessToken,
  isReconnectRequired,
} from "@/api/lib/auth/microsoft365/graph-token";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import {
  createScopedQuery,
  getTestDb,
  releaseTestDb,
} from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
let scopedQuery: ReturnType<typeof createScopedQuery>;
const noWorkspaces: SafeId<"workspace">[] = [];

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  scopedQuery = createScopedQuery(testDb);
});

afterAll(async () => {
  await testDb
    .delete(sharepointConnections)
    .where(inArray(sharepointConnections.organizationId, [ids.orgA, ids.orgB]));
  await testDb
    .delete(sharepointOAuthState)
    .where(inArray(sharepointOAuthState.organizationId, [ids.orgA, ids.orgB]));
  await releaseTestDb();
});

const safeDbForOwner =
  ({
    organizationId,
    userId,
  }: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
  }): SafeDb =>
  async (run) =>
    Result.ok(
      await scopedQuery(
        noWorkspaces,
        organizationId,
        async (tx) => await run(testTransaction(tx)),
        userId,
      ),
    );

/**
 * The member's request database as a route handler gets it: their own
 * matters are reachable through their membership, so a write to a matter's
 * rows meets the policies it meets in production.
 */
const memberRequestSafeDb = ({
  organizationId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}): SafeDb =>
  asTestRaw<SafeDb>(
    createMembershipSafeDb(testDb, {
      organizationId,
      userId,
      serverValidatedWorkspaceIds: [],
    }),
  );

test("calendar consent stores only the requested grant and consumes its state once", async () => {
  await testDb.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_catalog.set_config('app.microsoft365_capability_policy_org', ${ids.orgA}, true)`,
    );
    await tx
      .update(organizationSettings)
      .set({
        sharepointConnectionEnabled: false,
        microsoft365CalendarReadEnabled: true,
      })
      .where(eq(organizationSettings.organizationId, ids.orgA));
  });
  const state = `calendar-consent-${createSafeId<"sharepointConnection">()}`;
  await testDb.insert(sharepointOAuthState).values({
    state,
    organizationId: ids.orgA,
    userId: ids.userA1,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    requestedScope: "User.Read Calendars.Read",
  });
  let exchanges = 0;
  const callback = createSharepointOAuthCallback({
    deploymentEnabled: () => true,
    getSharepointOAuthConfig: () =>
      Result.ok({
        clientId: "client",
        clientSecret: "secret",
        tenantId: "tenant",
      }),
    exchangeAuthorizationCode: async ({ scope }) => {
      exchanges += 1;
      expect(scopeSet(scope ?? null)).toEqual(["calendars.read", "user.read"]);
      return Result.ok({
        access_token: "calendar-access",
        refresh_token: "calendar-refresh",
        scope: "User.Read Calendars.Read Files.Read.All",
        expires_in: 3600,
      });
    },
    fetchAccountLabel: async () => Result.ok(null),
  });
  const audit: unknown[] = [];
  const requestContext = (stateToken = state) =>
    asTestRaw<Parameters<typeof callback.handler>[0]>({
      route: "/v1/sharepoint/oauth/callback" satisfies ApiRoutePath,
      query: { code: "consent-code", state: stateToken },
      request: new Request(
        "https://api.example.test/v1/sharepoint/oauth/callback",
      ),
      safeDb: safeDbForOwner({ organizationId: ids.orgA, userId: ids.userA1 }),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      memberRole: sessionMemberRole("owner"),
      recordAuditEvent: async (_tx: unknown, event: unknown) => {
        audit.push(event);
      },
    });
  const first = await callback.handler(requestContext());
  if (!(first instanceof Response)) {
    panic("Expected OAuth callback redirect");
  }
  expect(
    new URL(first.headers.get("Location") ?? "").searchParams.get("status"),
  ).toBe("connected");
  const connection = await testDb.query.sharepointConnections.findFirst({
    where: {
      organizationId: { eq: ids.orgA },
      userId: { eq: ids.userA1 },
    },
  });
  if (!connection) {
    panic("Expected stored delegated connection");
  }
  expect(scopeSet(connection.scope)).toEqual(["calendars.read", "user.read"]);
  expect(grantedCapabilities(connection.scope)).toEqual(["calendar.read"]);
  expect(
    String(
      (
        await decryptSharepointSecret({
          purpose: "sharepoint_access_token",
          ciphertext: connection.accessTokenEncrypted,
          iv: connection.accessTokenIv,
          organizationId: ids.orgA,
          userId: ids.userA1,
        })
      ).unwrap(),
    ),
  ).toBe("calendar-access");
  expect(audit).toMatchObject([
    {
      metadata: {
        operation: "sharepoint_oauth_connect",
        grantedScopes: ["calendars.read", "user.read"],
        grantedCapabilities: ["calendar.read"],
      },
    },
  ]);
  expect(
    await testDb
      .select({ state: sharepointOAuthState.state })
      .from(sharepointOAuthState)
      .where(eq(sharepointOAuthState.state, state)),
  ).toEqual([]);

  const replay = await callback.handler(requestContext());
  if (!(replay instanceof Response)) {
    panic("Expected OAuth replay redirect");
  }
  expect(
    new URL(replay.headers.get("Location") ?? "").searchParams.get("reason"),
  ).toBe("expired-state");
  expect(exchanges).toBe(1);

  const rejectedState = `missing-calendar-grant-${createSafeId<"sharepointConnection">()}`;
  await testDb.insert(sharepointOAuthState).values({
    state: rejectedState,
    organizationId: ids.orgA,
    userId: ids.userA1,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    requestedScope: "User.Read Calendars.Read",
  });
  const missingGrant = createSharepointOAuthCallback({
    deploymentEnabled: () => true,
    getSharepointOAuthConfig: () =>
      Result.ok({
        clientId: "client",
        clientSecret: "secret",
        tenantId: "tenant",
      }),
    exchangeAuthorizationCode: async () =>
      Result.ok({
        access_token: "ungranted-access",
        scope: "User.Read",
        expires_in: 3600,
      }),
    fetchAccountLabel: async () => Result.ok(null),
  });
  const rejected = await missingGrant.handler(requestContext(rejectedState));
  if (!(rejected instanceof Response)) {
    panic("Expected missing-grant callback redirect");
  }
  expect(
    new URL(rejected.headers.get("Location") ?? "").searchParams.get("reason"),
  ).toBe("capability-not-granted");
  const retained = await testDb.query.sharepointConnections.findFirst({
    where: { organizationId: { eq: ids.orgA }, userId: { eq: ids.userA1 } },
  });
  expect(retained?.scope).toBe(connection.scope);
  expect(retained?.accessTokenEncrypted).toEqual(
    connection.accessTokenEncrypted,
  );
});

test("a legacy pending file consent cannot become a calendar grant", async () => {
  await testDb
    .update(organizationSettings)
    .set({
      sharepointConnectionEnabled: true,
      microsoft365CalendarReadEnabled: true,
    })
    .where(eq(organizationSettings.organizationId, ids.orgB));
  const state = `legacy-file-consent-${createSafeId<"sharepointConnection">()}`;
  await testDb.insert(sharepointOAuthState).values({
    state,
    organizationId: ids.orgB,
    userId: ids.userA1,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    requestedScope: null,
  });
  const callback = createSharepointOAuthCallback({
    deploymentEnabled: () => true,
    getSharepointOAuthConfig: () =>
      Result.ok({
        clientId: "client",
        clientSecret: "secret",
        tenantId: "tenant",
      }),
    exchangeAuthorizationCode: async ({ scope }) => {
      expect(scopeSet(scope ?? null)).not.toContain("calendars.read");
      expect(scopeSet(scope ?? null)).toContain("files.read.all");
      return Result.ok({
        access_token: "legacy-file-access",
        scope: "User.Read Files.Read.All Sites.Read.All Calendars.Read",
        expires_in: 3600,
      });
    },
    fetchAccountLabel: async () => Result.ok(null),
  });
  const response = await callback.handler(
    asTestRaw<Parameters<typeof callback.handler>[0]>({
      route: "/v1/sharepoint/oauth/callback" satisfies ApiRoutePath,
      query: { code: "legacy-code", state },
      request: new Request(
        "https://api.example.test/v1/sharepoint/oauth/callback",
      ),
      safeDb: safeDbForOwner({ organizationId: ids.orgB, userId: ids.userA1 }),
      session: { activeOrganizationId: ids.orgB },
      user: { id: ids.userA1 },
      memberRole: sessionMemberRole("owner"),
      recordAuditEvent: async () => {},
    }),
  );
  if (!(response instanceof Response)) {
    panic("Expected legacy consent redirect");
  }
  expect(
    new URL(response.headers.get("Location") ?? "").searchParams.get("status"),
  ).toBe("connected");
  const stored = await testDb.query.sharepointConnections.findFirst({
    where: {
      organizationId: { eq: ids.orgB },
      userId: { eq: ids.userA1 },
    },
  });
  expect(grantedCapabilities(stored?.scope ?? null)).toEqual(["files.read"]);
});

const expiredCalendarConnection = async ({
  organizationId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) => {
  await testDb
    .update(organizationSettings)
    .set({ microsoft365CalendarReadEnabled: true })
    .where(eq(organizationSettings.organizationId, organizationId));
  const access = await encryptSharepointSecret({
    organizationId,
    userId,
    purpose: "sharepoint_access_token",
    secret: "expired-access",
  });
  const refresh = await encryptSharepointSecret({
    organizationId,
    userId,
    purpose: "sharepoint_refresh_token",
    secret: "refresh-token",
  });
  const id = createSafeId<"sharepointConnection">();
  await testDb.insert(sharepointConnections).values({
    id,
    organizationId,
    userId,
    accessTokenEncrypted: access.ciphertext,
    accessTokenIv: access.iv,
    refreshTokenEncrypted: refresh.ciphertext,
    refreshTokenIv: refresh.iv,
    status: "connected",
    scope: "Calendars.Read",
    expiresAt: new Date(0),
  });
  const row = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: id } },
  });
  return row ?? panic("Expected expired connection fixture");
};

/** A synced link of matter A1 checked for `syncUserId`, after `checkFailures`
 *  checks in a row that could not read it. */
const seedBackedOffLink = async ({
  syncUserId,
  checkFailures,
  nextCheckAt,
}: {
  syncUserId: SafeId<"user">;
  checkFailures: number;
  nextCheckAt: Date;
}): Promise<SafeId<"sharepointFileLink">> => {
  const entityId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Lease agreement.docx",
    createdBy: ids.userA1,
  });
  const linkId = createSafeId<"sharepointFileLink">();
  await testDb.insert(sharepointFileLinks).values({
    id: linkId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId,
    driveId: "drive-reconnect",
    itemId: `item-${linkId}`,
    webUrl: "https://contoso.sharepoint.com/lease.docx",
    remoteEtag: '"{ETAG},1"',
    remoteCtag: '"c:{ETAG},1"',
    remoteContentHash: "a".repeat(64),
    createdBy: ids.userA1,
    mode: SHAREPOINT_FILE_LINK_MODE.synced,
    syncUserId,
    nextCheckAt,
    checkFailures,
  });
  return linkId;
};

const readSchedule = async (linkId: SafeId<"sharepointFileLink">) =>
  (
    await testDb
      .select({
        checkFailures: sharepointFileLinks.checkFailures,
        nextCheckAt: sharepointFileLinks.nextCheckAt,
      })
      .from(sharepointFileLinks)
      .where(eq(sharepointFileLinks.id, linkId))
  ).at(0) ?? panic(`Link ${linkId} is missing`);

test("fresh consent restores a reconnect-required connection", async () => {
  await testDb
    .delete(sharepointConnections)
    .where(
      and(
        eq(sharepointConnections.organizationId, ids.orgA),
        eq(sharepointConnections.userId, ids.userA1),
      ),
    );
  const previous = await expiredCalendarConnection({
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  await testDb
    .update(sharepointConnections)
    .set({ status: "reconnect_required" })
    .where(eq(sharepointConnections.id, previous.id));
  // A calendar grant cannot read files, so it leaves the member's
  // backed-off link checks where they are.
  const backedOffUntil = new Date(systemClock.now() + 60 * 60_000);
  const backedOff = await seedBackedOffLink({
    syncUserId: ids.userA1,
    checkFailures: 4,
    nextCheckAt: backedOffUntil,
  });
  const state = `restore-calendar-consent-${createSafeId<"sharepointConnection">()}`;
  await testDb.insert(sharepointOAuthState).values({
    state,
    organizationId: ids.orgA,
    userId: ids.userA1,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    requestedScope: "User.Read Calendars.Read",
  });
  const callback = createSharepointOAuthCallback({
    deploymentEnabled: () => true,
    getSharepointOAuthConfig: () =>
      Result.ok({
        clientId: "client",
        clientSecret: "secret",
        tenantId: "tenant",
      }),
    exchangeAuthorizationCode: async () =>
      Result.ok({
        access_token: "restored-calendar-access",
        scope: "User.Read Calendars.Read",
        expires_in: 3600,
      }),
    fetchAccountLabel: async () => Result.ok(null),
  });
  const response = await callback.handler(
    asTestRaw<Parameters<typeof callback.handler>[0]>({
      route: "/v1/sharepoint/oauth/callback" satisfies ApiRoutePath,
      query: { code: "restore-code", state },
      request: new Request(
        "https://api.example.test/v1/sharepoint/oauth/callback",
      ),
      safeDb: memberRequestSafeDb({
        organizationId: ids.orgA,
        userId: ids.userA1,
      }),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      memberRole: sessionMemberRole("owner"),
      recordAuditEvent: async () => {},
    }),
  );
  if (!(response instanceof Response)) {
    panic("Expected reconnect callback redirect");
  }
  expect(
    new URL(response.headers.get("Location") ?? "").searchParams.get("status"),
  ).toBe("connected");
  const stored = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: previous.id } },
  });
  expect(stored?.status).toBe("connected");
  expect(grantedCapabilities(stored?.scope ?? null)).toEqual(["calendar.read"]);
  expect(stored?.accessTokenEncrypted).not.toEqual(
    previous.accessTokenEncrypted,
  );
  expect(await readSchedule(backedOff)).toEqual({
    checkFailures: 4,
    nextCheckAt: backedOffUntil,
  });
});

test("a file grant given again resumes the member's backed-off link checks", async () => {
  await testDb
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: true })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await testDb
    .update(sharepointConnections)
    .set({ status: "reconnect_required" })
    .where(
      and(
        eq(sharepointConnections.organizationId, ids.orgA),
        eq(sharepointConnections.userId, ids.userA1),
      ),
    );
  // Checks that found the grant refused backed the member's link off; a
  // colleague's backed-off link is not theirs to resume.
  const backedOffUntil = new Date(systemClock.now() + 60 * 60_000);
  const backedOff = await seedBackedOffLink({
    syncUserId: ids.userA1,
    checkFailures: 4,
    nextCheckAt: backedOffUntil,
  });
  const colleagues = await seedBackedOffLink({
    syncUserId: ids.userA2,
    checkFailures: 4,
    nextCheckAt: backedOffUntil,
  });
  const state = `restore-file-consent-${createSafeId<"sharepointConnection">()}`;
  await testDb.insert(sharepointOAuthState).values({
    state,
    organizationId: ids.orgA,
    userId: ids.userA1,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    requestedScope: "User.Read Files.Read.All Sites.Read.All",
  });
  const callback = createSharepointOAuthCallback({
    deploymentEnabled: () => true,
    getSharepointOAuthConfig: () =>
      Result.ok({
        clientId: "client",
        clientSecret: "secret",
        tenantId: "tenant",
      }),
    exchangeAuthorizationCode: async () =>
      Result.ok({
        access_token: "restored-file-access",
        refresh_token: "restored-file-refresh",
        scope: "User.Read Files.Read.All Sites.Read.All",
        expires_in: 3600,
      }),
    fetchAccountLabel: async () => Result.ok(null),
  });
  const response = await callback.handler(
    asTestRaw<Parameters<typeof callback.handler>[0]>({
      route: "/v1/sharepoint/oauth/callback" satisfies ApiRoutePath,
      query: { code: "restore-file-code", state },
      request: new Request(
        "https://api.example.test/v1/sharepoint/oauth/callback",
      ),
      safeDb: memberRequestSafeDb({
        organizationId: ids.orgA,
        userId: ids.userA1,
      }),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      memberRole: sessionMemberRole("owner"),
      recordAuditEvent: async () => {},
    }),
  );
  if (!(response instanceof Response)) {
    panic("Expected reconnect callback redirect");
  }
  expect(
    new URL(response.headers.get("Location") ?? "").searchParams.get("status"),
  ).toBe("connected");
  // The member's link is due at once, its backoff cut to the one miss that
  // still says the file is unread.
  const resumed = await readSchedule(backedOff);
  expect(resumed.checkFailures).toBe(1);
  expect(resumed.nextCheckAt?.getTime()).toBeLessThanOrEqual(systemClock.now());
  expect(await readSchedule(colleagues)).toEqual({
    checkFailures: 4,
    nextCheckAt: backedOffUntil,
  });
});

test("a committed newer consent without the capability refuses an unexpired calendar token snapshot", async () => {
  await testDb
    .delete(sharepointConnections)
    .where(
      and(
        eq(sharepointConnections.organizationId, ids.orgA),
        eq(sharepointConnections.userId, ids.userA1),
      ),
    );
  const seeded = await expiredCalendarConnection({
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  await testDb
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: true })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await testDb
    .update(sharepointConnections)
    .set({ expiresAt: new Date(systemClock.now() + 3_600_000) })
    .where(eq(sharepointConnections.id, seeded.id));
  const snapshot = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: seeded.id } },
  });
  if (!snapshot) {
    panic("Expected unexpired connection snapshot");
  }
  const state = `file-only-consent-${createSafeId<"sharepointConnection">()}`;
  await testDb.insert(sharepointOAuthState).values({
    state,
    organizationId: ids.orgA,
    userId: ids.userA1,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    requestedScope: "User.Read Files.Read.All Sites.Read.All",
  });
  const callback = createSharepointOAuthCallback({
    deploymentEnabled: () => true,
    getSharepointOAuthConfig: () =>
      Result.ok({
        clientId: "client",
        clientSecret: "secret",
        tenantId: "tenant",
      }),
    exchangeAuthorizationCode: async () =>
      Result.ok({
        access_token: "newer-file-only-access",
        scope: "User.Read Files.Read.All Sites.Read.All",
        expires_in: 3600,
      }),
    fetchAccountLabel: async () => Result.ok(null),
  });
  const response = await callback.handler(
    asTestRaw<Parameters<typeof callback.handler>[0]>({
      route: "/v1/sharepoint/oauth/callback" satisfies ApiRoutePath,
      query: { code: "file-only-code", state },
      request: new Request(
        "https://api.example.test/v1/sharepoint/oauth/callback",
      ),
      safeDb: safeDbForOwner({ organizationId: ids.orgA, userId: ids.userA1 }),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      memberRole: sessionMemberRole("owner"),
      recordAuditEvent: async () => {},
    }),
  );
  if (!(response instanceof Response)) {
    panic("Expected newer consent redirect");
  }
  expect(
    new URL(response.headers.get("Location") ?? "").searchParams.get("status"),
  ).toBe("connected");
  const newer = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: snapshot.id } },
  });
  if (!newer) {
    panic("Expected newer file-only consent");
  }
  expect(grantedCapabilities(newer.scope)).toEqual(["files.read"]);
  expect(newer.accessTokenEncrypted).not.toEqual(snapshot.accessTokenEncrypted);

  const result = await ensureSharepointAccessToken({
    connection: { ...snapshot, userId: ids.userA1 },
    safeDb: safeDbForOwner({ organizationId: ids.orgA, userId: ids.userA1 }),
    capability: "calendar.read",
    permit: grantThirdPartyOutboundPermit(),
    recordAuditEvent: async () => {},
  });
  expect(Result.isError(result)).toBe(true);
  if (Result.isError(result)) {
    expect(result.error).toMatchObject({
      status: 403,
      message: "Microsoft capability missing",
    });
  }
  const retained = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: snapshot.id } },
  });
  expect(retained?.scope).toBe(newer.scope);
  expect(retained?.accessTokenEncrypted).toEqual(newer.accessTokenEncrypted);
});

test("a delayed refresh cannot replace newer consent or its ciphertext, and returns the newer token", async () => {
  const connection = await expiredCalendarConnection({
    organizationId: ids.orgB,
    userId: ids.userB1,
  });
  const newerScope = "Calendars.Read Files.Read.All Sites.Read.All";
  const newer = await encryptSharepointSecret({
    organizationId: ids.orgB,
    userId: ids.userB1,
    purpose: "sharepoint_access_token",
    secret: "newer-consent-access",
  });
  const newerCiphertext = newer.ciphertext;
  let refreshes = 0;
  const result = await ensureSharepointAccessToken(
    {
      connection: { ...connection, userId: ids.userB1 },
      safeDb: safeDbForOwner({ organizationId: ids.orgB, userId: ids.userB1 }),
      capability: "calendar.read",
      permit: grantThirdPartyOutboundPermit(),
      recordAuditEvent: async () => {},
    },
    {
      getSharepointOAuthConfig: () =>
        Result.ok({
          clientId: "client",
          clientSecret: "secret",
          tenantId: "tenant",
        }),
      refreshAccessToken: async ({ scope }) => {
        refreshes += 1;
        expect(scopeSet(scope)).toContain("calendars.read");
        await testDb
          .update(sharepointConnections)
          .set({
            accessTokenEncrypted: newerCiphertext,
            accessTokenIv: newer.iv,
            scope: newerScope,
            expiresAt: new Date(systemClock.now() + 3_600_000),
          })
          .where(eq(sharepointConnections.id, connection.id));
        return Result.ok({
          access_token: "stale-refreshed-access",
          scope: "Calendars.Read",
          expires_in: 3600,
        });
      },
    },
  );
  expect(Result.isOk(result) ? String(result.value) : result).toBe(
    "newer-consent-access",
  );
  expect(refreshes).toBe(1);
  const stored = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: connection.id } },
  });
  expect(stored?.scope).toBe(newerScope);
  expect(stored?.accessTokenEncrypted).toEqual(newerCiphertext);

  // A failed stale refresh must not mark that newer consent as disconnected.
  const failed = await ensureSharepointAccessToken(
    {
      connection: { ...connection, userId: ids.userB1 },
      safeDb: safeDbForOwner({ organizationId: ids.orgB, userId: ids.userB1 }),
      capability: "calendar.read",
      permit: grantThirdPartyOutboundPermit(),
      recordAuditEvent: async () => {},
    },
    {
      getSharepointOAuthConfig: () =>
        Result.ok({
          clientId: "client",
          clientSecret: "secret",
          tenantId: "tenant",
        }),
      refreshAccessToken: async () =>
        Result.err(
          new HandlerError({
            status: 502,
            code: "internal_error",
            message: "Provider unavailable",
          }),
        ),
    },
  );
  expect(Result.isError(failed)).toBe(true);
  const retained = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: connection.id } },
  });
  expect(retained?.status).toBe("connected");
  expect(retained?.scope).toBe(newerScope);
  expect(retained?.accessTokenEncrypted).toEqual(newerCiphertext);
});

test("calendar policy revoked during refresh refuses the returned token", async () => {
  const connection = await expiredCalendarConnection({
    organizationId: ids.orgA,
    userId: ids.userA2,
  });
  const audit: unknown[] = [];
  const result = await ensureSharepointAccessToken(
    {
      connection: { ...connection, userId: ids.userA2 },
      safeDb: safeDbForOwner({ organizationId: ids.orgA, userId: ids.userA2 }),
      capability: "calendar.read",
      permit: grantThirdPartyOutboundPermit(),
      recordAuditEvent: async (_tx, event) => {
        audit.push(event);
      },
    },
    {
      getSharepointOAuthConfig: () =>
        Result.ok({
          clientId: "client",
          clientSecret: "secret",
          tenantId: "tenant",
        }),
      refreshAccessToken: async () => {
        await testDb
          .update(organizationSettings)
          .set({ microsoft365CalendarReadEnabled: false })
          .where(eq(organizationSettings.organizationId, ids.orgA));
        return Result.ok({
          access_token: "refreshed-after-revocation",
          scope: "Calendars.Read",
          expires_in: 3600,
        });
      },
    },
  );
  expect(Result.isError(result)).toBe(true);
  const stored = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: connection.id } },
  });
  expect(grantedCapabilities(stored?.scope ?? null)).toEqual([]);
  expect(audit).toMatchObject([
    {
      metadata: {
        operation: "sharepoint_refresh_scope_change",
        oldScopes: ["calendars.read"],
        newScopes: [],
        grantedCapabilities: [],
      },
    },
  ]);
});

test("successful refresh retains the original refresh secret and rejects extra provider grants", async () => {
  const connection = await expiredCalendarConnection({
    organizationId: ids.orgA,
    userId: ids.userAdmin,
  });
  const result = await ensureSharepointAccessToken(
    {
      connection: { ...connection, userId: ids.userAdmin },
      safeDb: safeDbForOwner({
        organizationId: ids.orgA,
        userId: ids.userAdmin,
      }),
      capability: "calendar.read",
      permit: grantThirdPartyOutboundPermit(),
      recordAuditEvent: async () => {},
    },
    {
      getSharepointOAuthConfig: () =>
        Result.ok({
          clientId: "client",
          clientSecret: "secret",
          tenantId: "tenant",
        }),
      refreshAccessToken: async ({ scope }) => {
        expect(scopeSet(scope)).not.toContain("files.read.all");
        return Result.ok({
          access_token: "fresh-calendar-access",
          scope: "User.Read Calendars.Read Files.Read.All",
          expires_in: 3600,
        });
      },
    },
  );
  expect(Result.isOk(result)).toBe(true);
  if (Result.isError(result)) {
    panic("Expected usable refreshed token");
  }
  expect(String(result.value)).toBe("fresh-calendar-access");
  const stored = await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: connection.id } },
  });
  if (!stored) {
    panic("Expected refreshed connection");
  }
  expect(grantedCapabilities(stored.scope)).toEqual(["calendar.read"]);
  expect(scopeSet(stored.scope)).not.toContain("files.read.all");
  expect(stored.refreshTokenEncrypted).toEqual(
    connection.refreshTokenEncrypted,
  );
  expect(stored.refreshTokenIv).toEqual(connection.refreshTokenIv);
  expect(
    String(
      (
        await decryptSharepointSecret({
          purpose: "sharepoint_access_token",
          ciphertext: stored.accessTokenEncrypted,
          iv: stored.accessTokenIv,
          organizationId: ids.orgA,
          userId: ids.userAdmin,
        })
      ).unwrap(),
    ),
  ).toBe("fresh-calendar-access");
});

test.each([
  {
    error: new HandlerError({
      status: 502,
      code: "internal_error",
      message: "Microsoft token endpoint returned HTTP 503",
    }),
    status: "connected",
  },
  {
    error: new HandlerError({
      status: 409,
      code: SHAREPOINT_REFUSAL_CODE.reconnectRequired,
      message: "Microsoft refused the stored grant",
    }),
    status: "reconnect_required",
  },
] as const)(
  "a refresh that fails with $error.status leaves the connection $status",
  async ({ error, status }) => {
    await testDb
      .delete(sharepointConnections)
      .where(
        and(
          eq(sharepointConnections.organizationId, ids.orgA),
          eq(sharepointConnections.userId, ids.userA1),
        ),
      );
    const connection = await expiredCalendarConnection({
      organizationId: ids.orgA,
      userId: ids.userA1,
    });
    const refreshed = await ensureSharepointAccessToken(
      {
        connection: { ...connection, userId: ids.userA1 },
        safeDb: safeDbForOwner({
          organizationId: ids.orgA,
          userId: ids.userA1,
        }),
        capability: "calendar.read",
        permit: grantThirdPartyOutboundPermit(),
        recordAuditEvent: async () => {},
      },
      {
        getSharepointOAuthConfig: () =>
          Result.ok({
            clientId: "client",
            clientSecret: "secret",
            tenantId: "tenant",
          }),
        refreshAccessToken: async () => Result.err(error),
      },
    );
    expect(Result.isError(refreshed)).toBe(true);
    const stored = await testDb.query.sharepointConnections.findFirst({
      where: { id: { eq: connection.id } },
    });
    expect(stored?.status).toBe(status);
  },
);

const oauthConfig = () =>
  Result.ok({ clientId: "client", clientSecret: "secret", tenantId: "tenant" });

/** An expired calendar grant of `userId` in organization B, alone. */
const soleExpiredConnection = async (userId: SafeId<"user">) => {
  await testDb
    .delete(sharepointConnections)
    .where(
      and(
        eq(sharepointConnections.organizationId, ids.orgB),
        eq(sharepointConnections.userId, userId),
      ),
    );
  await testDb
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: true })
    .where(eq(organizationSettings.organizationId, ids.orgB));
  return await expiredCalendarConnection({
    organizationId: ids.orgB,
    userId,
  });
};

/** What a concurrent refresh or reconnect commits: a new, unexpired token. */
const storeNewerGrant = async ({
  connection,
  secret,
  scope = "Calendars.Read",
}: {
  connection: Awaited<ReturnType<typeof soleExpiredConnection>>;
  secret: string;
  scope?: string;
}) => {
  const access = await encryptSharepointSecret({
    organizationId: connection.organizationId,
    userId: ids.userB1,
    purpose: "sharepoint_access_token",
    secret,
  });
  await testDb
    .update(sharepointConnections)
    .set({
      accessTokenEncrypted: access.ciphertext,
      accessTokenIv: access.iv,
      scope,
      expiresAt: new Date(systemClock.now() + 3_600_000),
    })
    .where(eq(sharepointConnections.id, connection.id));
};

const acquireAs = async (
  connection: Awaited<ReturnType<typeof soleExpiredConnection>>,
  refreshAccessToken: NonNullable<
    Parameters<typeof ensureSharepointAccessToken>[1]
  >["refreshAccessToken"],
) =>
  await ensureSharepointAccessToken(
    {
      connection: { ...connection, userId: ids.userB1 },
      safeDb: safeDbForOwner({ organizationId: ids.orgB, userId: ids.userB1 }),
      capability: "calendar.read",
      permit: grantThirdPartyOutboundPermit(),
      recordAuditEvent: async () => {},
    },
    { getSharepointOAuthConfig: oauthConfig, refreshAccessToken },
  );

/** The token a request got, or the refusal's message, for one comparison. */
const tokenOrRefusal = (
  result: Awaited<ReturnType<typeof ensureSharepointAccessToken>>,
) => (Result.isOk(result) ? String(result.value) : result.error.message);

const storedConnection = async (id: SafeId<"sharepointConnection">) =>
  await testDb.query.sharepointConnections.findFirst({
    where: { id: { eq: id } },
  });

test.each([
  { loser: 0, order: "the first to ask Microsoft stores last" },
  { loser: 1, order: "the second to ask Microsoft stores last" },
] as const)(
  "two simultaneous renewals both return the winning grant when $order",
  async ({ loser }) => {
    const connection = await soleExpiredConnection(ids.userB1);
    const winner = loser === 0 ? 1 : 0;
    // Each request's call to Microsoft is held until the test answers it.
    const answers = [Promise.withResolvers(), Promise.withResolvers()] as const;
    const asked = [Promise.withResolvers(), Promise.withResolvers()] as const;
    const calls = [0, 0];
    const request = async (index: 0 | 1) =>
      await acquireAs(connection, async () => {
        calls[index] = (calls[index] ?? 0) + 1;
        asked[index].resolve(undefined);
        await answers[index].promise;
        return Result.ok({
          access_token: `renewed-by-${index}`,
          refresh_token: `refresh-from-${index}`,
          scope: "Calendars.Read",
          expires_in: 3600,
        });
      });
    const requests = [request(0), request(1)] as const;
    await Promise.all(asked.map(async ({ promise }) => await promise));

    answers[winner].resolve(undefined);
    const won = await requests[winner];
    answers[loser].resolve(undefined);
    const lost = await requests[loser];

    expect(tokenOrRefusal(won)).toBe(`renewed-by-${winner}`);
    expect(tokenOrRefusal(lost)).toBe(`renewed-by-${winner}`);
    expect(calls).toEqual([1, 1]);
    const stored =
      (await storedConnection(connection.id)) ?? panic("Row is gone");
    expect(stored.status).toBe("connected");
    expect(
      String(
        (
          await decryptSharepointSecret({
            purpose: "sharepoint_access_token",
            ciphertext: stored.accessTokenEncrypted,
            iv: stored.accessTokenIv,
            organizationId: ids.orgB,
            userId: ids.userB1,
          })
        ).unwrap(),
      ),
    ).toBe(`renewed-by-${winner}`);
  },
);

test("a renewal Microsoft refuses because a simultaneous one used the grant returns the stored winner", async () => {
  const connection = await soleExpiredConnection(ids.userB1);
  const result = await acquireAs(connection, async () => {
    await storeNewerGrant({ connection, secret: "renewed-by-winner" });
    return Result.err(
      new HandlerError({
        status: 409,
        code: SHAREPOINT_REFUSAL_CODE.reconnectRequired,
        message: "Microsoft refused the stored grant",
      }),
    );
  });
  expect(tokenOrRefusal(result)).toBe("renewed-by-winner");
  expect((await storedConnection(connection.id))?.status).toBe("connected");
});

test("an unexpired token replaced after the caller read it yields the replacement", async () => {
  const connection = await soleExpiredConnection(ids.userB1);
  await storeNewerGrant({ connection, secret: "first-unexpired" });
  const snapshot =
    (await storedConnection(connection.id)) ?? panic("Row is gone");
  await storeNewerGrant({ connection, secret: "replacement-unexpired" });
  let refreshes = 0;
  const result = await acquireAs(snapshot, async () => {
    refreshes += 1;
    return panic("An unexpired grant needs no renewal");
  });
  expect(tokenOrRefusal(result)).toBe("replacement-unexpired");
  expect(refreshes).toBe(0);
});

test.each([
  {
    change: "revoked",
    apply: async (id: SafeId<"sharepointConnection">) => {
      await testDb
        .update(sharepointConnections)
        .set({ status: "reconnect_required" })
        .where(eq(sharepointConnections.id, id));
    },
    refusal: { status: 409, code: SHAREPOINT_REFUSAL_CODE.reconnectRequired },
  },
  {
    change: "removed",
    apply: async (id: SafeId<"sharepointConnection">) => {
      await testDb
        .delete(sharepointConnections)
        .where(eq(sharepointConnections.id, id));
    },
    refusal: { status: 409, code: SHAREPOINT_REFUSAL_CODE.reconnectRequired },
  },
  {
    change: "turned off by policy",
    apply: async () => {
      await testDb
        .update(organizationSettings)
        .set({ microsoft365CalendarReadEnabled: false })
        .where(eq(organizationSettings.organizationId, ids.orgB));
    },
    refusal: { status: 403, message: "Microsoft capability is not enabled" },
  },
  {
    change: "no longer granted",
    apply: async (id: SafeId<"sharepointConnection">) => {
      await testDb
        .update(sharepointConnections)
        .set({ scope: "User.Read Files.Read.All Sites.Read.All" })
        .where(eq(sharepointConnections.id, id));
    },
    refusal: { status: 403, message: "Microsoft capability missing" },
  },
] as const)(
  "a renewal that loses to a grant then $change is refused",
  async ({ apply, refusal }) => {
    const connection = await soleExpiredConnection(ids.userB1);
    const result = await acquireAs(connection, async () => {
      await storeNewerGrant({ connection, secret: "renewed-by-winner" });
      await apply(connection.id);
      return Result.ok({
        access_token: "renewed-by-loser",
        scope: "Calendars.Read",
        expires_in: 3600,
      });
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject(refusal);
      expect(isReconnectRequired(result.error)).toBe(refusal.status === 409);
    }
  },
);

test("a request whose grant keeps changing asks Microsoft at most twice and is told to try again", async () => {
  const connection = await soleExpiredConnection(ids.userB1);
  let refreshes = 0;
  const result = await acquireAs(connection, async () => {
    refreshes += 1;
    // Each renewal loses to another that stored an already expired grant.
    await storeNewerGrant({ connection, secret: `churn-${refreshes}` });
    await testDb
      .update(sharepointConnections)
      .set({ expiresAt: new Date(0) })
      .where(eq(sharepointConnections.id, connection.id));
    return Result.ok({
      access_token: "never-stored",
      scope: "Calendars.Read",
      expires_in: 3600,
    });
  });
  expect(refreshes).toBe(2);
  expect(Result.isError(result) && result.error).toMatchObject({
    status: 409,
    code: "conflict",
    retryable: true,
  });
  // The connection works on the next try, so no caller may ask to reconnect.
  expect(Result.isError(result) && isReconnectRequired(result.error)).toBe(
    false,
  );
  expect((await storedConnection(connection.id))?.status).toBe("connected");
});
