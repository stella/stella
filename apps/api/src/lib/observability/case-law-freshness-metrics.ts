import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import { isOptInAdapterInactive } from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import {
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { readIngestionAdapterActivation } from "@/api/env-ingestion";
import { corpusProjectionAppendHold } from "@/api/lib/db/aggregate-lock/corpus-projection";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
  type CorpusFamily,
} from "@/api/lib/legal-search/corpus-generation-contract";
import { readServedCorpusIndexGenerationsTx } from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import {
  corpusIndexRevisionRetrieval,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import type { CorpusIndexAppendHold } from "@/api/lib/legal-search/corpus-index-projection-contract";
import {
  type CorpusIndexProjectionQueueStatus,
  readCorpusIndexProjectionQueueStatusTx,
} from "@/api/lib/legal-search/corpus-index-projection-convergence";
import { corpusIndexProjectionNeedsWork } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  buildCaseLawDecisionIdentifierPassAgeMetric,
  buildCaseLawDecisionIdentifierRepairMetric,
  buildCaseLawOldestUnpublishedAgeMetric,
  buildCaseLawProjectionBacklogMetric,
  buildCaseLawProjectionConvergenceMetric,
  buildCaseLawSourceSyncAgeMetric,
  buildCaseLawUnsettledDeleteHoldOldestMetric,
  buildCaseLawUnsettledDeleteHoldsMetric,
  buildCaseLawUnsettledDeleteHoldsUnmeasuredMetric,
  buildCaseLawWaitingReplacementOldestMetric,
  buildCaseLawWaitingReplacementsMetric,
  writeMetricLine,
} from "@/api/lib/observability/request-metrics";
import { isRecord } from "@/api/lib/type-guards";

const REGISTERED_SOURCE_KEYS = Object.values(ADAPTER_KEYS);

type PendingSinceSource = "desired_at" | "state_created_at_fallback";

/**
 * How long the oldest unpublished state has waited.
 *
 * `incomplete` when the queue is longer than the report reads: the window is
 * the first rows in queue order (retry or update time), and the state pending
 * longest can sit beyond it after a later retry, so the window's oldest is not
 * the queue's. No index orders the queue by when work became pending, and a
 * gauge is not worth another index on the projection table's hottest write
 * path; the report says it cannot tell rather than publishing a younger age.
 */
type CaseLawOldestUnpublishedAge =
  | { type: "measured"; seconds: number; source: PendingSinceSource }
  | { type: "no-backlog" }
  | { type: "incomplete" };

type CaseLawFreshnessReport = {
  /** Capped at `CASE_LAW_FRESHNESS_SCAN_CAP`. */
  backlogItems: number;
  /** Whether the queue held more rows than the report reads. */
  backlogCapped: boolean;
  oldestUnpublishedAge: CaseLawOldestUnpublishedAge;
  sourceAges: readonly { source: string; ageSeconds: number }[];
  /**
   * The serving generation's state queue only. The revision checks behind
   * census readiness read every applied revision, so a recurring report never
   * runs them.
   */
  convergence: CorpusIndexProjectionQueueStatus | null;
  lastCompletedIdentifierPass: {
    repairs: number;
    ageSeconds: number;
  } | null;
  /**
   * Every active generation's, building ones included, and every generation
   * a jurisdiction was flipped to: a replacement that waits in a building
   * generation is measured before a flip makes it serve.
   */
  waitingReplacements: readonly CaseLawWaitingReplacements[];
};
const requiredNumber = (row: unknown, key: string): number => {
  if (!isRecord(row) || typeof row[key] !== "number") {
    return panic(`Malformed case-law freshness query result: ${key}`);
  }
  return row[key];
};

const completedIdentifierPassOf = (row: unknown) => {
  if (row === undefined) {
    return null;
  }
  if (!isRecord(row)) {
    return panic("Malformed decision identifier completion row");
  }
  if (row["age"] === null) {
    return null;
  }
  return {
    repairs: requiredNumber(row, "repairs"),
    ageSeconds: requiredNumber(row, "age"),
  };
};

