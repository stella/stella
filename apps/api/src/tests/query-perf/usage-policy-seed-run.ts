import { like, sql } from "drizzle-orm";

import { usagePolicies } from "@/api/db/schema";
import { escapeLike } from "@/api/lib/escape-like";
import { createReconcileUsagePolicySeedsTask } from "@/api/lib/scheduler/tasks/usage-policy-seed-reconcile";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

/** Every policy key this fixture writes starts with it. */
const FIXTURE_KEY_PREFIX = "measure-";

/**
 * A deployment's configured catalog: the free floor plus four plans, one of
 * them new to the table, so the run inserts, updates and hides.
 */
const SEEDS = JSON.stringify([
  {
    key: "measure-free",
    displayName: "Free",
    kind: "free",
    serviceActionsPerPeriod: 7,
    monthlyUsageUnits: 0,
    priceAmountCents: 0,
    priceCurrency: "EUR",
    billingInterval: "month",
    maxMembers: 1,
    storageBytesPerAssignment: 4096,
    visibility: "public",
    sortOrder: 0,
  },
  ...Array.from({ length: 4 }, (_, index) => ({
    key: `measure-plan-${String(index)}`,
    displayName: `Plan ${String(index)}`,
    monthlyUsageUnits: 0,
    hostedPolicyRef: `fixture-plan-${String(index)}`,
    priceAmountCents: 111 * (index + 1),
    priceCurrency: "EUR",
    billingInterval: "month",
    serviceActionsPerPeriod: 9,
    storageBytesPerAssignment: 8192,
    visibility: "public",
    sortOrder: index + 1,
  })),
]);

/** Plans the table already holds: three of the four seeded plans, outdated. */
const seedExistingPlans = async (
  db: ReturnType<GatedTestClientScope["openClient"]>["db"],
) => {
  await db.insert(usagePolicies).values(
    Array.from({ length: 3 }, (_, index) => ({
      policyKey: `measure-plan-${String(index)}`,
      displayName: `Old plan ${String(index)}`,
      monthlyUsageUnits: 0,
      visibility: "public" as const,
      sortOrder: index + 1,
    })),
  );
  // A public plan the configuration no longer lists: the run hides it.
  await db.insert(usagePolicies).values({
    policyKey: "measure-retired",
    displayName: "Retired",
    monthlyUsageUnits: 0,
    visibility: "public",
  });
};

/**
 * One reconcile of the fixed catalog beside `history` hidden policies an
 * earlier configuration left behind, at two history sizes. Hidden rows are
 * the part of the table that grows: the catalog itself is bounded.
 */
export const measureUsagePolicySeedHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  const now = new Date("2026-12-10T06:00:00Z");
  // Only this fixture's rows: the profile database is shared, and other rows
  // there may be referenced by entitlements.
  const removeFixtureRows = async () =>
    await db
      .delete(usagePolicies)
      .where(
        like(usagePolicies.policyKey, `${escapeLike(FIXTURE_KEY_PREFIX)}%`),
      );
  const measurements = [];
  for (const history of [50, 100]) {
    // db-await-in-loop: each history size reseeds its own fixture rows before its measured run.
    await removeFixtureRows();
    // db-await-in-loop: the hidden history exists before the fixed catalog rows.
    // Through the table definition: policy ids are minted by the application.
    await db.insert(usagePolicies).values(
      Array.from({ length: history }, (_, index) => ({
        policyKey: `measure-history-${String(index)}`,
        displayName: `History ${String(index)}`,
        monthlyUsageUnits: 0,
        visibility: "hidden" as const,
      })),
    );
    // db-await-in-loop: the same outdated catalog is present at both history sizes.
    await seedExistingPlans(db);
    // db-await-in-loop: current statistics before the task is captured and replayed.
    await db.execute(sql`ANALYZE usage_policies`);
    // db-await-in-loop: one measured run per independently seeded history size.
    const run = await measureScheduledTaskReplay({
      openClient,
      database: db,
      label: "usage policy seed reconcile",
      // The registered task, with this fixture's configuration in place of
      // the deployment's.
      task: createReconcileUsagePolicySeedsTask(() => ({
        input: SEEDS,
        freeTier: "on",
      })),
      now,
    });
    measurements.push({ history, ...run });
  }
  await removeFixtureRows();
  return measurements;
};
