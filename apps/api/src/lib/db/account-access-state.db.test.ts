import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import { session, user } from "@/api/db/auth-schema";
import { accountAuditLogs } from "@/api/db/schema";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { resolveMemberAuthorization } from "@/api/lib/auth";
import { createDatabaseSessionLifetimeStore } from "@/api/lib/auth/session-lifetime-store";
import { readLiveSseSessions } from "@/api/lib/auth/sse-session-liveness";
import { readAccessReview } from "@/api/lib/db/account-access-review";
import {
  changeAccountAccess,
  readAccountAccess,
} from "@/api/lib/db/account-row";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { CREDENTIAL_AUTHENTICATION } from "@/api/tests/helpers/member-authorization";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

// timeout: the shared PGlite schema is initialized on first use
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(releaseRlsFixture);

test("account access follows the current pause across member reads and deferred work", async () => {
  const { testDb, ids } = fixture;
  const userId = ids.userA1;
  const organizationId = ids.orgA;
  const workspaceId = ids.wsA1;
  const caseId = Bun.randomUUIDv7();
  const pause = async () =>
    await testDb.transaction(
      async (tx) =>
        await changeAccountAccess(testTransaction(tx), {
          action: "pause",
          userId,
          caseId,
        }),
    );
  const resume = async (pauseId: string) =>
    await testDb.transaction(
      async (tx) =>
        await changeAccountAccess(testTransaction(tx), {
          action: "resume",
          userId,
          caseId,
          pauseId,
        }),
    );
  const sessionId = mintAuthProviderIdValue();
  const token = mintAuthProviderIdValue();
  const store = createDatabaseSessionLifetimeStore(testDb, {
    expiresIn: 60,
    updateAge: 30,
  });
  const now = new Date("2026-12-20T10:00:00Z");
  await testDb.insert(session).values({
    id: sessionId,
    userId,
    token,
    lastSeenAt: now,
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
  });
  const check = async (expected: "active" | "paused") => {
    const active = expected === "active";
    for (const matter of [undefined, workspaceId]) {
      const current = await resolveMemberAuthorization(
        {
          organizationId,
          userId,
          workspaceId: matter,
          authentication: CREDENTIAL_AUTHENTICATION,
        },
        testDb,
      );
      expect(current !== null).toBe(active);
    }
    const held = await testDb.transaction(
      async (tx) =>
        await holdMemberAccessOnTx(testTransaction(tx), {
          organizationId,
          userId,
          workspaceIds: [workspaceId],
        }),
    );
    expect(held.type).toBe(active ? "held" : "not-member");
    const observed = await store.observe({ token, presentedToken: token, now });
    expect(observed?.id).toBe(active ? sessionId : undefined);
    const audience = await readLiveSseSessions(
      testDb,
      [{ sessionId, userId }],
      now,
    );
    expect(audience.has(sessionId)).toBe(active);
    expect(
      await resolveMemberAuthorization(
        {
          organizationId,
          userId: ids.userAdmin,
          authentication: CREDENTIAL_AUTHENTICATION,
        },
        testDb,
      ),
    ).not.toBeNull();
  };
  await check("active");
  const first = await pause();
  if (first.status !== "paused") {
    expect.unreachable("Expected an account pause");
  }
  expect(await pause()).toEqual({
    status: "already-paused",
    pauseId: first.pauseId,
  });
  await check("paused");
  expect((await resume(first.pauseId)).status).toBe("resumed");
  await check("active");
  const second = await pause();
  if (second.status !== "paused") {
    expect.unreachable("Expected another account pause");
  }
  expect((await resume(first.pauseId)).status).toBe("stale");
  expect(await readAccountAccess(testDb, userId)).toEqual({
    pauseId: second.pauseId,
  });
  await check("paused");
  expect((await resume(second.pauseId)).status).toBe("resumed");
  const events = await testDb
    .select({
      type: accountAuditLogs.eventType,
      resourceId: accountAuditLogs.resourceId,
    })
    .from(accountAuditLogs)
    .where(eq(accountAuditLogs.userId, userId))
    .orderBy(accountAuditLogs.id);
  expect(events).toEqual(
    [first, second].flatMap(({ pauseId }) => [
      {
        type: "account.access.paused",
        resourceId: [pauseId, caseId].join(":"),
      },
      {
        type: "account.access.resumed",
        resourceId: [pauseId, caseId].join(":"),
      },
    ]),
  );
});

