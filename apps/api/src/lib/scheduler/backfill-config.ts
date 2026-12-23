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
  citationKeyReopens: "caseLaw.drainCitationKeyReopens.minutely",
  calendarSeed: "caseLaw.seedCalendarCounts.minutely",
  sitemapTouches: "caseLaw.foldSitemapTouches.minutely",
  sitemapFiles: "caseLaw.renderSitemapShardFiles.minutely",
  refusedCopies: "caseLaw.reopenRefusedCopies.fiveMinute",
  decisionIdentifiers: "caseLaw.reconcileDecisionIdentifiers.minutely",
  provisionState: "caseLaw.backfillProvisionState.minutely",
  parsedInputState: "caseLaw.backfillParsedInputState.fiveMinute",
  listingOnly: "caseLaw.backfillListingOnly.fiveMinute",
  expressionIds: "legislation.backfillExpressionIds.fiveMinute",
  projectionRevisions: "corpusIndex.sweepSupersededRevisions.minutely",
  changeLogPrune: "corpusIndex.pruneChangeLog.minutely",
  intentRetention: "corpusIndex.pruneCancelledIntents.minutely",
  versionWordCounts: "documentProcessing.backfillVersionWordCounts.twoMinute",
} as const;

/**
 * Scheduler jobs that batch through the backfill runtime on a migration-owned
 * online repair's checkpoint. Their checkpoint carries the repair's name, not
 * the job id, so the scheduler heartbeat does not report them. Every
 * load-governed scheduler job is in this list or in SCHEDULER_BACKFILL_IDS.
 */
export const SCHEDULER_REPAIR_BACKFILL_IDS = {
  populationSeed: "caseLaw.seedPopulationCounts.minutely",
} as const;

export const emitSchedulerBackfillHeartbeat = (
  record: ReturnType<typeof backfillHeartbeat>,
) => {
  process.stdout.write(`${JSON.stringify(record)}\n`);
};

export type SchedulerBackfillId =
  (typeof SCHEDULER_BACKFILL_IDS)[keyof typeof SCHEDULER_BACKFILL_IDS];

const SCHEDULER_BACKFILL_PROGRESS_METRICS = [
  "BackfillDecisionsScanned",
  "BackfillCitationsScanned",
  "BackfillRepaired",
] as const;

/**
 * Counters of a backfill's current pass, read from its durable checkpoint.
 * They grow while the pass advances and restart with the next pass, so two
 * readings apart in time show whether the backfill moves.
 */
export type SchedulerBackfillProgress = Record<
  (typeof SCHEDULER_BACKFILL_PROGRESS_METRICS)[number],
  number
>;

/**
 * The pass the counters belong to, and its phase: each counter moves only in
 * its own phase, so a reading is labelled with both.
 */
export type SchedulerBackfillPass = { version: string; phase: string };

/** A backfill's own checkpoint as the heartbeat reports it. */
export type SchedulerBackfillOwnCheckpoint = {
  pass: SchedulerBackfillPass;
  progress: SchedulerBackfillProgress;
};

/**
 * One EMF record with the pass counters, under the heartbeat's dimension.
 * Pass and phase are properties of the record, not dimensions, so they add
 * no metrics of their own.
 */
export const schedulerBackfillProgressRecord = ({
  name,
  now,
  pass,
  progress,
}: {
  name: SchedulerBackfillId;
  now: number;
  pass: SchedulerBackfillPass;
  progress: SchedulerBackfillProgress;
}) => ({
  // First, so the envelope keys below always win.
  ...progress,
  _aws: {
    Timestamp: now,
    CloudWatchMetrics: [
      {
        Namespace: "Stella/Backfill",
        Dimensions: [["Backfill"]],
        Metrics: SCHEDULER_BACKFILL_PROGRESS_METRICS.map((Name) => ({
          Name,
          Unit: "Count" as const,
        })),
      },
    ],
  },
  Backfill: name,
  BackfillPass: pass.version,
  BackfillPhase: pass.phase,
  event: "backfill.progress",
});

export const emitSchedulerBackfillProgress = (
  record: ReturnType<typeof schedulerBackfillProgressRecord>,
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