const requiredAgeSource = (
  row: unknown,
  key: string,
): PendingSinceSource | "none" => {
  if (!isRecord(row)) {
    return panic(`Malformed case-law freshness query result: ${key}`);
  }
  const value = row[key];
  if (
    value !== "desired_at" &&
    value !== "state_created_at_fallback" &&
    value !== "none"
  ) {
    return panic(`Malformed case-law freshness query result: ${key}`);
  }
  return value;
};

/**
 * How many queued rows one report reads, at most, across every generation it
 * measures. The report is a gauge: past this many the backlog is reported as
 * this many, already far past any threshold a reader acts on, and the read
 * stays a bounded walk of the queue index however large the queue grows and
 * however many jurisdictions were moved to another generation.
 */
export const CASE_LAW_FRESHNESS_SCAN_CAP = 10_000;

/**
 * The serving generation's unpublished backlog: its projection states that
 * still owe the engine work, walked in the projector's own queue order off
 * `corpus_index_projection_states_pending_idx` (the predicate is the index's
 * own, so the plan never falls back to the table), and limited to one past
 * the rows the report may still read, so a full window is distinguishable
 * from an exact count.
 *
 * The states queue is the whole backlog. The projector reserves a revision
 * only for a state it claimed from this queue, and the state leaves the queue
 * only once that revision is applied, so a revision in flight is already
 * counted through its state. Cleanup of a superseded revision changes nothing
 * readers are served; the serving flip's convergence check reports it.
 */
export const caseLawFreshnessPendingStatesQuery = (
  target: { family: CorpusFamily; generation: string },
  /** Rows the report may still read; the walk reads at most one more. */
  remaining: number = CASE_LAW_FRESHNESS_SCAN_CAP,
) => {
  const states = corpusIndexProjectionStates;
  return sql`
    SELECT count(*)::int AS count,
      coalesce(extract(epoch FROM clock_timestamp() - min(pending_since)), 0)::float8 AS age,
      coalesce((array_agg(age_source ORDER BY pending_since))[1], 'none') AS age_source
    FROM (
      SELECT coalesce(${states.desiredAt}, ${states.createdAt}) AS pending_since,
        CASE WHEN ${states.desiredAt} IS NULL
          THEN 'state_created_at_fallback'
          ELSE 'desired_at'
        END AS age_source
      FROM ${states}
      WHERE ${states.family} = ${target.family}
        AND ${states.generation} = ${target.generation}
        AND ${corpusIndexProjectionNeedsWork(states)}
      ORDER BY coalesce(${states.retryNotBefore}, ${states.updatedAt}),
        ${states.entityId}
      LIMIT ${remaining + 1}
    ) AS pending
  `;
};

type GenerationBacklog = {
  count: number;
  age: number;
  ageSource: PendingSinceSource | "none";
};

const NO_BACKLOG: GenerationBacklog = { count: 0, age: 0, ageSource: "none" };

/**
 * What the generations readers are served from still owe the engine: the
 * family's serving generation and every generation a jurisdiction was flipped
 * to, the set the read path resolves (`readServedCorpusIndexGenerationsTx`).
 * A building or retired generation nobody reads is not counted; counting
 * every generation's history is what made the report read the projection
 * tables whole.
 *
 * One cap for the whole report: the generations are walked in turn, each
 * limited to what the cap leaves, and the walk stops at the first one that
 * fills it. A run reads at most `CASE_LAW_FRESHNESS_SCAN_CAP + 1` queue rows
 * however many generations are served. `rowsRead` is that number.
 */
