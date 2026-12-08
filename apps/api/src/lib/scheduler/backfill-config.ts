import type {
  backfillHeartbeat,
  HealthConfig,
} from "@stll/db-load-gate/health";

import type { BackfillRunStatus } from "../../db/backfill-runtime";
import { loadGateHealthConfig } from "../../env-online-index";

/** Scheduler backfills start, yield and resume on stricter floors than the shared gate. */
export const schedulerBackfillConfig = (
  health: HealthConfig = loadGateHealthConfig(),
) =>
  ({
    ...health,
    hardFloor: 65,
    resumeFloor: 75,
    startFloor: 80,
  }) satisfies HealthConfig;

export const SCHEDULER_BACKFILL_IDS = {
  claimedErasures: "caseLaw.reconcileClaimedErasures.minutely",
  absorptionHolds: "caseLaw.reconcileAbsorptionHolds.minutely",
  coverage: "caseLaw.refreshCoverage.fiveMinute",
  populationCounts: "caseLaw.foldPopulationCounts.minutely",
  sourceRedistribution: "caseLaw.mirrorSourceRedistribution.minutely",
  citationHostReopens: "caseLaw.drainCitationHostReopens.minutely",
  calendarSeed: "caseLaw.seedCalendarCounts.minutely",
  sitemapTouches: "caseLaw.foldSitemapTouches.minutely",
  decisionIdentifiers: "caseLaw.reconcileDecisionIdentifiers.minutely",
  provisionState: "caseLaw.backfillProvisionState.minutely",
  parsedInputState: "caseLaw.backfillParsedInputState.fiveMinute",
  expressionIds: "legislation.backfillExpressionIds.fiveMinute",
  projectionRevisions: "corpusIndex.sweepSupersededRevisions.minutely",
} as const;

/**
 * Scheduler jobs that batch through the backfill runtime on a migration-owned
 * online repair's checkpoint. Their checkpoint carries the repair's name, not
 * the job id, so the scheduler heartbeat above does not report them.
 */
export const SCHEDULER_REPAIR_BACKFILL_IDS = {
  populationSeed: "caseLaw.seedPopulationCounts.minutely",
} as const;

export const emitSchedulerBackfillHeartbeat = (
  record: ReturnType<typeof backfillHeartbeat>,
) => {
  process.stdout.write(`${JSON.stringify(record)}\n`);
};

/** One summary per runtime close; only the minutely sampler emits the EMF gauge. */
export const logSchedulerBackfillStatus = (record: BackfillRunStatus) => {
  process.stdout.write(
    `${JSON.stringify({
      Backfill: record.Backfill,
      event: record.event,
      transitionEvent: record.transitionEvent,
      signalEvent: record.signalEvent,
      band: record.band,
      class: record.class,
      reason: record.reason,
      verdict: record.verdict,
      heldSince: record.heldSince,
      heldTooLong: record.heldTooLong,
    })}\n`,
  );
};
