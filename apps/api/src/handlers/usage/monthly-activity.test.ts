import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, usageEvents } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { getOrganizationActivity, getOwnActivity } from "./monthly-activity";

const ids = createTestIds();
let db: TestDatabase;
const query = { month: "2026-03" };
const session = { activeOrganizationId: ids.orgA };
const user = { id: ids.userA1 };
const memberRole = sessionMemberRole("member");
type Context = Parameters<typeof getOwnActivity.handler>[0];

// timeout: the embedded PostgreSQL schema and RLS fixtures took 33 seconds to initialize.
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

test("only a calendar month can be selected", () => {
  for (const route of [getOwnActivity, getOrganizationActivity]) {
    expect(v.safeParse(route.config.query, query).success).toBe(true);
    for (const invalid of [
      { month: "0000-01" },
      { month: "2026-13" },
      { ...query, protectIndividuals: false },
      { ...query, userId: ids.userA2 },
      { ...query, workspaceId: ids.wsA1 },
    ]) {
      expect(v.safeParse(route.config.query, invalid).success).toBe(false);
    }
  }
});

test("a member cannot read the organization report", async () => {
  const context = createTestHandlerContext<Context>({
    session,
    user,
    memberRole,
    query,
    safeDb: NO_DB,
    scopedDb: NO_DB,
    audit: NO_AUDIT,
  });
  expect(await getOrganizationActivity.handler(context)).toMatchObject({
    code: 403,
  });
});

test("a personal read includes only the viewer's visible activity and leaves an audit event", async () => {
  const periodStart = new Date("2026-03-01T00:00:00Z");
  const event = {
    organizationId: ids.orgA,
    userId: user.id,
    workspaceId: ids.wsA1,
    actionType: "chat",
    modelRole: "chat",
    serviceTier: "standard",
    createdAt: periodStart,
    periodStart,
    periodEnd: new Date("2026-04-01T00:00:00Z"),
    unitsConsumed: 1,
  } as const;
  await db
    .insert(usageEvents)
    .values([
      event,
      { ...event, workspaceId: null },
      { ...event, userId: ids.userA2 },
      { ...event, workspaceId: ids.wsA2 },
      { ...event, organizationId: ids.orgB, workspaceId: ids.wsB1 },
    ]);
  const context = createTestHandlerContext<Context>({
    session,
    user,
    memberRole,
    query,
    getActiveWorkspaceIds: async () => [ids.wsA1],
    safeDb: asTestRaw<SafeDb>(createSafeDb(db, [ids.wsA1], ids.orgA, user.id)),
    scopedDb: NO_DB,
    audit: createAuditRecorder({
      userId: user.id,
      organizationId: ids.orgA,
      workspaceId: null,
      request: new Request("https://example.test/usage/activity/self"),
      server: null,
    }),
  });
  expect(await getOwnActivity.handler(context)).toEqual({
    type: "activity",
    models: { type: "before_recording" },
    scope: "visible_matters",
    audience: "self",
    protectIndividuals: false,
    uses: 1,
    purposes: [{ purpose: "chat", uses: 1 }],
  });
  expect(
    await getOwnActivity.handler({
      ...context,
      query: { ...query, summary: "true" },
    }),
  ).toEqual({ type: "summary", uses: 1 });
  const audit = await db
    .select({
      actor: auditLogs.userId,
      organization: auditLogs.organizationId,
      action: auditLogs.action,
    })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, user.id));
  expect(audit).toEqual([
    { actor: user.id, organization: ids.orgA, action: "access" },
    { actor: user.id, organization: ids.orgA, action: "access" },
  ]);
});
