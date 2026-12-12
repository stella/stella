import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { systemAuditRuns, usagePolicies } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  reconcileUsagePolicySeeds,
  usagePolicySeedsConfigured,
} from "@/api/lib/scheduler/tasks/usage-policy-seed-reconcile";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const FREE = {
  key: "reconcile-free",
  displayName: "Free",
  kind: "free",
  serviceActionsPerPeriod: 7,
  monthlyUsageUnits: 0,
  priceAmountCents: 0,
  priceCurrency: "EUR",
  billingInterval: "month",
  maxMembers: 1,
  storageBytesPerAssignment: 1024,
  visibility: "public",
};
const PLAN = {
  key: "reconcile-plan",
  displayName: "Plan",
  monthlyUsageUnits: 0,
  hostedPolicyRef: "fixture-plan",
  visibility: "public",
};

test("only a deployment that lists seeds runs the reconcile", () => {
  expect(usagePolicySeedsConfigured("[]")).toBe(false);
  expect(usagePolicySeedsConfigured(" [ ] ")).toBe(false);
  expect(usagePolicySeedsConfigured(JSON.stringify([PLAN]))).toBe(true);
  // A broken value still runs, so every run fails loudly instead of skipping.
  expect(usagePolicySeedsConfigured("")).toBe(true);
  expect(usagePolicySeedsConfigured("{")).toBe(true);
  expect(usagePolicySeedsConfigured("{}")).toBe(true);
});

describe.skipIf(!runPostgres)("usage policy seed reconcile (postgres)", () => {
  test("a database without the seeds converges, and a converged run writes nothing", async () => {
    if (!databaseUrl) {
      panic("DATABASE_URL required");
    }
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      // Session-local tables shadow the migrated schema without touching other fixtures.
      await db.execute(
        sql`CREATE TEMP TABLE usage_policies (LIKE public.usage_policies INCLUDING ALL)`,
      );
      await db.execute(
        sql`CREATE TEMP TABLE system_audit_runs (LIKE public.system_audit_runs INCLUDING ALL)`,
      );
      const input = JSON.stringify([FREE, PLAN]);
      const auditRows = async () =>
        await db
          .select({ counts: systemAuditRuns.counts })
          .from(systemAuditRuns)
          .where(eq(systemAuditRuns.actor, "system:usage-policy-seeds"));

      // A restored database: no policies at all, so the free floor is missing.
      const restored = await reconcileUsagePolicySeeds({
        db,
        input,
        freeTier: "on",
        runId: createSafeId<"schedulerJobRun">(),
      });
      expect(restored.isOk()).toBe(true);
      const free = await db
        .select({
          serviceActionsPerPeriod: usagePolicies.serviceActionsPerPeriod,
        })
        .from(usagePolicies)
        .where(
          and(eq(usagePolicies.kind, "free"), eq(usagePolicies.active, true)),
        );
      expect(free).toEqual([{ serviceActionsPerPeriod: 7 }]);
      expect(await auditRows()).toEqual([
        { counts: { inserted: 2, updated: 0, hidden: 0, deactivated: 0 } },
      ]);

      // Converged: the next run changes no row and records no audit run.
      const converged = await reconcileUsagePolicySeeds({
        db,
        input,
        freeTier: "on",
        runId: createSafeId<"schedulerJobRun">(),
      });
      expect(converged.isOk()).toBe(true);
      expect(await auditRows()).toHaveLength(1);
      expect(
        await db
          .select({ key: usagePolicies.policyKey })
          .from(usagePolicies)
          .orderBy(usagePolicies.policyKey),
      ).toEqual([{ key: "reconcile-free" }, { key: "reconcile-plan" }]);
    });
  });

  test("a free seed on a deployment without the free tier fails the run and writes nothing", async () => {
    if (!databaseUrl) {
      panic("DATABASE_URL required");
    }
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      await db.execute(
        sql`CREATE TEMP TABLE usage_policies (LIKE public.usage_policies INCLUDING ALL)`,
      );
      const refused = await reconcileUsagePolicySeeds({
        db,
        input: JSON.stringify([FREE]),
        freeTier: "off",
        runId: createSafeId<"schedulerJobRun">(),
      });
      expect(refused.isErr() && refused.error.message).toBe(
        "Usage policy seeds are misconfigured",
      );
      expect(refused.isErr() && refused.error.cause.message).toBe(
        "A free policy requires FEATURE_FREE_TIER",
      );
      expect(await db.select().from(usagePolicies)).toEqual([]);
    });
  });
});
