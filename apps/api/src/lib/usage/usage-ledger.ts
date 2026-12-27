import { panic } from "better-result";
/**
 * Usage ledger API.
 *
 * The ledger is two append-only tables:
 *
 *   usage_allocations — usage units made available to an org
 *                       for a bounded period.
 *   usage_events      — usage units consumed by AI work.
 *
 * Balance for an organisation at instant `asOf` is:
 *
 *     SUM(allocations.units)  WHERE period covers asOf
 *   - SUM(events.units)       WHERE period covers asOf
 *
 * Periods are set at write-time from the org's active usage
 * entitlement. When the entitlement period renews, fresh
 * allocations land with a new period; consumption inside a
 * period naturally resets when that period ends and a new one
 * begins.
 *
 * Pre-flight check (`assertUsageAvailable`) and post-flight
 * record (`recordUsageEvent`) are deliberately separate: the
 * pre-flight check is a heuristic that runs *before* the AI call,
 * while `recordUsageEvent` is the source-of-truth ledger write
 * that happens *after* the call completes. A race between two
 * concurrent pre-flight checks is acceptable in v1 — the ledger
 * will go slightly negative at worst, which surfaces as an
 * over-cap warning rather than a silent loss.
 */
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import type { ModelOverrideGroup, ModelTask } from "@stll/ai-catalog";
import { Temporal } from "@stll/time";

import {
  onlineUniqueIndexTarget,
  USAGE_EVENTS_ORG_IDEMPOTENCY_KEY_UIDX,
} from "@/api/db/online-unique-indexes";
import {
  USAGE_ENTITLEMENT_STATUSES,
  usageAllocations,
  usageEntitlements,
  usageEvents,
  workspaces,
} from "@/api/db/schema";
import type {
  UsageActionType,
  UsageAllocationReason,
  UsageAllocationSource,
  UsageEntitlementStatus,
  UsageEventLane,
  UsageServiceTier,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { compareTimestampFilterBound } from "@/api/lib/db/timestamp-filter-bound";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { UsageLimitExceededError } from "@/api/lib/errors/tagged-errors";
import { currentActionCostIdentity } from "@/api/lib/usage/action-costs/context";
import { CONFIGURED_ACCESS_STATE } from "@/api/lib/usage/configured-access";
import {
  FREE_TIER_OFF,
  resolveOrganizationAccess,
} from "@/api/lib/usage/organization-access";
import { readOrganizationAccessSnapshot } from "@/api/lib/usage/organization-access-snapshot";
import { allowsInstanceModels } from "@/api/lib/usage/organization-access-state";
import {
  type UsageModelCall,
  usageModelCallColumns,
} from "@/api/lib/usage/usage-model-call";

/** A stored status this build does not know. */
const UNRECOGNIZED_STATUS = "unrecognized" as const;

type ReadEntitlementStatus =
  UsageEntitlementStatus | typeof UNRECOGNIZED_STATUS;

const storedEntitlementStatusSchema = v.picklist(USAGE_ENTITLEMENT_STATUSES);

/**
 * `usage_entitlements.status` is a text column, so a status written by a newer
 * build reaches this predicate as-is whatever the Drizzle type says. Classify
 * it at the read: what comes back is a status this build knows, or the
 * `unrecognized` tag the switch below refuses consumption for.
 */
const readEntitlementStatus = (
  status: UsageEntitlementStatus,
): ReadEntitlementStatus =>
  v.is(storedEntitlementStatusSchema, status) ? status : UNRECOGNIZED_STATUS;

/**
 * Whether an entitlement lifecycle status permits consumption.
 *
 * Keep this exhaustive rather than checking membership in a set: adding a new
 * persisted status must be classified here before the code can typecheck.
 */
export const isConsumableEntitlementStatus = (
  status: UsageEntitlementStatus,
): boolean => {
  const read = readEntitlementStatus(status);
  switch (read) {
    case "active":
    case "trialing":
      return true;
    case "cancelled":
    case "past_due":
    case "paused":
    case UNRECOGNIZED_STATUS:
      // Fail closed: a status nobody here classified must not grant usage.
      return false;
    default:
      read satisfies never;
      return panic(`Unhandled status: ${String(read)}`);
  }
};

type EntitlementForCheck = {
  status: UsageEntitlementStatus;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
};

/**
 * Whether an entitlement can receive or spend units at an instant. Periods are
 * start-inclusive and end-exclusive, matching every ledger balance query.
 */
export const isEntitlementConsumableAt = (
  entitlement: EntitlementForCheck,
  asOf = new Date(),
): boolean =>
  isConsumableEntitlementStatus(entitlement.status) &&
  entitlement.currentPeriodStart <= asOf &&
  entitlement.currentPeriodEnd > asOf;

type ResolveUsageConsumptionInput = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  originalAccess: boolean;
  currentPeriodStart: Date;
  asOf: Date;
};