export const readServedCaseLawBacklogTx = async (
  tx: Transaction,
  generations: readonly string[],
): Promise<GenerationBacklog & { capped: boolean; rowsRead: number }> => {
  let count = 0;
  let oldest = NO_BACKLOG;
  for (const generation of generations) {
    const remaining = CASE_LAW_FRESHNESS_SCAN_CAP - count;
    const row = executedRows(
      // db-await-in-loop: ordered on purpose, each walk is limited by what the previous ones left of the one cap
      await tx.execute(
        caseLawFreshnessPendingStatesQuery(
          { family: "case_law", generation },
          remaining,
        ),
      ),
    ).at(0);
    const backlog: GenerationBacklog = {
      count: requiredNumber(row, "count"),
      age: requiredNumber(row, "age"),
      ageSource: requiredAgeSource(row, "age_source"),
    };
    count += backlog.count;
    if (backlog.ageSource !== "none" && backlog.age >= oldest.age) {
      oldest = backlog;
    }
    if (count > CASE_LAW_FRESHNESS_SCAN_CAP) {
      break;
    }
  }
  return {
    count,
    age: oldest.age,
    ageSource: oldest.ageSource,
    capped: count > CASE_LAW_FRESHNESS_SCAN_CAP,
    rowsRead: count,
  };
};

/** Index rows one index's waiting-replacement walk examines, at most. */
export const CASE_LAW_WAITING_REPLACEMENT_SCAN_CAP = 10_000;

/**
 * Replacements of one index that are still served at their previous
 * revision: the desired epoch moved past the applied one, and the revision
 * the state names is still `applied`. Nothing appends a replacement before
 * its applied revision settles, and nothing queues a served revision for
 * cleanup, so these wait, visible but stale. A state naming a revision that
 * already left `applied` is not counted, but it is examined: the walk stops
 * after the cap of index rows, counted or not.
 */
type CaseLawWaitingReplacements = {
  generation: string;
  indexId: string;
  /**
   * Stops at the cap. `null` when the walk reached its bound with uncounted
   * rows in it, so the window's count is only a lower bound.
   */
  count: number | null;
  /**
   * Since the longest-untouched waiting state was last written. Exact when
   * the window holds one, since the walk reads in that order; `null` when the
   * walk reached its bound without finding any.
   */
  oldestSeconds: number | null;
};

/**
 * One generation's waiting replacements per desired index. The distinct
 * indexes come from a loose scan and each index's window from a bounded walk,
 * both on `corpus_index_projection_states_replacement_route_idx`, whose
 * predicate this one spells out literally so the planner can match it. The
 * window limits the index rows examined, not the ones counted, so a long run
 * of states whose revision already left `applied` cannot unbound the walk.
 */
export const caseLawWaitingReplacementsQuery = (generation: string) => {
  const waiting = (alias: string) =>
    sql.raw(`${alias}.desired_action = 'upsert'
        AND ${alias}.applied_action = 'upsert'
        AND ${alias}.applied_revision IS NOT NULL
        AND ${alias}.applied_index_id IS NOT NULL
        AND ${alias}.desired_epoch > ${alias}.applied_epoch`);
  return sql`
    WITH RECURSIVE indexes(index_id) AS (
      (
        SELECT first.desired_index_id
        FROM ${corpusIndexProjectionStates} first
        WHERE first.family = 'case_law'
          AND first.generation = ${generation}
          AND ${waiting("first")}
        ORDER BY first.desired_index_id
        LIMIT 1
      )
      UNION ALL
      SELECT (
        SELECT following.desired_index_id
        FROM ${corpusIndexProjectionStates} following
        WHERE following.family = 'case_law'
          AND following.generation = ${generation}
          AND ${waiting("following")}
          AND following.desired_index_id > indexes.index_id
        ORDER BY following.desired_index_id
        LIMIT 1
      )
      FROM indexes
      WHERE indexes.index_id IS NOT NULL
    )
    SELECT indexes.index_id AS index_id,
      CASE
        WHEN window_rows.examined <= ${CASE_LAW_WAITING_REPLACEMENT_SCAN_CAP}
          OR window_rows.served = window_rows.examined
        THEN least(window_rows.served, ${CASE_LAW_WAITING_REPLACEMENT_SCAN_CAP})::int
      END AS count,
      CASE
        WHEN window_rows.oldest IS NOT NULL
        THEN extract(epoch FROM clock_timestamp() - window_rows.oldest)::float8
        WHEN window_rows.examined <= ${CASE_LAW_WAITING_REPLACEMENT_SCAN_CAP}
        THEN 0::float8
      END AS age
    FROM indexes
    CROSS JOIN LATERAL (
      SELECT count(*) AS examined,
        count(*) FILTER (WHERE walked.served) AS served,
        min(walked.updated_at) FILTER (WHERE walked.served) AS oldest
      FROM (
        SELECT state.updated_at,
          coalesce((
            SELECT named.status = 'applied'
            FROM ${corpusIndexProjectionIntents} named
            WHERE named.id = state.applied_revision
          ), false) AS served
        FROM ${corpusIndexProjectionStates} state
        WHERE state.family = 'case_law'
          AND state.generation = ${generation}
          AND state.desired_index_id = indexes.index_id
          AND ${waiting("state")}
        ORDER BY state.updated_at, state.entity_id
        LIMIT ${CASE_LAW_WAITING_REPLACEMENT_SCAN_CAP + 1}
      ) AS walked
    ) AS window_rows
    WHERE indexes.index_id IS NOT NULL
    ORDER BY indexes.index_id
  `;
};

