/**
 * Seed usage policies from deployment-owned JSON config.
 *
 * Idempotent: runs upsert by `policyKey`; non-empty seeds hide public
 * rows whose keys are absent, and every run (empty seeds included)
 * deactivates a free policy whose key is absent. Source defaults are
 * intentionally empty so the public repo does not encode an operator policy.
 *
 * Two callers: the operator script (`apps/api/scripts/seed-usage-policies.ts`)
 * and the scheduler job that reconciles a deployment's configured seeds, so a
 * database restored or recreated without the seeds converges on its own.
 */

import { Result, TaggedError } from "better-result";
import {
  and,
  eq,
  getColumns,
  inArray,
  ne,
  notInArray,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as v from "valibot";

import {
  USAGE_POLICY_BILLING_INTERVALS,
  USAGE_POLICY_KINDS,
  USAGE_POLICY_PRICE_BASES,
  USAGE_POLICY_VISIBILITIES,
  usagePolicies,
  type UsagePolicyKind,
} from "@/api/db/schema";
import { MAX_CATALOG_ROWS } from "@/api/lib/usage/policy-catalog";

const FREE_POLICY_KIND = "free" as const satisfies UsagePolicyKind;

// PostgreSQL int4 ceiling: values beyond it would fail at write time
// with an opaque driver error instead of a seed validation message.
const PG_INT4_MAX = 2_147_483_647;

const usagePolicySeedSchema = v.pipe(
  v.strictObject({
    key: v.pipe(v.string(), v.trim(), v.regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u)),
    displayName: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
    description: v.optional(v.nullable(v.pipe(v.string(), v.trim())), null),
    kind: v.optional(v.picklist(USAGE_POLICY_KINDS), "subscription"),
    monthlyUsageUnits: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(PG_INT4_MAX),
    ),
    hostedPolicyRef: v.optional(v.nullable(v.string()), null),
    priceAmountCents: v.optional(
      v.nullable(
        v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(PG_INT4_MAX)),
      ),
      null,
    ),
    priceCurrency: v.optional(
      // Strict ISO 4217 alpha code: a malformed value would make the
      // picker's Intl.NumberFormat throw at render time.
      v.nullable(v.pipe(v.string(), v.trim(), v.regex(/^[A-Z]{3}$/u))),
      null,
    ),
    billingInterval: v.optional(
      v.nullable(v.picklist(USAGE_POLICY_BILLING_INTERVALS)),
      null,
    ),
    priceBasis: v.optional(v.picklist(USAGE_POLICY_PRICE_BASES), "flat"),
    storageBytesPerAssignment: v.optional(
      v.nullable(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(0),
          v.maxValue(Number.MAX_SAFE_INTEGER),
        ),
      ),
      null,
    ),
    serviceActionsPerPeriod: v.optional(
      v.nullable(
        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(PG_INT4_MAX)),
      ),
      null,
    ),
    maxMembers: v.optional(
      v.nullable(
        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(PG_INT4_MAX)),
      ),
      null,
    ),
    visibility: v.optional(v.picklist(USAGE_POLICY_VISIBILITIES), "hidden"),
    sortOrder: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(-PG_INT4_MAX - 1),
        v.maxValue(PG_INT4_MAX),
      ),
      0,
    ),
  }),
  v.check(
    (seed) =>
      (seed.priceAmountCents === null) === (seed.priceCurrency === null) &&
      (seed.priceAmountCents === null) === (seed.billingInterval === null),
    "price fields must be set together (amount + currency + interval)",
  ),
  // Mirrors the `usage_policies_free_shape` check: the free floor is never
  // checkout-able, costs nothing, and bounds every limit it applies.
  v.check(
    (seed) =>
      seed.kind !== FREE_POLICY_KIND ||
      (seed.hostedPolicyRef === null &&
        (seed.priceAmountCents ?? 0) === 0 &&
        seed.maxMembers !== null &&
        seed.storageBytesPerAssignment !== null &&
        seed.serviceActionsPerPeriod !== null),
    "a free policy has no hosted reference, a zero price, and sets maxMembers, storageBytesPerAssignment and serviceActionsPerPeriod",
  ),
);

// Bounded to the catalog read ceiling (MAX_CATALOG_ROWS): an oversized
// operator config fails loudly at seed time instead of silently
// truncating the checkout picker.
const usagePolicySeedsSchema = v.pipe(
  v.array(usagePolicySeedSchema),
  v.maxLength(MAX_CATALOG_ROWS),
  v.check(
    (seeds) =>
      seeds.filter((seed) => seed.kind === FREE_POLICY_KIND).length <= 1,
    "at most one free policy may be seeded",
  ),
  // One upsert per key: a repeated key would overwrite its first entry in the
  // same run, so a later plan could replace the free floor.
  v.check(
    (seeds) => new Set(seeds.map((seed) => seed.key)).size === seeds.length,
    "each policy key may be seeded once",
  ),
);