test("operator history samples only earlier entries for the observed membership", async () => {
  const { testDb, ids } = fixture;
  const userId = ids.userA1;
  const organizationId = ids.orgA;
  const review = {
    userId,
    organizationId,
    observedAt: Date.UTC(2099, 0, 1),
    priorTo: new Date("2098-12-31T23:55:00Z"),
  };
  for (const [org, actor, workspaceId] of [
    [ids.orgA, userId, ids.wsA1],
    [ids.orgB, userId, ids.wsB1],
    [ids.orgA, ids.userAdmin, ids.wsA1],
  ] as const) {
    const record = createAuditRecorder({
      organizationId: org,
      userId: actor,
      workspaceId,
      request: new Request("https://example.test/"),
      server: null,
    });
    await fixture.scopedQuery(
      [workspaceId],
      org,
      async (tx) => {
        await record(
          tx,
          Array.from({ length: actor === ids.userAdmin ? 11 : 1 }, () => ({
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: workspaceId,
          })),
        );
      },
      actor,
    );
  }
  expect(
    await readAccessReview(testDb, { ...review, priorTo: new Date(0) }),
  ).toMatchObject({ priorEntriesSampled: 0 });
  const [account] = await testDb
    .select({ createdAt: user.createdAt })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!account) {
    expect.unreachable("Missing fixture account");
  }
  const day = 24 * 60 * 60_000;
  for (const [age, tier] of [
    [-1, "standard"],
    [0, "probation"],
    [day - 1, "probation"],
    [day, "standard"],
  ] as const) {
    const observedAt = account.createdAt.getTime() + age;
    expect(
      await readAccessReview(testDb, {
        ...review,
        observedAt,
        priorTo: new Date(observedAt - 300_000),
      }),
    ).toMatchObject({ reviewTier: tier });
  }
  const hourAfterCreation = account.createdAt.getTime() + 3_600_000;
  const recent = {
    ...review,
    observedAt: hourAfterCreation,
    priorTo: new Date(hourAfterCreation - 300_000),
  };
  expect(await readAccessReview(testDb, recent)).toMatchObject({
    reviewTier: "probation",
    priorUserEntriesInSample: 1,
  });
  expect(
    await readAccessReview(testDb, { ...recent, userId: ids.userAdmin }),
  ).toMatchObject({ reviewTier: "standard", historyTruncated: true });
  const result = await readAccessReview(testDb, review);
  expect(result).toMatchObject({
    status: "active",
    userId,
    organizationId,
    priorEntriesSampled: 1,
    priorUserEntriesInSample: 1,
    historyTruncated: false,
  });
  const addHistory = createAuditRecorder({
    organizationId,
    userId,
    workspaceId: ids.wsA1,
    request: new Request("https://example.test/"),
    server: null,
  });
  for (const [entries, reviewTier] of [
    [2, "probation"],
    [3, "standard"],
  ] as const) {
    await fixture.scopedQuery(
      [ids.wsA1],
      organizationId,
      async (tx) => {
        await addHistory(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
          resourceId: ids.wsA1,
        });
      },
      userId,
    );
    expect(await readAccessReview(testDb, recent)).toMatchObject({
      reviewTier,
      priorUserEntriesInSample: entries,
    });
  }
  expect(result).not.toHaveProperty("resourceId");
  expect(
    await readAccessReview(testDb, { ...review, userId: ids.userAdmin }),
  ).toMatchObject({
    priorEntriesSampled: 10,
    priorUserEntriesInSample: 10,
    historyTruncated: true,
    reviewTier: "standard",
  });
  expect(
    await readAccessReview(testDb, { ...review, userId: ids.userB1 }),
  ).toEqual({ status: "missing" });
});