export const resolveUsageConsumption = async ({
  tx,
  organizationId,
  originalAccess,
  currentPeriodStart,
  asOf,
}: ResolveUsageConsumptionInput): Promise<boolean> => {
  if (!isDeploymentFeatureEnabled("FEATURE_CONFIGURED_ACCESS")) {
    return originalAccess;
  }
  const snapshot = await readOrganizationAccessSnapshot(tx, organizationId);
  // Consumption counts paid access only, so the free floor stays out of it.
  return snapshot?.state === CONFIGURED_ACCESS_STATE
    ? currentPeriodStart <= asOf &&
        allowsInstanceModels(
          resolveOrganizationAccess({
            snapshot,
            now: asOf,
            freeTier: FREE_TIER_OFF,
          }),
        )
    : originalAccess;
};

const fetchEntitlement = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<EntitlementForCheck | null> => {
  const rows = await tx
    .select({
      status: usageEntitlements.status,
      currentPeriodStart: usageEntitlements.currentPeriodStart,
      currentPeriodEnd: usageEntitlements.currentPeriodEnd,
    })
    .from(usageEntitlements)
    .where(eq(usageEntitlements.organizationId, organizationId))
    .limit(1);
  return rows.at(0) ?? null;
};

type BalanceInput = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  asOf?: Date;
};

const decodeUsageUnitSum = (value: unknown): number => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }

  if (
    typeof value === "bigint" &&
    value >= 0n &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(value);
  }

  if (typeof value === "string" && /^(0|[1-9]\d*)$/u.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }

  return panic("Usage-unit sum is not a non-negative safe integer");
};

/**
 * Sum of unused units inside the period that covers `asOf`.
 * Returns 0 if no allocations exist (whether because there's no
 * entitlement or the period boundary changed cleanly).
 */
export const getRemainingUsageUnits = async ({
  tx,
  organizationId,
  asOf = new Date(),
}: BalanceInput): Promise<number> => {
  const usageWindow = {
    type: "usage-window",
    instant: Temporal.Instant.fromEpochMilliseconds(asOf.getTime()),
  } as const;
  const balanceRow = (
    await tx
      .select({
        // PostgreSQL SUM(integer) returns bigint. Do not narrow back to int4:
        // valid organization totals can exceed a single row's int4 ceiling.
        allocated: sql`(
          SELECT COALESCE(SUM(${usageAllocations.units}), 0)
          FROM ${usageAllocations}
          WHERE ${and(
            eq(usageAllocations.organizationId, organizationId),
            compareTimestampFilterBound(
              usageAllocations.periodStart,
              "lte",
              usageWindow,
            ),
            compareTimestampFilterBound(
              usageAllocations.periodEnd,
              "gt",
              usageWindow,
            ),
          )}
        )`.mapWith(decodeUsageUnitSum),
        consumed: sql`(
          SELECT COALESCE(SUM(${usageEvents.unitsConsumed}), 0)
          FROM ${usageEvents}
          WHERE ${and(
            eq(usageEvents.organizationId, organizationId),
            // Only pool-lane events settle against purchased units;
            // allowance/fallback consumption is settled by the per-user
            // lane counters instead.
            eq(usageEvents.lane, "pool"),
            compareTimestampFilterBound(
              usageEvents.periodStart,
              "lte",
              usageWindow,
            ),
            compareTimestampFilterBound(
              usageEvents.periodEnd,
              "gt",
              usageWindow,
            ),
          )}
        )`.mapWith(decodeUsageUnitSum),
      })
      .from(sql`(VALUES (1)) AS _`)
  ).at(0);

  const allocated = balanceRow?.allocated ?? 0;
  const consumed = balanceRow?.consumed ?? 0;
  return allocated - consumed;
};

type AssertInput = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  required: number;
  asOf?: Date;
};