export type UsagePolicySeed = v.InferOutput<typeof usagePolicySeedSchema>;

/** Whether the deployment serves the free floor (`FEATURE_FREE_TIER`). */
export type FreeTierSeeding = "on" | "off";

/** The configured seeds cannot be applied; the message says which rule failed. */
export class UsagePolicySeedConfigError extends TaggedError(
  "UsagePolicySeedConfigError",
)<{ message: string }> {}

/**
 * Parses operator seeds. A free policy is accepted only while the deployment
 * serves the free floor: the database applies an active free policy's limits
 * on its own, so seeding one with the flag off would bound organizations the
 * rest of the deployment still treats as ended.
 */
export const parseSeeds = (
  input: string,
  freeTier: FreeTierSeeding,
): Result<UsagePolicySeed[], UsagePolicySeedConfigError> => {
  const json = Result.try({
    try: (): unknown => JSON.parse(input),
    catch: () =>
      new UsagePolicySeedConfigError({
        message: "STELLA_USAGE_POLICY_SEEDS is not valid JSON",
      }),
  });
  if (json.isErr()) {
    return json;
  }
  const parsed = v.safeParse(usagePolicySeedsSchema, json.value);
  if (!parsed.success) {
    return Result.err(
      new UsagePolicySeedConfigError({
        // The path names the seed index and field, e.g. `1.monthlyUsageUnits`.
        message: parsed.issues
          .map((issue) => {
            const path = v.getDotPath(issue);
            return path === null ? issue.message : `${path}: ${issue.message}`;
          })
          .join("; "),
      }),
    );
  }
  if (
    freeTier === "off" &&
    parsed.output.some((seed) => seed.kind === FREE_POLICY_KIND)
  ) {
    return Result.err(
      new UsagePolicySeedConfigError({
        message: "A free policy requires FEATURE_FREE_TIER",
      }),
    );
  }
  return Result.ok(parsed.output);
};

export const USAGE_POLICY_SEED_MODES = {
  dryRun: "dry_run",
  apply: "apply",
} as const;
export type UsagePolicySeedMode =
  (typeof USAGE_POLICY_SEED_MODES)[keyof typeof USAGE_POLICY_SEED_MODES];

export type SeedRowResult = {
  policyKey: string;
  mode: UsagePolicySeedMode;
} & (
  | {
      outcome: "inserted" | "updated" | "unchanged" | "hidden" | "deactivated";
    }
  | { outcome: "failed"; reason: string }
);

export type SeedTransaction = Parameters<
  Parameters<
    Pick<PgAsyncDatabase<PgQueryResultHKT>, "transaction">["transaction"]
  >[0]
>[0];

export type SeedPoliciesOptions = {
  db: Pick<PgAsyncDatabase<PgQueryResultHKT>, "transaction">;
  seeds: UsagePolicySeed[];
  mode: UsagePolicySeedMode;
  /**
   * Runs in the seed transaction after an applied write, so whatever it
   * records (the scheduler's audit row) commits or rolls back with the seeds.
   */
  onApplied?: (
    tx: SeedTransaction,
    rows: readonly SeedRowResult[],
  ) => Promise<void>;
};

