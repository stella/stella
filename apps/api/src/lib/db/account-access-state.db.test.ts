import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { session } from "@/api/db/auth-schema";
import { accountAuditLogs } from "@/api/db/schema";
import { resolveMemberAuthorization } from "@/api/lib/auth";
import { createDatabaseSessionLifetimeStore } from "@/api/lib/auth/session-lifetime-store";
import { readLiveSseSessions } from "@/api/lib/auth/sse-session-liveness";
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
