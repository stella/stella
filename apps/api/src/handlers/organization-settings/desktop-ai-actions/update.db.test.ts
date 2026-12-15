import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import "@/api/tests/setup-env";

import { DESKTOP_AI_ACTION_POLICIES } from "@stll/api-contract/desktop-ai-actions";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, organizationSettings } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import updateDesktopAIActionPolicy from "@/api/handlers/organization-settings/desktop-ai-actions/update";
import readOrganizationSettings from "@/api/handlers/organization-settings/get";
import { readDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import {
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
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

const safeDbFor = (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
): SafeDb =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], organizationId, userId));

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
}, 60_000);

afterAll(releaseTestDb);

const save = async (policy: string) => {
  const body = v.parse(updateDesktopAIActionPolicy.config.body, { policy });
  return await updateDesktopAIActionPolicy.handler(
    createTestHandlerContext<
      Parameters<typeof updateDesktopAIActionPolicy.handler>[0]
    >({
      audit: createBackgroundAuditRecorder({
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: null,
        execution: {
          performer: { type: "user", id: ids.userA1 },
          trigger: { type: "system", source: "desktop_ai_actions_test" },
        },
      }),
      scopedDb: NO_DB,
      safeDb: safeDbFor(ids.orgA, ids.userA1),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      body,
    }),
  );
};

const readGeneralSettings = async () =>
  await readOrganizationSettings.handler(
    createTestHandlerContext<
      Parameters<typeof readOrganizationSettings.handler>[0]
    >({
      audit: NO_AUDIT,
      scopedDb: NO_DB,
      safeDb: safeDbFor(ids.orgA, ids.userA1),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );

const policyAudits = async () =>
  (
    await testDb
      .select({ changes: auditLogs.changes })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, ids.orgA),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS),
        ),
      )
  ).filter(
    ({ changes }) =>
      typeof changes === "object" &&
      changes !== null &&
      "desktopAIActions" in changes,
  );

const readPolicy = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) =>
  (
    await readDesktopAIActionPolicy(
      safeDbFor(organizationId, userId),
      organizationId,
    )
  ).unwrap();

describe("where the organization's AI actions run", () => {
  test("only an administrator may set it, and only to preferred or off", () => {
    for (const role of ["owner", "admin"] as const) {
      expect(
        hasMemberPermission(
          sessionMemberRole(role),
          updateDesktopAIActionPolicy.config.permissions,
        ),
      ).toBe(true);
    }
    for (const role of ["member", "intern", "external"] as const) {
      expect(
        hasMemberPermission(
          sessionMemberRole(role),
          updateDesktopAIActionPolicy.config.permissions,
        ),
      ).toBe(false);
    }
    for (const policy of DESKTOP_AI_ACTION_POLICIES) {
      expect(v.is(updateDesktopAIActionPolicy.config.body, { policy })).toBe(
        true,
      );
    }
    for (const policy of ["allowed", "on", "", null]) {
      expect(v.is(updateDesktopAIActionPolicy.config.body, { policy })).toBe(
        false,
      );
    }
  });

  test("prefers members' computers until an administrator turns it off, audited with the value replaced", async () => {
    await testDb
      .delete(organizationSettings)
      .where(eq(organizationSettings.organizationId, ids.orgA));
    expect(await readPolicy(ids.orgA, ids.userA1)).toBe("preferred");
    expect(await readGeneralSettings()).toMatchObject({
      desktopAIActions: "preferred",
    });

    expect(await save("off")).toEqual({ policy: "off" });
    expect(await readPolicy(ids.orgA, ids.userA1)).toBe("off");
    expect(await readGeneralSettings()).toMatchObject({
      desktopAIActions: "off",
    });
    expect(await policyAudits()).toEqual([
      { changes: { desktopAIActions: { old: "preferred", new: "off" } } },
    ]);

    // The other organization keeps its own policy.
    expect(await readPolicy(ids.orgB, ids.userB1)).toBe("preferred");

    // Saving the policy already in force changes and audits nothing.
    expect(await save("off")).toEqual({ policy: "off" });
    expect(await policyAudits()).toHaveLength(1);

    expect(await save("preferred")).toEqual({ policy: "preferred" });
    expect((await policyAudits()).at(-1)).toEqual({
      changes: { desktopAIActions: { old: "off", new: "preferred" } },
    });
  });

  test("the database refuses a policy outside the two", async () => {
    const refused = await Promise.allSettled([
      testDb
        .update(organizationSettings)
        .set({ desktopAIActions: asTestRaw<"off">("allowed") })
        .where(eq(organizationSettings.organizationId, ids.orgA)),
    ]).then(([settlement]) =>
      settlement.status === "fulfilled" ? "stored" : "refused",
    );
    expect(refused).toBe("refused");
  });
});