export const seedPolicies = async ({
  db,
  seeds,
  mode,
  onApplied,
}: SeedPoliciesOptions) => {
  const rows: SeedRowResult[] = [];
  let pendingKey = seeds.at(0)?.key;
  let pendingHiddenKeys: string[] = [];
  const writeSeeds = async (tx: SeedTransaction) => {
    const seededKeys = seeds.map((seedPolicy) => seedPolicy.key);
    const seededFreeKey = seeds.find(
      (seedPolicy) => seedPolicy.kind === FREE_POLICY_KIND,
    )?.key;
    // Retire every other active free policy before the upserts: the database
    // admits one active free policy at a time, so replacing the seeded free key
    // must retire the previous one first. Empty seeds retire it too, so turning
    // the free tier off with no remaining config cannot leave its limits live.
    const retiredFree = await tx
      .update(usagePolicies)
      .set({ active: false })
      .where(
        and(
          eq(usagePolicies.kind, FREE_POLICY_KIND),
          eq(usagePolicies.active, true),
          seededFreeKey === undefined
            ? undefined
            : ne(usagePolicies.policyKey, seededFreeKey),
        ),
      )
      .returning({ policyKey: usagePolicies.policyKey });
    // A retired row seeded under another kind stays active after its upsert.
    for (const { policyKey } of retiredFree) {
      if (!seededKeys.includes(policyKey)) {
        rows.push({ policyKey, mode, outcome: "deactivated" });
      }
    }
    for (const seedPolicy of seeds) {
      pendingKey = seedPolicy.key;
      const values = {
        policyKey: seedPolicy.key,
        displayName: seedPolicy.displayName,
        description: seedPolicy.description,
        kind: seedPolicy.kind,
        monthlyUsageUnits: seedPolicy.monthlyUsageUnits,
        hostedPolicyRef: seedPolicy.hostedPolicyRef,
        priceAmountCents: seedPolicy.priceAmountCents,
        priceCurrency: seedPolicy.priceCurrency,
        billingInterval: seedPolicy.billingInterval,
        priceBasis: seedPolicy.priceBasis,
        storageBytesPerAssignment:
          seedPolicy.storageBytesPerAssignment === null
            ? null
            : BigInt(seedPolicy.storageBytesPerAssignment),
        maxMembers: seedPolicy.maxMembers,
        serviceActionsPerPeriod: seedPolicy.serviceActionsPerPeriod,
        visibility: seedPolicy.visibility,
        sortOrder: seedPolicy.sortOrder,
        // Re-seeding a policy restores one a previous run retired.
        active: true,
      };
      const { policyKey: _policyKey, ...set } = values;
      // Derive comparison columns from the update projection: newly seeded
      // fields automatically participate in unchanged detection.
      const changed = Object.entries(getColumns(usagePolicies))
        .filter(([key]) => key in set)
        .map(
          ([, column]) =>
            sql`${column} IS DISTINCT FROM excluded.${sql.identifier(column.name)}`,
        );
      // db-await-in-loop: one ordered upsert per configured policy, a bounded catalog; a failure names its policy.
      const written = await tx
        .insert(usagePolicies)
        .values(values)
        .onConflictDoUpdate({
          target: usagePolicies.policyKey,
          set,
          setWhere: sql.join(changed, sql` OR `),
        })
        .returning({ inserted: sql<boolean>`xmax = 0` });
      const row = written.at(0);
      pendingKey = undefined;
      if (row === undefined) {
        rows.push({ policyKey: seedPolicy.key, mode, outcome: "unchanged" });
        continue;
      }
      rows.push({
        policyKey: seedPolicy.key,
        mode,
        outcome: row.inserted ? "inserted" : "updated",
      });
    }
    if (seeds.length === 0) {
      return;
    }
    const retiring = and(
      notInArray(usagePolicies.policyKey, seededKeys),
      eq(usagePolicies.visibility, "public"),
    );
    // Lock retirement candidates so failure evidence includes every attempted
    // row, even when the bulk update itself throws before RETURNING.
    const candidates = await tx
      .select({ policyKey: usagePolicies.policyKey })
      .from(usagePolicies)
      .where(retiring)
      .for("update");
    pendingHiddenKeys = candidates.map(({ policyKey }) => policyKey);
    if (pendingHiddenKeys.length === 0) {
      return;
    }
    const hidden = await tx
      .update(usagePolicies)
      .set({ visibility: "hidden" })
      .where(inArray(usagePolicies.policyKey, pendingHiddenKeys))
      .returning({ policyKey: usagePolicies.policyKey });
    pendingHiddenKeys = [];
    for (const row of hidden) {
      rows.push({ policyKey: row.policyKey, mode, outcome: "hidden" });
    }
  };
  const result = await Result.tryPromise({
    try: async () =>
      await db.transaction(async (tx) => {
        await writeSeeds(tx);
        if (mode === USAGE_POLICY_SEED_MODES.dryRun) {
          // Check deferred constraints now so a dry run reports the failures
          // the real run would only hit at commit.
          await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
          tx.rollback();
        }
        await onApplied?.(tx, rows);
      }),
    catch: (cause) => cause,
  });
  // A dry run ends in a deliberate rollback after every write succeeded.
  if (
    result.isOk() ||
    (mode === USAGE_POLICY_SEED_MODES.dryRun &&
      result.error instanceof TransactionRollbackError)
  ) {
    return { status: "complete", rows } as const;
  }
  // All attempted mutations rolled back, including any rows before the failure.
  const failedRows: SeedRowResult[] = rows.map(({ policyKey }) => ({
    policyKey,
    mode,
    outcome: "failed",
    reason: "Transaction rolled back.",
  }));
  if (pendingKey !== undefined) {
    failedRows.push({
      policyKey: pendingKey,
      mode,
      outcome: "failed",
      reason: "Policy write failed; transaction rolled back.",
    });
  }
  for (const policyKey of pendingHiddenKeys) {
    failedRows.push({
      policyKey,
      mode,
      outcome: "failed",
      reason: "Retirement failed; transaction rolled back.",
    });
  }
  return { status: "failed", rows: failedRows } as const;
};
