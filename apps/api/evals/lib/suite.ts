import { panic, Result } from "better-result";
import { parseArgs } from "node:util";
import * as v from "valibot";

/**
 * The suite run: every harness eval against a list of models on one commit,
 * adding rows to the results table as each eval ends. Git, the eval
 * processes, the clock and the results file are passed in, so the flow runs
 * in a test without a model.
 */
import { pushEach } from "@stll/collections";

import type { EvalVersionError } from "./eval-version";
import {
  EVAL_FILE_SCHEMA,
  EvalUsageError,
  parseCommaList,
  parseMaxUsd,
  parseRunCount,
} from "./harness";
import { DEFAULT_JUDGE_MODEL } from "./judge-model";
import {
  isSuiteEvalId,
  SUITE_EVAL_IDS,
  SUITE_EVAL_TYPE,
  SUITE_EVALS,
} from "./suite-evals";
import type { SuiteEvalId } from "./suite-evals";
import {
  checkResultsFile,
  formatResultRows,
  LEFT_OUT_CAUSE,
  selectResultRows,
} from "./suite-results";
import type {
  EvalAttempt,
  PlannedRow,
  ResultRow,
  WorkingCopyState,
} from "./suite-results";

/** The results table, as git names it. */
export const RESULTS_REPO_PATH = "apps/api/evals/results.csv";

const DEFAULT_RUNS = 3;
// An eval runs its models and repeats one after another in one process.
const EVAL_TIME_LIMIT_MS_PER_MODEL_REPEAT = 60 * 60 * 1000;

type SuiteOptions = {
  models: string[];
  runs: number;
  evalIds: SuiteEvalId[];
  judgeModel: string;
  /** One limit for the whole suite run; null when there is none. */
  maxUsd: number | null;
  /** Null for a new folder under the system's temporary directory. */
  outDir: string | null;
};

const SUITE_FLAGS = [
  "models",
  "runs",
  "evals",
  "judge-model",
  "max-usd",
  "out",
] as const;

