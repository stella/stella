/**
 * Operator entry for usage policy seeds: reconciles the configured seeds
 * (`@/api/lib/usage/policy-seeds`) and records one result line per policy.
 */

import { Result } from "better-result";
import { closeSync, openSync, writeFileSync } from "node:fs";

import {
  type FreeTierSeeding,
  parseSeeds,
  seedPolicies,
  type SeedPoliciesOptions,
  type UsagePolicySeed,
  type UsagePolicySeedMode,
} from "@/api/lib/usage/policy-seeds";

type SeedReportOptions = {
  input: string;
  freeTier: FreeTierSeeding;
  resultsPath: string;
  mode: UsagePolicySeedMode;
  openDb: () => SeedPoliciesOptions["db"] | Promise<SeedPoliciesOptions["db"]>;
};

export const runSeedReport = async ({
  input,
  freeTier,
  resultsPath,
  mode,
  openDb,
}: SeedReportOptions) => {
  // Refuse an existing path and verify writability before opening the database.
  const fd = openSync(resultsPath, "wx", 0o600);
  let seeds: UsagePolicySeed[] = [];
  const result = await Result.tryPromise(async () => {
    seeds = parseSeeds(input, freeTier).unwrap(
      "Usage policy seeds are misconfigured",
    );
    return await seedPolicies({ db: await openDb(), seeds, mode });
  });
  const report = result.isOk()
    ? result.value
    : ({
        status: "failed",
        rows: seeds.map(
          ({ key }) =>
            ({
              policyKey: key,
              mode,
              outcome: "failed",
              reason: "Seed failed; check configuration and database access.",
            }) as const,
        ),
      } as const);
  const lines = report.rows.map((row) => JSON.stringify(row)).join("\n");
  try {
    writeFileSync(fd, lines.length === 0 ? "" : `${lines}\n`);
  } finally {
    closeSync(fd);
  }
  return { ...report, seeded: seeds.length, lines };
};