/** Committed deletes one index's unsettled-delete walk examines, at most. */
export const CASE_LAW_UNSETTLED_DELETE_SCAN_CAP = 10_000;

const HELD_BY_UNSETTLED_DELETES =
  "held_by_unsettled_deletes" satisfies CorpusIndexAppendHold;

/**
 * Entities of one index whose next append waits until one of their committed
 * deletes settles: they want an append, and their older copies, most under a
 * committed delete, already fill `CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES`. A
 * committed delete settles only once the engine has applied it to every
 * split, which a merge can postpone without bound, so such an entity can wait
 * long past the maturation period.
 */
export type CaseLawUnsettledDeleteHolds = {
  generation: string;
  indexId: string;
  /**
   * `unmeasured`: the walk reached its bound, so the index holds more
   * committed deletes than one report examines and the count is unknown.
   */
  held: { type: "measured"; count: number } | { type: "unmeasured" };
  /**
   * Since the oldest committed delete of a held entity was issued. `null`
   * when the walk reached its bound without finding one.
   */
  oldestSeconds: number | null;
};

/**
 * One stored-revision generation's held entities per index. The distinct
 * indexes come from a loose scan and each index's window from a bounded walk,
 * oldest delete first, both on
 * `corpus_index_projection_intents_settlement_next_idx`, the settlement
 * queue's own index. Each distinct entity in the window costs one probe of
 * the states' primary key and the gate's outstanding-revision probes.
 */
export const caseLawUnsettledDeleteHoldsQuery = (generation: string) => {
  const hold = corpusProjectionAppendHold(
    corpusIndexRevisionRetrieval(
      requireCorpusIndexManifest("case_law", generation),
    ),
  );
  // The status is a literal so the planner can match the partial index.
  const committed = (alias: string) =>
    sql`${sql.raw(alias)}.family = 'case_law'
        AND ${sql.raw(alias)}.generation = ${generation}
        AND ${sql.raw(alias)}.status = 'cleanup_committed'`;
  return sql`
    WITH RECURSIVE indexes(index_id) AS (
      (
        SELECT first.index_id
        FROM ${corpusIndexProjectionIntents} first
        WHERE ${committed("first")}
        ORDER BY first.index_id
        LIMIT 1
      )
      UNION ALL
      SELECT (
        SELECT following.index_id
        FROM ${corpusIndexProjectionIntents} following
        WHERE ${committed("following")}
          AND following.index_id > indexes.index_id
        ORDER BY following.index_id
        LIMIT 1
      )
      FROM indexes
      WHERE indexes.index_id IS NOT NULL
    )
    SELECT indexes.index_id AS index_id,
      CASE
        WHEN window_rows.examined <= ${CASE_LAW_UNSETTLED_DELETE_SCAN_CAP}
        THEN window_rows.held::int
      END AS count,
      CASE
        WHEN window_rows.oldest IS NOT NULL
        THEN extract(epoch FROM clock_timestamp() - window_rows.oldest)::float8
        WHEN window_rows.examined <= ${CASE_LAW_UNSETTLED_DELETE_SCAN_CAP}
        THEN 0::float8
      END AS age
    FROM indexes
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(entity.examined), 0) AS examined,
        count(*) FILTER (WHERE entity.hold = ${HELD_BY_UNSETTLED_DELETES}) AS held,
        min(entity.oldest) FILTER (WHERE entity.hold = ${HELD_BY_UNSETTLED_DELETES}) AS oldest
      FROM (
        SELECT per_entity.examined, per_entity.oldest,
          (
            SELECT ${hold}
            FROM ${corpusIndexProjectionStates}
            WHERE ${corpusIndexProjectionStates.family} = 'case_law'
              AND ${corpusIndexProjectionStates.generation} = ${generation}
              AND ${corpusIndexProjectionStates.entityId} = per_entity.entity_id
              AND ${corpusIndexProjectionStates.desiredAction} = 'upsert'
              AND ${corpusIndexProjectionNeedsWork(corpusIndexProjectionStates)}
          ) AS hold
        FROM (
          SELECT scanned.entity_id, count(*) AS examined,
            min(scanned.delete_task_created_at) AS oldest
          FROM (
            SELECT walked.entity_id, walked.delete_task_created_at
            FROM ${corpusIndexProjectionIntents} walked
            WHERE ${committed("walked")}
              AND walked.index_id = indexes.index_id
            ORDER BY walked.cleanup_started_at, walked.created_at
            LIMIT ${CASE_LAW_UNSETTLED_DELETE_SCAN_CAP + 1}
          ) AS scanned
          GROUP BY scanned.entity_id
        ) AS per_entity
      ) AS entity
    ) AS window_rows
    WHERE indexes.index_id IS NOT NULL
    ORDER BY indexes.index_id
  `;
};