type AssertResult =
  | { ok: true; available: number }
  | { ok: false; error: UsageLimitExceededError };

/**
 * Pre-flight check. Returns either the available balance (when
 * sufficient) or a tagged `UsageLimitExceededError` describing
 * why the call should be rejected. Callers map the error to an
 * HTTP 402 + usage-limit response at the route boundary.
 */
export const assertUsageAvailable = async ({
  tx,
  organizationId,
  required,
  asOf = new Date(),
}: AssertInput): Promise<AssertResult> => {
  const entitlement = await fetchEntitlement(tx, organizationId);

  if (entitlement === null) {
    return {
      ok: false,
      error: new UsageLimitExceededError({
        message: "Organisation has no active usage entitlement",
        required,
        available: 0,
        reason: "no_entitlement",
      }),
    };
  }

  if (
    !(await resolveUsageConsumption({
      tx,
      organizationId,
      originalAccess: isConsumableEntitlementStatus(entitlement.status),
      currentPeriodStart: entitlement.currentPeriodStart,
      asOf,
    }))
  ) {
    return {
      ok: false,
      error: new UsageLimitExceededError({
        message: `Usage entitlement is ${entitlement.status} and cannot consume units`,
        required,
        available: 0,
        reason: "entitlement_inactive",
      }),
    };
  }

  const available = await getRemainingUsageUnits({ tx, organizationId, asOf });

  if (available < required) {
    return {
      ok: false,
      error: new UsageLimitExceededError({
        message: `Usage limit exceeded: need ${required}, have ${available}`,
        required,
        available,
        reason: "usage_limit_exceeded",
      }),
    };
  }

  return { ok: true, available };
};

type RecordUsageEventInput = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace"> | null;
  userId: string;
  actionType: UsageActionType;
  /** The task, or the admin-chosen role (`browse`), the model ran for. */
  modelTask: ModelTask | ModelOverrideGroup | "decision" | "transcription";
  /** The model that served the call and the tokens it reported. */
  modelCall: UsageModelCall;
  unitsConsumed: number;
  serviceTier: UsageServiceTier;
  isByok: boolean;
  /** Which budget this event settles against; defaults to the pool. */
  lane?: UsageEventLane;
  rawUsageMicroUnits?: number | null;
  traceId?: string | null;
  idempotencyKey?: string | null;
  /**
   * Optional period override. Default: look up the entitlement
   * and use its active period. Passing explicit period is useful
   * in tests and for replaying historical events.
   */
  period?: { start: Date; end: Date };
};

type RecordUsageEventResult = { status: "recorded" } | { status: "duplicate" };

/**
 * Append a usage event. A non-null idempotency key makes repeated callbacks a
 * structural no-op within the organization; null keys remain repeatable. Does
 * NOT check balance — that's the pre-flight's job. Failures bubble up so callers
 * can decide whether to capture-and-continue or surface to the user. Most callers
 * should wrap in `Result.tryPromise` so an analytics outage cannot crash the AI
 * stream itself.
 */
export const recordUsageEvent = async ({
  tx,
  organizationId,
  workspaceId,
  userId,
  actionType,
  modelTask,
  modelCall,
  unitsConsumed,
  serviceTier,
  isByok,
  lane = "pool",
  rawUsageMicroUnits = null,
  traceId = null,
  idempotencyKey = null,
  period,
}: RecordUsageEventInput): Promise<RecordUsageEventResult> => {
  const periodResolved = period ?? (await resolvePeriod(tx, organizationId));

  // Model calls can finish after matter deletion. Preserve organization-level
  // consumption with the same null attribution as the FK's ON DELETE SET NULL.
  // The key-share lock closes the gap between the existence check and insert.
  const retainedWorkspaceId = await (async () => {
    if (workspaceId === null) {
      return null;
    }
    const owners = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, workspaceId),
          eq(workspaces.organizationId, organizationId),
        ),
      )
      .for("key share");
    return owners.at(0)?.id ?? null;
  })();

  const identity = currentActionCostIdentity(organizationId);
  const values = {
    actionKind: identity?.actionKind ?? null,
    logicalPhaseId: identity?.logicalPhaseId ?? null,
    organizationId,
    workspaceId: retainedWorkspaceId,
    userId,
    periodStart: periodResolved.start,
    periodEnd: periodResolved.end,
    actionType,
    modelRole: modelTask,
    ...usageModelCallColumns(modelCall),
    unitsConsumed,
    serviceTier,
    isByok,
    lane,
    rawUsageMicroUnits,
    traceId,
    idempotencyKey,
  };

  if (idempotencyKey === null) {
    await tx.insert(usageEvents).values(values);
    return { status: "recorded" };
  }

  const inserted = await tx
    .insert(usageEvents)
    .values(values)
    .onConflictDoNothing({
      target: onlineUniqueIndexTarget(
        USAGE_EVENTS_ORG_IDEMPOTENCY_KEY_UIDX,
        usageEvents,
      ),
      where: sql`idempotency_key IS NOT NULL`,
    })
    .returning({ id: usageEvents.id });

  if (!inserted.at(0)) {
    return { status: "duplicate" };
  }
  return { status: "recorded" };
};

