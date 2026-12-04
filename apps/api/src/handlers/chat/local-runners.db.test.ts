import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import "@/api/tests/setup-env";

import type { DesktopAIActionPolicy } from "@stll/api-contract/desktop-ai-actions";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { featureEnrolments } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createLocalRunnersEndpoint } from "@/api/handlers/chat/local-runners";
import { updateDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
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
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

const safeDb = (): SafeDb =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userA1));

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  // Beta features are decided only for a member with a verified address.
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
  await testDb
    .insert(featureEnrolments)
    .values({
      organizationId: ids.orgA,
      userId: ids.userA1,
      featureId: DESKTOP_RUNNER_FEATURE_ID,
    })
    .onConflictDoNothing();
}, 60_000);

afterAll(releaseTestDb);

const setDesktopAIActions = async (policy: DesktopAIActionPolicy) =>
  (
    await safeDb()(
      async (tx) =>
        await updateDesktopAIActionPolicy(tx, {
          organizationId: ids.orgA,
          policy,
          recordAuditEvent: auditRecorderDouble(),
        }),
    )
  ).unwrap();

/** What the composer is told, with the member's computers read from nowhere. */
const readiness = async () => {
  const endpoint = createLocalRunnersEndpoint({
    control: () => ({
      readMemberRunners: async () => await Promise.resolve(Result.ok([])),
    }),
  });
  return await endpoint.handler(
    createTestHandlerContext<Parameters<typeof endpoint.handler>[0]>({
      audit: NO_AUDIT,
      scopedDb: NO_DB,
      safeDb: safeDb(),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );
};

describe("what the composer offers for runs on the member's computer", () => {
  test("an organization that keeps AI off members' computers shows the computer as turned off, read with the AI action owner's reader", async () => {
    await setDesktopAIActions("preferred");
    expect(await readiness()).toMatchObject({ status: "enabled", runners: [] });
    await setDesktopAIActions("off");
    expect(await readiness()).toEqual({
      status: "organization_off",
      maxApprovals: expect.any(String),
    });
    await setDesktopAIActions("preferred");
    expect(await readiness()).toMatchObject({ status: "enabled" });
  });
});
