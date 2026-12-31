import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  organizationSettings,
  sharepointConnections,
  sharepointOAuthState,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSharepointOAuthCallback } from "@/api/handlers/sharepoint/oauth-callback";
import {
  AUDIT_ACTION,
  type AuditRecorder,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// What a failure is logged and reported as belongs to the shared helper; its
// tests are in mcp-connectors/oauth-callback.test.ts.

const MINUTE_MS = 60_000;

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  await setFileAccess(true);
});

afterAll(async () => {
  await releaseTestDb();
});

const setFileAccess = async (enabled: boolean) => {
  await database
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: enabled })
    .where(eq(organizationSettings.organizationId, ids.orgA));
};

/** A sign-in member A1 started in firm A, unless it says otherwise. */
const startedSignIn = async ({
  ageMs = 0,
  organizationId = ids.orgA,
  userId = ids.userA1,
}: {
  ageMs?: number;
  organizationId?: SafeId<"organization">;
  userId?: SafeId<"user">;
} = {}) => {
  const state = `state-${Bun.randomUUIDv7()}`;
  await database.insert(sharepointOAuthState).values({
    state,
    organizationId,
    userId,
    codeVerifier: "verifier",
    redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    requestedScope: "User.Read Files.Read.All Sites.Read.All",
    createdAt: dbClock.fromNow(-ageMs),
  });
  return state;
};

type ComeBackOptions = {
  audit?: AuditRecorder;
  safeDb?: SafeDb;
  /** What happens while Microsoft is asked for the tokens. */
  meanwhile?: () => Promise<void>;
};

/** Member A1 comes back to firm A from the sign-in. */
const comeBack = async (
  state: string,
  { audit, safeDb, meanwhile }: ComeBackOptions = {},
) => {
  let exchanges = 0;
  const callback = createSharepointOAuthCallback({
    deploymentEnabled: () => true,
    getSharepointOAuthConfig: () =>
      Result.ok({
        clientId: "client",
        clientSecret: "secret",
        tenantId: "tenant",
      }),
    exchangeAuthorizationCode: async () => {
      exchanges += 1;
      await meanwhile?.();
      return Result.ok({
        access_token: "access",
        refresh_token: "refresh",
        scope: "User.Read Files.Read.All Sites.Read.All",
        expires_in: 3600,
      });
    },
    fetchAccountLabel: async () => Result.ok("a1@example.test"),
  });
  const actor = { organizationId: ids.orgA, userId: ids.userA1 };
  const answer: unknown = await callback.handler(
    createTestHandlerContext<Parameters<typeof callback.handler>[0]>({
      audit:
        audit ??
        createAuditRecorder({
          ...actor,
          workspaceId: null,
          request: new Request("https://api.example.test/v1/sharepoint"),
          server: null,
        }),
      query: { code: "code", state },
      safeDb:
        safeDb ??
        asTestRaw<SafeDb>(createSafeDb(database, [], ids.orgA, ids.userA1)),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );
  if (!(answer instanceof Response)) {
    panic("The person is always sent back to the app");
  }
  const { searchParams } = new URL(answer.headers.get("Location") ?? "");
  return {
    http: answer.status,
    status: searchParams.get("status"),
    reason: searchParams.get("reason"),
    exchanges,
  };
};

const turnedBack = (reason: string, exchanges: number) => ({
  http: 302,
  status: "error",
  reason,
  exchanges,
});

const CONNECTED = {
  http: 302,
  status: "connected",
  reason: null,
  exchanges: 1,
};

const isPending = async (state: string) =>
  (await database.$count(
    sharepointOAuthState,
    eq(sharepointOAuthState.state, state),
  )) === 1;

const connections = async () =>
  await database
    .select({
      userId: sharepointConnections.userId,
      accountLabel: sharepointConnections.accountLabel,
    })
    .from(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ids.orgA));

const recordedUpdates = async () =>
  await database.$count(
    auditLogs,
    and(
      eq(auditLogs.organizationId, ids.orgA),
      eq(auditLogs.action, AUDIT_ACTION.UPDATE),
    ),
  );

test("a sign-in connects only the person and organization that started it", async () => {
  const colleagues = await startedSignIn({ userId: ids.userA2 });
  const elsewhere = await startedSignIn({ organizationId: ids.orgB });
  for (const state of [colleagues, elsewhere]) {
    expect(await comeBack(state)).toEqual(turnedBack("expired-state", 0));
    expect(await isPending(state)).toBe(true);
  }
  expect(await connections()).toEqual([]);

  expect(await comeBack(await startedSignIn())).toEqual(CONNECTED);
  expect(await connections()).toEqual([
    { userId: ids.userA1, accountLabel: "a1@example.test" },
  ]);
  expect(await recordedUpdates()).toBe(1);
});

test("a sign-in is good for ten minutes", async () => {
  expect(
    await comeBack(await startedSignIn({ ageMs: 11 * MINUTE_MS })),
  ).toEqual(turnedBack("expired-state", 0));
  expect(await connections()).toEqual([]);

  expect(await comeBack(await startedSignIn({ ageMs: 9 * MINUTE_MS }))).toEqual(
    CONNECTED,
  );
});

test("a sign-in used up while Microsoft is asked does not connect again", async () => {
  const state = await startedSignIn();

  expect(
    await comeBack(state, {
      meanwhile: async () => {
        await database
          .delete(sharepointOAuthState)
          .where(eq(sharepointOAuthState.state, state));
      },
    }),
  ).toEqual(turnedBack("expired-state", 1));
  expect(await connections()).toEqual([]);
  expect(await recordedUpdates()).toBe(0);
});

test("file access switched off while Microsoft is asked keeps the person unconnected", async () => {
  expect(
    await comeBack(await startedSignIn(), {
      meanwhile: async () => await setFileAccess(false),
    }),
  ).toEqual(turnedBack("not-enabled", 1));
  expect(await connections()).toEqual([]);
  expect(await recordedUpdates()).toBe(0);
});

test("a connection that cannot be recorded is not kept, and the attempt stays", async () => {
  const state = await startedSignIn();

  expect(
    await comeBack(state, {
      audit: async () =>
        await Promise.reject(new DatabaseError({ message: "not recorded" })),
    }),
  ).toEqual(turnedBack("unexpected", 1));
  expect(await connections()).toEqual([]);
  expect(await isPending(state)).toBe(true);
});

test("a failed read of the sign-in is reported, and the person is sent back", async () => {
  const analytics = installRecordingAnalytics();
  try {
    expect(
      await comeBack(await startedSignIn(), {
        safeDb: async () =>
          Result.err(new DatabaseError({ message: "db down" })),
      }),
    ).toEqual(turnedBack("unexpected", 0));
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        "error.class": "DatabaseError",
        operation: "sharepoint_oauth_callback",
      },
    ]);
  } finally {
    analytics.restore();
  }
});