const requiredText = (row: unknown, key: string): string => {
  if (!isRecord(row) || typeof row[key] !== "string") {
    return panic(`Malformed case-law freshness query result: ${key}`);
  }
  return row[key];
};

const nullableNumber = (row: unknown, key: string): number | null =>
  isRecord(row) && row[key] === null ? null : requiredNumber(row, key);

/**
 * Active generations one report measures, at most. A family keeps a handful
 * (the serving one, a candidate or two); past this many the report fails
 * loudly rather than measure some of them.
 */
const ACTIVE_GENERATION_READ_LIMIT = 32;

/**
 * The family's active generations (building and serving), in name order,
 * read from the registry, one row per generation.
 */
const readActiveCaseLawGenerationsTx = async (
  tx: Transaction,
): Promise<string[]> => {
  const rows = await tx
    .select({ generation: corpusIndexGenerations.generation })
    .from(corpusIndexGenerations)
    .where(
      and(
        eq(corpusIndexGenerations.family, "case_law"),
        inArray(
          corpusIndexGenerations.status,
          CORPUS_INDEX_ACTIVE_GENERATION_STATUSES,
        ),
      ),
    )
    .orderBy(corpusIndexGenerations.generation)
    .limit(ACTIVE_GENERATION_READ_LIMIT + 1);
  if (rows.length > ACTIVE_GENERATION_READ_LIMIT) {
    return panic("More active case-law generations than the report reads");
  }
  return rows.map(({ generation }) => generation);
};

const readCaseLawWaitingReplacementsTx = async (
  tx: Transaction,
  generations: readonly string[],
): Promise<CaseLawWaitingReplacements[]> => {
  const reports: CaseLawWaitingReplacements[] = [];
  for (const generation of generations) {
    const rows = executedRows(
      // db-await-in-loop: one bounded read per measured generation, a handful at most
      await tx.execute(caseLawWaitingReplacementsQuery(generation)),
    );
    for (const row of rows) {
      reports.push({
        generation,
        indexId: requiredText(row, "index_id"),
        count: nullableNumber(row, "count"),
        oldestSeconds: nullableNumber(row, "age"),
      });
    }
  }
  return reports;
};

/**
 * Held entities of every active or served generation whose hits carry their
 * revision; a `query_only` generation waits for every delete to settle, so
 * the hold never applies there. Telemetry read in a transaction of its own
 * (`reportCaseLawFreshnessTask`), so its failure leaves the freshness report
 * alone.
 */
