import { panic, Result } from "better-result";

import { env } from "@/api/env";
import type { SafeId } from "@/api/lib/branded-types";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import {
  SchedulerItemsFailed,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import {
  type FreeTierSeeding,
  parseSeeds,
  seedPolicies,
  type SeedPoliciesOptions,
  type SeedRowResult,
  USAGE_POLICY_SEED_MODES,
} from "@/api/lib/usage/policy-seeds";

export const RECONCILE_USAGE_POLICY_SEEDS_TASK =
  "usage.reconcilePolicySeeds" as const;

/**
 * Whether the deployment configures usage policy seeds at all. Without them
 * the job stays off: an empty reconcile would retire an active free policy
 * that an operator manages by hand. A value that is not a JSON array still
 * enables the job, so a broken configuration fails every run instead of
 * being skipped in silence.
 */
export const usagePolicySeedsConfigured = (input: string): boolean => {
  const parsed = Result.try((): unknown => JSON.parse(input));
  return (
    parsed.isErr() || !Array.isArray(parsed.value) || parsed.value.length > 0
  );
};

type ReconcileUsagePolicySeedsOptions = {
  db: SeedPoliciesOptions["db"];
  /** The deployment's `STELLA_USAGE_POLICY_SEEDS`. */
  input: string;
  freeTier: FreeTierSeeding;
  runId: SafeId<"schedulerJobRun">;
};

/**
 * Converge the usage policy table on the configured seeds. The upsert skips
 * unchanged rows, so a converged run writes nothing and records no audit row.
 *
 * The configuration is the source of truth on a deployment that sets it: a
 * public policy added or a seeded policy deactivated by hand outside it is
 * hidden or reactivated by the next run, as the operator script always did.
 */
export const reconcileUsagePolicySeeds = async ({
  db,
  input,
  freeTier,
  runId,
}: ReconcileUsagePolicySeedsOptions): Promise<
  Result<void, SchedulerTaskFailure>
> => {
  const seeds = parseSeeds(input, freeTier);
  if (seeds.isErr()) {
    return Result.err(
      new SchedulerTaskFailure({
        // The issue text can echo the configured value; the cause names it.
        message: "Usage policy seeds are misconfigured",
        cause: seeds.error,
      }),
    );
  }
  const report = await seedPolicies({
    db,
    seeds: seeds.value,
    mode: USAGE_POLICY_SEED_MODES.apply,
    // In the seed transaction: a change never commits without its audit row.
    onApplied: async (tx, rows) => {
      const count = (outcome: SeedRowResult["outcome"]) =>
        rows.filter((row) => row.outcome === outcome).length;
      await recordSystemAudit(tx, "system:usage-policy-seeds", {
        subject: runId,
        counts: {
          inserted: count("inserted"),
          updated: count("updated"),
          hidden: count("hidden"),
          deactivated: count("deactivated"),
        },
      });
    },
  });
  if (report.status === "failed") {
    return Result.err(
      new SchedulerTaskFailure({
        message: `Usage policy seed reconcile rolled back: ${report.rows
          .map((row) => row.policyKey)
          .join(", ")}`,
        cause: new SchedulerItemsFailed({
          message: "Usage policy seed rows rolled back",
          items: report.rows.map((row) => row.policyKey),
        }),
      }),
    );
  }
  return Result.ok(undefined);
};

/**
 * A database restored or recreated without the seeds, or never seeded after
 * an apply, serves the configured catalog and free floor within one interval.
 */
export const createReconcileUsagePolicySeedsTask =
  (
    config: () => Pick<ReconcileUsagePolicySeedsOptions, "input" | "freeTier">,
  ): SchedulerTask =>
  async ({ db, runId, signal }) => {
    if (signal.aborted) {
      panic("SchedulerAborted");
    }
    return await reconcileUsagePolicySeeds({ db, ...config(), runId });
  };

/** Reads the deployment's configuration at each run. */
export const reconcileUsagePolicySeedsTask =
  createReconcileUsagePolicySeedsTask(() => ({
    input: env.STELLA_USAGE_POLICY_SEEDS,
    freeTier: isDeploymentFeatureEnabled("FEATURE_FREE_TIER") ? "on" : "off",
  }));
