import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import "@/api/tests/setup-env";

import type { LocalRunNetworkPolicy } from "@stll/api-contract/local-run-network";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, organizationSettings } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import readOrganizationSettings from "@/api/handlers/organization-settings/get";
import updateLocalRunNetworkPolicy from "@/api/handlers/organization-settings/local-runs/network/update";
import {
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { readLocalRunNetworkPolicy } from "@/api/lib/chat/local-run-network-policy";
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

const save = async (policy: unknown) => {
  const body = v.parse(updateLocalRunNetworkPolicy.config.body, { policy });
  return await updateLocalRunNetworkPolicy.handler(
    createTestHandlerContext<
      Parameters<typeof updateLocalRunNetworkPolicy.handler>[0]
    >({
      audit: createBackgroundAuditRecorder({
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: null,
        execution: {
          performer: { type: "user", id: ids.userA1 },
          trigger: { type: "system", source: "local_run_network_test" },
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

const readPolicy = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) =>
  (
    await readLocalRunNetworkPolicy(
      safeDbFor(organizationId, userId),
      organizationId,
    )
  ).unwrap();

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

const networkAudits = async () =>
  (
    await testDb
      .select({ changes: auditLogs.changes })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, ids.orgA),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS),
          sql`${auditLogs.changes} ? 'localRunNetworkMode'`,
        ),
      )
  ).map(({ changes }) => changes);

describe("the organization's network policy for local runs", () => {
  test("only an administrator may set it, and only to a mode with well-formed hosts", () => {
    for (const role of ["owner", "admin"] as const) {
      expect(
        hasMemberPermission(
          sessionMemberRole(role),
          updateLocalRunNetworkPolicy.config.permissions,
        ),
      ).toBe(true);
    }
    for (const role of ["member", "intern", "external"] as const) {
      expect(
        hasMemberPermission(
          sessionMemberRole(role),
          updateLocalRunNetworkPolicy.config.permissions,
        ),
      ).toBe(false);
    }
    const accepts = (policy: unknown) =>
      v.is(updateLocalRunNetworkPolicy.config.body, { policy });
    expect(accepts({ mode: "open" })).toBe(true);
    expect(accepts({ mode: "closed" })).toBe(true);
    expect(
      accepts({
        mode: "allowlist",
        domains: ["registry.npmjs.org", "*.example.com"],
      }),
    ).toBe(true);
    for (const refused of [
      { mode: "allowlist", domains: [] },
      { mode: "allowlist" },
      { mode: "closed", domains: ["example.com"] },
      { mode: "allowlist", domains: ["registry.npmjs.org:443"] },
      { mode: "allowlist", domains: ["https://example.com"] },
      { mode: "allowlist", domains: ["Example.com"] },
      { mode: "allowlist", domains: ["10.0.0.1"] },
      { mode: "allowlist", domains: ["*"] },
      { mode: "allowlist", domains: ["localhost"] },
      { mode: "allowlist", domains: ["example.com", "example.com"] },
      { mode: "ask" },
    ]) {
      expect(accepts(refused)).toBe(false);
    }
  });

  test("is open until an administrator limits it; each change is read back, applies to this organization only and is audited", async () => {
    await testDb
      .delete(organizationSettings)
      .where(eq(organizationSettings.organizationId, ids.orgA));
    expect(await readPolicy(ids.orgA, ids.userA1)).toEqual({ mode: "open" });
    expect(await readGeneralSettings()).toMatchObject({
      localRunNetwork: { mode: "open" },
    });

    const allowlist = {
      mode: "allowlist" as const,
      domains: ["registry.npmjs.org", "*.example.com"],
    } satisfies LocalRunNetworkPolicy;
    expect(await save(allowlist)).toEqual({ policy: allowlist });
    expect(await readPolicy(ids.orgA, ids.userA1)).toEqual(allowlist);
    expect(await readGeneralSettings()).toMatchObject({
      localRunNetwork: allowlist,
    });
    expect(await readPolicy(ids.orgB, ids.userB1)).toEqual({ mode: "open" });
    expect(await networkAudits()).toEqual([
      {
        localRunNetworkMode: { old: "open", new: "allowlist" },
        localRunNetworkDomains: { old: [], new: allowlist.domains },
      },
    ]);

    // Saving the policy already in force changes and audits nothing.
    expect(await save(allowlist)).toEqual({ policy: allowlist });
    expect(await networkAudits()).toHaveLength(1);

    expect(await save({ mode: "closed" })).toEqual({
      policy: { mode: "closed" },
    });
    expect(await readPolicy(ids.orgA, ids.userA1)).toEqual({ mode: "closed" });
    expect((await networkAudits()).at(-1)).toEqual({
      localRunNetworkMode: { old: "allowlist", new: "closed" },
      localRunNetworkDomains: { old: allowlist.domains, new: [] },
    });
  });

  test("the database keeps hosts with an allowlist or an ask network and only with them", async () => {
    const attempt = async (mode: string, domains: readonly string[]) =>
      await Promise.allSettled([
        testDb
          .update(organizationSettings)
          .set({
            localRunNetworkMode: asTestRaw<"open">(mode),
            localRunNetworkDomains: [...domains],
          })
          .where(eq(organizationSettings.organizationId, ids.orgA)),
      ]).then(([settlement]) =>
        settlement.status === "fulfilled" ? "stored" : "refused",
      );
    expect(await attempt("prompt", [])).toBe("refused");
    expect(await attempt("allowlist", [])).toBe("refused");
    expect(await attempt("closed", ["example.com"])).toBe("refused");
    expect(await attempt("open", ["example.com"])).toBe("refused");
    expect(await attempt("allowlist", ["example.com"])).toBe("stored");
    // An ask network may list no host: each one is asked for.
    expect(await attempt("ask", [])).toBe("stored");
    expect(await attempt("ask", ["example.com"])).toBe("stored");
  });
});