export const readCaseLawUnsettledDeleteHoldsTx = async (tx: Transaction) => {
  const [serving, active] = await Promise.all([
    readServedCorpusIndexGenerationsTx(tx, "case_law"),
    readActiveCaseLawGenerationsTx(tx),
  ]);
  if (Result.isError(serving)) {
    return Result.err(serving.error);
  }
  const generations = new Set([
    serving.value.serving.generation,
    ...serving.value.flipped.map(([, generation]) => generation),
    ...active,
  ]);
  const stored = [...generations].filter(
    (generation) =>
      corpusIndexRevisionRetrieval(
        requireCorpusIndexManifest("case_law", generation),
      ).type === "stored",
  );
  if (stored.length === 0) {
    return Result.ok([]);
  }
  // One statement for every generation: each branch is that generation's
  // bounded walk, tagged with its name.
  const rows = executedRows(
    await tx.execute(
      sql.join(
        stored.map(
          (generation) =>
            sql`(SELECT ${generation}::text AS generation, held.* FROM (${caseLawUnsettledDeleteHoldsQuery(generation)}) AS held)`,
        ),
        sql` UNION ALL `,
      ),
    ),
  );
  const reports = rows.map((row) => ({
    generation: requiredText(row, "generation"),
    indexId: requiredText(row, "index_id"),
    held: heldOf(nullableNumber(row, "count")),
    oldestSeconds: nullableNumber(row, "age"),
  }));
  return Result.ok(reports);
};

const UNSETTLED_DELETE_HOLDS_SINK = failureSink({
  event: "corpus_projection.unsettled_delete_holds_failed",
  expected: [],
});

export const observeCaseLawUnsettledDeleteHoldsFailure = (
  error: unknown,
): void => {
  observeFailure(error, { sink: UNSETTLED_DELETE_HOLDS_SINK });
};

const heldOf = (count: number | null): CaseLawUnsettledDeleteHolds["held"] =>
  count === null ? { type: "unmeasured" } : { type: "measured", count };

const oldestUnpublishedAgeOf = (
  backlog: { age: number; ageSource: PendingSinceSource | "none" },
  capped: boolean,
): CaseLawOldestUnpublishedAge => {
  if (capped) {
    return { type: "incomplete" };
  }
  return backlog.ageSource === "none"
    ? { type: "no-backlog" }
    : { type: "measured", seconds: backlog.age, source: backlog.ageSource };
};

export const readCaseLawFreshnessReportTx = async (
  tx: Transaction,
  activation = readIngestionAdapterActivation(),
): Promise<CaseLawFreshnessReport> => {
  const scheduledSourceKeys = REGISTERED_SOURCE_KEYS.filter(
    (key) => !isOptInAdapterInactive(key, activation),
  );
  const [sourceRows, serving, identifierRows, active] = await Promise.all([
    tx
      .select({
        source: caseLawSources.adapterKey,
        ageSeconds: sql<number>`extract(epoch FROM clock_timestamp() - coalesce(${caseLawSources.lastSyncAt}, 'epoch'::timestamptz))::float8`,
      })
      .from(caseLawSources)
      .where(
        and(
          eq(caseLawSources.enabled, true),
          inArray(caseLawSources.adapterKey, scheduledSourceKeys),
        ),
      ),
    readServedCorpusIndexGenerationsTx(tx, "case_law"),
    tx.execute(sql`
      SELECT last_completed_repaired_count AS repairs,
        extract(epoch FROM clock_timestamp() - last_completed_at)::float8 AS age
      FROM case_law_decision_identifier_backfills
      WHERE version = 'typed-identifiers-v1'
    `),
    readActiveCaseLawGenerationsTx(tx),
  ]);
  const served = Result.isOk(serving) ? serving.value : null;
  const servedGenerations =
    served === null
      ? []
      : [
          ...new Set([
            served.serving.generation,
            ...served.flipped.map(([, generation]) => generation),
          ]),
        ];
  const backlog =
    served === null
      ? { ...NO_BACKLOG, capped: false }
      : await readServedCaseLawBacklogTx(tx, servedGenerations);
  const convergence =
    served === null
      ? null
      : await readCorpusIndexProjectionQueueStatusTx(tx, served.serving);
  const measured = [...new Set([...servedGenerations, ...active])];
  const lastCompletedIdentifierPass = completedIdentifierPassOf(
    executedRows(identifierRows).at(0),
  );
  return {
    backlogItems: Math.min(backlog.count, CASE_LAW_FRESHNESS_SCAN_CAP),
    backlogCapped: backlog.capped,
    oldestUnpublishedAge: oldestUnpublishedAgeOf(backlog, backlog.capped),
    sourceAges: sourceRows,
    convergence,
    lastCompletedIdentifierPass,
    waitingReplacements: await readCaseLawWaitingReplacementsTx(tx, measured),
  };
};

