/**
 * The committed results table, `apps/api/evals/results.csv`: its columns, how
 * one eval's `--json` file becomes rows, and which of those rows a suite run
 * may add.
 */
import { panic, Result } from "better-result";

import { escapeCSV } from "@stll/spreadsheet/csv";

import { EvalUsageError } from "./harness";
import type { EvalFile } from "./harness";

export const RESULT_COLUMNS = [
  "started_at",
  "commit",
  "eval",
  "eval_version",
  "model",
  "judge_model",
  "runs",
  "passed",
  "errors",
  "latency_ms",
  "input_tokens",
  "output_tokens",
  "cost_usd",
] as const;

export type ResultRow = Record<(typeof RESULT_COLUMNS)[number], string>;

const HEADER_LINE = `${RESULT_COLUMNS.join(",")}\n`;

export const formatResultRows = (rows: readonly ResultRow[]): string =>
  rows
    .map(
      (row) =>
        `${RESULT_COLUMNS.map((column) => escapeCSV(row[column])).join(",")}\n`,
    )
    .join("");

/** Rows are appended to the end of the file, so its header must already be
 *  the column list and its last line must be closed. */
export const checkResultsFile = (text: string): Result<void, EvalUsageError> =>
  text.startsWith(HEADER_LINE) && text.endsWith("\n")
    ? Result.ok()
    : Result.err(
        new EvalUsageError({
          message:
            "results.csv does not start with the header the suite writes, or its last line is not closed. " +
            `Expected the first line to be: ${RESULT_COLUMNS.join(",")}. ` +
            "The suite does not rewrite existing rows; fix the file and run again.",
        }),
      );

export type WorkingCopyState =
  | { type: "clean" }
  /** Tracked files had uncommitted changes when the suite run started. */
  | { type: "dirty-at-start" }
  /** The commit or a tracked file changed after the suite run started. */
  | { type: "changed-during-run"; detail: string };

/** What one eval's process left behind. */
export type EvalAttempt =
  { type: "wrote-file"; file: EvalFile } | { type: "no-file"; reason: string };

export const LEFT_OUT_CAUSE = {
  dirtyAtStart: "dirty-at-start",
  changedDuringRun: "changed-during-run",
  noFile: "no-file",
  incomplete: "incomplete",
  allErrored: "all-errored",
} as const;
type LeftOutCause = (typeof LEFT_OUT_CAUSE)[keyof typeof LEFT_OUT_CAUSE];

/** One eval and one model of a suite run. */
export type PlannedRow = { evalId: string; model: string } & (
  | { type: "added"; row: ResultRow }
  | {
      type: "left-out";
      cause: LeftOutCause;
      reason: string;
      /** What the row would have held, when the runs were measured. */
      measured: ResultRow | null;
    }
);

type SelectResultRowsArgs = {
  evalId: string;
  evalVersion: string;
  /** Start of the suite run, ISO 8601 in UTC. */
  startedAt: string;
  commit: string;
  /** The models this eval was started on. */
  models: readonly string[];
  attempt: EvalAttempt;
  workingCopy: WorkingCopyState;
};

/**
 * A row is added when its model completed every planned run, at least one of
 * them without an error, and the working copy is still the clean commit the
 * suite run started on. Every other planned row is left out with its reason.
 */
export const selectResultRows = ({
  evalId,
  evalVersion,
  startedAt,
  commit,
  models,
  attempt,
  workingCopy,
}: SelectResultRowsArgs): PlannedRow[] =>
  models.map((model): PlannedRow => {
    const leftOut = (
      cause: LeftOutCause,
      reason: string,
      measured: ResultRow | null = null,
    ): PlannedRow => ({
      evalId,
      model,
      type: "left-out",
      cause,
      reason,
      measured,
    });
    if (attempt.type === "no-file") {
      return leftOut(LEFT_OUT_CAUSE.noFile, attempt.reason);
    }
    const { file } = attempt;
    const planned = file.plannedRunsPerModel;
    const summary = file.summary.find(({ modelId }) => modelId === model);
    if (planned === null || summary === undefined || summary.runs !== planned) {
      return leftOut(
        LEFT_OUT_CAUSE.incomplete,
        `completed ${String(summary?.runs ?? 0)} of ${planned === null ? "an unknown number of" : String(planned)} planned runs`,
      );
    }
    if (summary.errors === summary.runs) {
      return leftOut(
        LEFT_OUT_CAUSE.allErrored,
        `all ${String(summary.runs)} runs ended in an error`,
      );
    }
    const row: ResultRow = {
      started_at: startedAt,
      commit,
      eval: evalId,
      eval_version: evalVersion,
      model,
      judge_model: file.judgeModel ?? "",
      runs: String(summary.runs),
      passed: String(summary.passed),
      errors: String(summary.errors),
      latency_ms: String(Math.round(summary.latencyMs / summary.runs)),
      input_tokens: String(summary.inputTokens),
      output_tokens: String(summary.outputTokens),
      cost_usd: summary.costUsd === null ? "" : summary.costUsd.toFixed(6),
    };
    switch (workingCopy.type) {
      case "clean":
        return { evalId, model, type: "added", row };
      case "dirty-at-start":
        return leftOut(
          LEFT_OUT_CAUSE.dirtyAtStart,
          "the working copy had uncommitted changes when the suite run started",
          row,
        );
      case "changed-during-run":
        return leftOut(
          LEFT_OUT_CAUSE.changedDuringRun,
          workingCopy.detail,
          row,
        );
      default:
        workingCopy satisfies never;
        return panic("Unhandled working copy state");
    }
  });