export const parseSuiteArgs = (
  argv: readonly string[],
): Result<SuiteOptions, EvalUsageError> =>
  Result.gen(function* () {
    const values = yield* Result.try({
      try: () =>
        parseArgs({
          args: [...argv],
          options: Object.fromEntries(
            SUITE_FLAGS.map((flag) => [flag, { type: "string" as const }]),
          ),
          strict: true,
          allowPositionals: false,
        }).values,
      catch: (error) =>
        new EvalUsageError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
    const value = (flag: (typeof SUITE_FLAGS)[number]): string | undefined => {
      const given = values[flag];
      return typeof given === "string" ? given : undefined;
    };
    const models = [...new Set(parseCommaList(value("models") ?? ""))];
    if (models.length === 0) {
      return Result.err(
        new EvalUsageError({
          message: "--models is required: name at least one model id",
        }),
      );
    }
    const runs = yield* parseRunCount(value("runs"), DEFAULT_RUNS);
    const maxUsd = yield* parseMaxUsd(value("max-usd"));
    const named = value("evals");
    const evalNames =
      named === undefined ? SUITE_EVAL_IDS : parseCommaList(named);
    const unknown = evalNames.filter((name) => !isSuiteEvalId(name));
    if (unknown.length > 0 || evalNames.length === 0) {
      return Result.err(
        new EvalUsageError({
          message: `--evals does not know ${unknown.length === 0 ? "an empty list" : unknown.map((name) => `"${name}"`).join(", ")}; known: ${SUITE_EVAL_IDS.join(", ")}`,
        }),
      );
    }
    return Result.ok({
      models,
      runs,
      // The suite's own order, whatever order the flag named them in.
      evalIds: SUITE_EVAL_IDS.filter((id) => evalNames.includes(id)),
      judgeModel: value("judge-model") ?? DEFAULT_JUDGE_MODEL,
      maxUsd,
      outDir: value("out") ?? null,
    });
  });

export type WorkingCopy = {
  commit: string;
  /** Tracked files with uncommitted changes, as git names them. */
  changedFiles: string[];
};

/** What one eval's process left behind, before the suite has read it. */
export type SuiteEvalOutcome =
  | { type: "wrote-file"; content: unknown }
  | { type: "no-file"; reason: string };

export type SuiteEvalRun = {
  evalId: SuiteEvalId;
  /** The eval's flags, without `--json`. */
  flags: string[];
  outDir: string;
  timeLimitMs: number;
};

export type SuiteDeps = {
  now: () => Date;
  readWorkingCopy: () => Promise<Result<WorkingCopy, EvalUsageError>>;
  /** The text of the results table; null when there is no such file. */
  readResults: () => string | null;
  appendResults: (text: string) => void;
  evalVersion: (evalId: SuiteEvalId) => Result<string, EvalVersionError>;
  /** Makes the folder the evals write to and answers its path. */
  openOutDir: (given: string | null) => string;
  runEval: (run: SuiteEvalRun) => Promise<SuiteEvalOutcome>;
  writeReport: (text: string) => Promise<void>;
  log: (line: string) => void;
};

const changesOutsideResults = ({ changedFiles }: WorkingCopy): string[] =>
  changedFiles.filter((file) => file !== RESULTS_REPO_PATH);

type SuiteSetup = {
  options: SuiteOptions;
  commit: string;
  workingCopy: WorkingCopyState;
  versions: Map<SuiteEvalId, string>;
};

/** Everything that can refuse the suite run, before any paid call. */
const prepareSuite = async (
  argv: readonly string[],
  deps: SuiteDeps,
): Promise<Result<SuiteSetup, EvalUsageError | EvalVersionError>> =>
  await Result.gen(async function* () {
    const options = yield* parseSuiteArgs(argv);
    const start = yield* Result.await(deps.readWorkingCopy());
    const changed = changesOutsideResults(start);
    if (changed.length === 0) {
      const results = deps.readResults();
      if (results === null) {
        return Result.err(
          new EvalUsageError({ message: `${RESULTS_REPO_PATH} is missing` }),
        );
      }
      yield* checkResultsFile(results);
    } else {
      deps.log(
        `The working copy has uncommitted changes to tracked files (${changed.join(", ")}). ` +
          "This suite run will add no rows to results.csv.",
      );
    }
    const versions = new Map<SuiteEvalId, string>();
    for (const evalId of options.evalIds) {
      versions.set(evalId, yield* deps.evalVersion(evalId));
    }
    return Result.ok({
      options,
      commit: start.commit,
      workingCopy:
        changed.length === 0
          ? { type: "clean" as const }
          : { type: "dirty-at-start" as const },
      versions,
    });
  });

const recheckWorkingCopy = async (
  startCommit: string,
  deps: SuiteDeps,
): Promise<WorkingCopyState> => {
  const now = await deps.readWorkingCopy();
  if (Result.isError(now)) {
    return { type: "changed-during-run", detail: now.error.message };
  }
  if (now.value.commit !== startCommit) {
    return {
      type: "changed-during-run",
      detail: `the commit changed from ${startCommit} to ${now.value.commit} during the suite run`,
    };
  }
  const changed = changesOutsideResults(now.value);
  return changed.length === 0
    ? { type: "clean" }
    : {
        type: "changed-during-run",
        detail: `tracked files changed during the suite run: ${changed.join(", ")}`,
      };
};

/** Reads what an eval left through the file schema. A file that names
 *  another eval, or disagrees with the list about the judge, is a bug in the
 *  list of suite evals. */
const readAttempt = (
  evalId: SuiteEvalId,
  outcome: SuiteEvalOutcome,
): EvalAttempt => {
  if (outcome.type === "no-file") {
    return outcome;
  }
  const parsed = v.safeParse(EVAL_FILE_SCHEMA, outcome.content);
  if (!parsed.success) {
    return {
      type: "no-file",
      reason: "wrote a file the suite cannot read",
    };
  }
  const file = parsed.output;
  if (file.eval !== evalId) {
    return panic(
      `The suite started ${evalId} and its file names "${file.eval}"`,
    );
  }
  const judged = SUITE_EVALS[evalId].type === SUITE_EVAL_TYPE.judged;
  if (judged !== (file.judgeModel !== undefined)) {
    return panic(
      `${evalId} is listed as ${SUITE_EVALS[evalId].type} and its file ${judged ? "names no judge model" : "names a judge model"}`,
    );
  }
  return { type: "wrote-file", file };
};

const evalModels = (
  evalId: SuiteEvalId,
  { models, judgeModel }: SuiteOptions,
): { models: string[]; judgeFlags: string[] } => {
  const evalType = SUITE_EVALS[evalId].type;
  switch (evalType) {
    case SUITE_EVAL_TYPE.tested:
      return { models, judgeFlags: [] };
    case SUITE_EVAL_TYPE.judged:
      return { models, judgeFlags: ["--judge-model", judgeModel] };
    case SUITE_EVAL_TYPE.judgeCheck:
      return { models: [judgeModel], judgeFlags: [] };
    default:
      evalType satisfies never;
      return panic("Unhandled suite eval type");
  }
};

const measurementOf = (planned: PlannedRow): ResultRow | null =>
  planned.type === "added" ? planned.row : planned.measured;

const REPORT_COLUMNS = [
  { header: "eval", align: "---", cell: (row) => row.eval },
  { header: "model", align: "---", cell: (row) => row.model },
  { header: "judge", align: "---", cell: (row) => row.judge_model },
  { header: "runs", align: "---:", cell: (row) => row.runs },
  { header: "passed", align: "---:", cell: (row) => row.passed },
  { header: "errors", align: "---:", cell: (row) => row.errors },
  { header: "ms", align: "---:", cell: (row) => row.latency_ms },
  { header: "tokens in", align: "---:", cell: (row) => row.input_tokens },
  { header: "tokens out", align: "---:", cell: (row) => row.output_tokens },
  { header: "cost usd", align: "---:", cell: (row) => row.cost_usd },
] as const satisfies readonly {
  header: string;
  align: string;
  cell: (row: ResultRow) => string;
}[];

const tableCell = (text: string): string =>
  text === "" ? "-" : text.replaceAll("|", "\\|").replaceAll(/\s+/gu, " ");

const renderSuiteReport = (planned: readonly PlannedRow[]): string => {
  const added = planned.filter((row) => row.type === "added").length;
  const leftOut = planned.flatMap((row) =>
    row.type === "left-out" ? [row] : [],
  );
  return [
    `| ${[...REPORT_COLUMNS.map(({ header }) => header), "row"].join(" | ")} |`,
    `| ${[...REPORT_COLUMNS.map(({ align }) => align), "---"].join(" | ")} |`,
    ...planned.map((row) => {
      const measured = measurementOf(row);
      return `| ${[
        ...REPORT_COLUMNS.map(({ header, cell }) => {
          if (measured !== null) {
            return cell(measured);
          }
          if (header === "eval") {
            return row.evalId;
          }
          return header === "model" ? row.model : "";
        }),
        row.type === "added" ? "added" : "left out",
      ]
        .map(tableCell)
        .join(" | ")} |`;
    }),
    "",
    `added ${String(added)} row(s) to results.csv`,
    ...(leftOut.length === 0
      ? []
      : [
          "",
          "Left out:",
          ...leftOut.map(
            ({ evalId, model, reason }) => `- ${evalId} · ${model}: ${reason}`,
          ),
        ]),
    "",
  ].join("\n");
};

/**
 * Answers the exit code: 2 when the suite run could not start, 1 when a
 * planned row was left out (other than through a working copy that was
 * announced as dirty at the start) or a measured row has errors, 0 otherwise.
 */
export const runSuite = async (
  argv: readonly string[],
  deps: SuiteDeps,
): Promise<number> => {
  const startedAt = deps.now().toISOString();
  const setup = await prepareSuite(argv, deps);
  if (Result.isError(setup)) {
    deps.log(setup.error.message);
    return 2;
  }
  const { options, commit, versions } = setup.value;
  let { workingCopy } = setup.value;
  const outDir = deps.openOutDir(options.outDir);
  deps.log(`Eval files and logs: ${outDir}`);
  let remainingUsd = options.maxUsd;
  // The eval whose spending could not be read: with a limit, no eval starts
  // after it, since what is left of the limit is unknown.
  let spendUnknownAfter: string | null = null;
  const planned: PlannedRow[] = [];
  for (const evalId of options.evalIds) {
    const { models, judgeFlags } = evalModels(evalId, options);
    let attempt: EvalAttempt;
    if (remainingUsd !== null && spendUnknownAfter !== null) {
      attempt = {
        type: "no-file",
        reason: `not started: what ${spendUnknownAfter} spent is unknown, so the --max-usd limit cannot be kept`,
      };
    } else if (remainingUsd !== null && remainingUsd <= 0) {
      attempt = {
        type: "no-file",
        reason: "not started: the --max-usd limit was used up",
      };
    } else {
      deps.log(`\n## ${evalId}`);
      attempt = readAttempt(
        evalId,
        await deps.runEval({
          evalId,
          flags: [
            "--models",
            models.join(","),
            "--runs",
            String(options.runs),
            ...judgeFlags,
            ...(remainingUsd === null
              ? []
              : ["--max-usd", String(remainingUsd)]),
          ],
          outDir,
          timeLimitMs:
            EVAL_TIME_LIMIT_MS_PER_MODEL_REPEAT * models.length * options.runs,
        }),
      );
      if (remainingUsd !== null) {
        // No file (a time-out or a crash after paid calls), or runs that
        // reported no tokens, leave this eval's spending unknown.
        const spend = attempt.type === "wrote-file" ? attempt.file.spend : null;
        if (spend === null || spend.unpricedRuns > 0) {
          spendUnknownAfter = evalId;
        } else {
          remainingUsd -= spend.spentUsd;
        }
      }
    }
    if (workingCopy.type === "clean") {
      workingCopy = await recheckWorkingCopy(commit, deps);
    }
    const rows = selectResultRows({
      evalId,
      evalVersion:
        versions.get(evalId) ?? panic(`No version was computed for ${evalId}`),
      startedAt,
      commit,
      models,
      attempt,
      workingCopy,
    });
    const added = rows.flatMap((row) =>
      row.type === "added" ? [row.row] : [],
    );
    if (added.length > 0) {
      deps.appendResults(formatResultRows(added));
      deps.log(
        `${evalId}: added ${String(added.length)} row(s) to results.csv`,
      );
    }
    pushEach(planned, rows);
  }
  await deps.writeReport(renderSuiteReport(planned));
  const failed = planned.some(
    (row) =>
      (row.type === "left-out" && row.cause !== LEFT_OUT_CAUSE.dirtyAtStart) ||
      (measurementOf(row)?.errors ?? "0") !== "0",
  );
  return failed ? 1 : 0;
};
