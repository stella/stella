import { Result } from "better-result";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { Column } from "drizzle-orm";
/**
 * What a stored decision analysis is worth for the document as it reads
 * now, and how a new generation run takes the row. Pure over the row's
 * `analysis` value and the current input fingerprint; the stores in
 * `analysis-store.ts` apply these against Postgres or memory.
 */

import type {
  AnalysisGenerating,
  AnalysisInputFingerprint,
  DecisionAnalysis,
} from "@stll/legal-ast/analysis";
import {
  CURRENT_ANALYSIS_VERSION,
  parsePersistedDecisionAnalysis,
} from "@stll/legal-ast/analysis";
import { Temporal } from "@stll/time";

import type { SafeId } from "@/api/lib/branded-types";
import { reportCaseLawIncompleteAnswer } from "@/api/lib/case-law/incomplete-answer-telemetry";

/**
 * How long a run's sentinel holds the row. A run that dies without
 * clearing it (a process restart mid-generation) leaves the sentinel
 * behind; past this age another run may take the row over.
 */
export const SENTINEL_STALE_MS = 5 * 60 * 1000;

export const analysisSentinel = (
  fingerprint: AnalysisInputFingerprint,
  now: Date,
): AnalysisGenerating => ({
  version: CURRENT_ANALYSIS_VERSION,
  status: "generating",
  runId: Bun.randomUUIDv7(),
  partialTree: [],
  startedAt: now.toISOString(),
  inputFingerprint: fingerprint,
});

/**
 * A finished analysis over the same input, a run still in flight over the
 * same input, or nothing. A value over any other input is stale, whatever
 * its shape: its anchors name blocks of a document that no longer exists.
 * A value the parser rejects is nothing too, whatever it claims.
 */
export type StoredAnalysisState =
  | { kind: "done"; analysis: DecisionAnalysis }
  | { kind: "generating"; partialTree: DecisionAnalysis["tree"] }
  | { kind: "none" };

export const storedAnalysisState = ({
  fingerprint,
  now,
  stored,
}: {
  stored: unknown;
  fingerprint: AnalysisInputFingerprint;
  now: Date;
}): StoredAnalysisState => {
  const analysis = parsePersistedDecisionAnalysis(stored);
  if (analysis === null) {
    if (stored !== null && stored !== undefined) {
      reportCaseLawIncompleteAnswer({
        surface: "analysis",
        reason: "invalid_output",
        count: 1,
      });
    }
    return { kind: "none" };
  }
  if (analysis.inputFingerprint !== fingerprint) {
    return { kind: "none" };
  }
  if (!("status" in analysis)) {
    return { kind: "done", analysis };
  }
  const startedAt = Result.try(() => Temporal.Instant.from(analysis.startedAt));
  if (
    startedAt.isOk() &&
    now.getTime() - startedAt.value.epochMilliseconds < SENTINEL_STALE_MS
  ) {
    return { kind: "generating", partialTree: analysis.partialTree };
  }
  reportCaseLawIncompleteAnswer({
    surface: "analysis",
    reason: "deadline",
    count: 1,
  });
  return { kind: "none" };
};

export type AnalysisStoreKey = {
  decisionId: SafeId<"caseLawDecision">;
  fingerprint: AnalysisInputFingerprint;
};

export const storedAnalysisFingerprintFor = (table: { analysis: Column }) =>
  sql`${table.analysis}->>'inputFingerprint'`;

/**
 * The row a run may take: the one that still holds exactly the value this
 * request read and classified as `none`. A compare-and-swap rather than a
 * SQL restatement of `storedAnalysisState`, so the two cannot disagree: a
 * value the parser rejects, a stale sentinel and a foreign fingerprint are
 * all claimable for the same reason, that the JavaScript reading said so
 * of this very value. Two requests that read the same value race on the
 * UPDATE and one loses; a row that changed underneath is left to the next
 * read. `jsonb` equality is structural, so the key order the driver
 * returned the value in does not matter.
 */
export const claimableAnalysisRowFor = (
  table: { id: Column; analysis: Column; redactedAt: Column },
  {
    decisionId,
    observed,
  }: {
    decisionId: SafeId<"caseLawDecision">;
    /**
     * The `analysis` value this request read from the row, as read: it may
     * be a shape the parser rejected, which is one of the reasons to claim.
     */
    observed: unknown;
  },
) =>
  and(
    eq(table.id, decisionId),
    isNull(table.redactedAt),
    observed === null || observed === undefined
      ? // The driver reads a JSON `null` in the column as JavaScript
        // `null` too, and SQL `IS NULL` does not see that one.
        or(
          isNull(table.analysis),
          sql`jsonb_typeof(${table.analysis}) = 'null'`,
        )
      : // `::text::jsonb`, never a bare `::jsonb`: the driver would encode
        // the already-serialised string once more and the comparison would
        // never match.
        sql`${table.analysis} = ${JSON.stringify(observed)}::text::jsonb`,
  );