type AllocateUsageInput = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  units: number;
  reason: UsageAllocationReason;
  sourceType: UsageAllocationSource;
  sourceRef: string | null;
  /**
   * For allocations attached to a specific initiating seat, set this
   * to that user's id. Null = org pool.
   */
  seatScopeUserId?: string | null;
  allocatedByUserId?: string | null;
  period: { start: Date; end: Date };
};

type AllocateUsageResult =
  | { status: "allocated"; id: SafeId<"usageAllocation"> }
  | { status: "duplicate" }
  | { status: "skipped" };

/**
 * Append an allocation. Idempotent against duplicate `sourceRef` —
 * a re-delivered webhook or replayed admin action becomes
 * a structural no-op rather than a double-allocation. When `sourceRef`
 * is null (genuine manual allocation with no external reference), the
 * insert always succeeds.
 */
export const allocateUsage = async ({
  tx,
  organizationId,
  units,
  reason,
  sourceType,
  sourceRef,
  seatScopeUserId = null,
  allocatedByUserId = null,
  period,
}: AllocateUsageInput): Promise<AllocateUsageResult> => {
  // A zero-unit policy (e.g. a BYOK-only tier) grants no platform
  // capacity. usage_allocations_units_positive forbids a 0-unit row, so
  // there is nothing to allocate — skip rather than fail the insert and
  // roll back the caller's transaction.
  if (units <= 0) {
    return { status: "skipped" };
  }

  const values = {
    organizationId,
    periodStart: period.start,
    periodEnd: period.end,
    units,
    reason,
    sourceType,
    sourceRef,
    seatScopeUserId,
    allocatedByUserId,
  };

  // The idempotency unique index is partial — it only applies when
  // sourceRef IS NOT NULL. With a null sourceRef there is no
  // conflict target Postgres can match, so we skip ON CONFLICT and
  // let the insert proceed. Genuine manual allocations (no external
  // reference) are intentionally allowed to repeat.
  if (sourceRef === null) {
    const inserted = await tx
      .insert(usageAllocations)
      .values(values)
      .returning({ id: usageAllocations.id });
    const row = inserted.at(0);
    if (!row) {
      // Insert without ON CONFLICT cannot silently no-op; if no row
      // came back the driver is in an unexpected state.
      panic("usage_allocations insert returned no rows");
    }
    return { status: "allocated", id: row.id };
  }

  const inserted = await tx
    .insert(usageAllocations)
    .values(values)
    .onConflictDoNothing({
      target: [
        usageAllocations.organizationId,
        usageAllocations.sourceType,
        usageAllocations.sourceRef,
      ],
      where: sql`source_ref IS NOT NULL`,
    })
    .returning({ id: usageAllocations.id });

  const row = inserted.at(0);
  if (!row) {
    return { status: "duplicate" };
  }
  return { status: "allocated", id: row.id };
};

const resolvePeriod = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<{ start: Date; end: Date }> => {
  const entitlement = await fetchEntitlement(tx, organizationId);
  if (entitlement === null) {
    // System-initiated calls (background enrichment) may have no
    // entitlement; bucket their consumption into a synthetic
    // "month containing now" period so balance math is well-defined.
    const month = Temporal.Now.zonedDateTimeISO("UTC")
      .with({ day: 1 })
      .startOfDay();
    const start = new Date(month.epochMilliseconds);
    const end = new Date(month.add({ months: 1 }).epochMilliseconds);
    return { start, end };
  }
  return {
    start: entitlement.currentPeriodStart,
    end: entitlement.currentPeriodEnd,
  };
};