export const emitCaseLawFreshnessReport = (
  report: CaseLawFreshnessReport,
): void => {
  writeMetricLine(buildCaseLawProjectionBacklogMetric(report.backlogItems));
  // An incomplete age emits nothing: a lower bound under the same metric
  // would read as the backlog's true age. The backlog metric at the cap
  // already says the queue is long.
  switch (report.oldestUnpublishedAge.type) {
    case "measured":
      writeMetricLine(
        buildCaseLawOldestUnpublishedAgeMetric(
          report.oldestUnpublishedAge.seconds,
        ),
      );
      break;
    case "no-backlog":
      writeMetricLine(buildCaseLawOldestUnpublishedAgeMetric(0));
      break;
    case "incomplete":
      break;
    default:
      report.oldestUnpublishedAge satisfies never;
      panic("Unhandled oldest unpublished age");
  }
  for (const source of report.sourceAges) {
    writeMetricLine(
      buildCaseLawSourceSyncAgeMetric(source.source, source.ageSeconds),
    );
  }
  if (report.lastCompletedIdentifierPass !== null) {
    writeMetricLine(
      buildCaseLawDecisionIdentifierRepairMetric(
        report.lastCompletedIdentifierPass.repairs,
      ),
    );
    writeMetricLine(
      buildCaseLawDecisionIdentifierPassAgeMetric(
        report.lastCompletedIdentifierPass.ageSeconds,
      ),
    );
  }
  if (report.convergence !== null) {
    writeMetricLine(
      buildCaseLawProjectionConvergenceMetric(report.convergence),
    );
  }
  // As with the backlog age, a value the bounded walk could not measure emits
  // nothing rather than a lower bound under the same metric.
  for (const waiting of report.waitingReplacements) {
    const dimensions = {
      generation: waiting.generation,
      index: waiting.indexId,
    };
    if (waiting.count !== null) {
      writeMetricLine(
        buildCaseLawWaitingReplacementsMetric(dimensions, waiting.count),
      );
    }
    if (waiting.oldestSeconds !== null) {
      writeMetricLine(
        buildCaseLawWaitingReplacementOldestMetric(
          dimensions,
          waiting.oldestSeconds,
        ),
      );
    }
  }
};

/**
 * One record per index: the held count, or, past the walk's bound, an
 * explicit unmeasured marker rather than a lower bound under the same
 * metric; and the oldest age where the walk found a held entity.
 */
export const emitCaseLawUnsettledDeleteHolds = (
  holds: readonly CaseLawUnsettledDeleteHolds[],
): void => {
  for (const { generation, indexId, held, oldestSeconds } of holds) {
    const dimensions = { generation, index: indexId };
    switch (held.type) {
      case "measured":
        writeMetricLine(
          buildCaseLawUnsettledDeleteHoldsMetric(dimensions, held.count),
        );
        break;
      case "unmeasured":
        writeMetricLine(
          buildCaseLawUnsettledDeleteHoldsUnmeasuredMetric(dimensions),
        );
        break;
      default:
        held satisfies never;
        panic("Unhandled unsettled-delete hold measurement");
    }
    if (oldestSeconds !== null) {
      writeMetricLine(
        buildCaseLawUnsettledDeleteHoldOldestMetric(dimensions, oldestSeconds),
      );
    }
  }
};
