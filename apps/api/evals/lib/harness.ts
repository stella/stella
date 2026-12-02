/**
 * Shared harness for the evals under `apps/api/evals/`. An eval registers its
 * scenarios, how to run one against a model, and how the result reads in a
 * table; the harness owns the command line, the model x scenario x repeat
 * loop, the common run record, the report, and the exit code.
 */
import type { TokenUsage } from "@tanstack/ai";
import { panic, Result, TaggedError } from "better-result";
import { Console } from "node:console";
import { parseArgs } from "node:util";

import type { JsonValue } from "@/api/lib/json-value";

export const EVAL_OUTCOME = {
  pass: "pass",
  fail: "fail",
  /** The run could not be scored: the model never resolved, the provider
   *  refused, or the run threw. Says nothing about the model's quality. */
  error: "error",
} as const;
type EvalOutcome = (typeof EVAL_OUTCOME)[keyof typeof EVAL_OUTCOME];

export type EvalModelTarget<TModel> =
  | { type: "resolved"; id: string; model: TModel }
  | { type: "resolution-error"; id: string; message: string };

export type EvalRunResult<TDetail extends JsonValue> = {
  outcome: EvalOutcome;
  /** Why a run did not pass, one short entry per reason. */
  issues: readonly string[];
  latencyMs: number;
  usage: TokenUsage | null;
  /** Everything else the eval measured; kept whole in the JSON record. */
  detail: TDetail;
};

export type EvalColumn<TDetail extends JsonValue> = {
  header: string;
  align: "left" | "right";
  cell: (detail: TDetail) => string;
};

type EvalReportShape<TDetail extends JsonValue> = {
  /** Eval-specific table columns, between `outcome` and `issues`. */
  columns: readonly EvalColumn<TDetail>[];
  /** Extra text for a model's summary line, after the pass count. */
  summarize?: (details: readonly TDetail[]) => string;
};

/** The value given for each flag an eval declares; null when it was left out. */
type EvalFlagValues<TFlag extends string> = ReadonlyMap<TFlag, string | null>;

export type EvalDefinition<
  TModel,
  TScenario extends { id: string },
  TDetail extends JsonValue,
  TFlag extends string = never,
> = EvalReportShape<TDetail> & {
  id: string;
  /** Empty when the eval runs only with an explicit `--models` list. */
  defaultModels: readonly string[];
  scenarios: readonly TScenario[];
  /** Flags only this eval takes, named without the leading dashes. Each
   *  takes one value. */
  flags?: readonly TFlag[];
  /** Rejects a bad flag value once, before any run starts. */
  checkFlags?: (
    flags: EvalFlagValues<TFlag>,
  ) => Promise<Result<void, EvalUsageError>> | Result<void, EvalUsageError>;
  resolveModels: (
    specs: readonly string[],
  ) => Promise<EvalModelTarget<TModel>[]> | EvalModelTarget<TModel>[];
  run: (args: {
    model: TModel;
    modelId: string;
    scenario: TScenario;
    repeat: number;
    flags: EvalFlagValues<TFlag>;
  }) => Promise<EvalRunResult<TDetail>>;
};

export type EvalRunRecord<TDetail extends JsonValue> = {
  evalId: string;
  modelId: string;
  scenarioId: string;
  repeat: number;
  outcome: EvalOutcome;
  issues: readonly string[];
  latencyMs: number;
  usage: TokenUsage | null;
  /** Null when no run happened to measure. */
  detail: TDetail | null;
};

type EvalRunOptions<TFlag extends string> = {
  models: readonly string[];
  runs: number;
  scenarioFilter: string | null;
  flags: EvalFlagValues<TFlag>;
};

export class EvalUsageError extends TaggedError("EvalUsageError")<{
  message: string;
}> {}

type RunEvalArgs<
  TModel,
  TScenario extends { id: string },
  TDetail extends JsonValue,
  TFlag extends string,
> = {
  definition: EvalDefinition<TModel, TScenario, TDetail, TFlag>;
  options: EvalRunOptions<TFlag>;
  log: (line: string) => void;
};

/** A `*` in the filter stands for any text, so `*@chat` selects a group of
 *  scenarios; a filter without one names a single scenario. */
const matchesScenarioFilter = (filter: string, id: string): boolean => {
  const parts = filter.split("*");
  if (parts.length === 1) {
    return id === filter;
  }
  const first = parts.at(0) ?? "";
  const last = parts.at(-1) ?? "";
  const lastStart = id.length - last.length;
  if (lastStart < first.length || !id.startsWith(first) || !id.endsWith(last)) {
    return false;
  }
  let from = first.length;
  for (const part of parts.slice(1, -1)) {
    const at = id.indexOf(part, from);
    if (at === -1 || at + part.length > lastStart) {
      return false;
    }
    from = at + part.length;
  }
  return true;
};

export const runEval = async <
  TModel,
  TScenario extends { id: string },
  TDetail extends JsonValue,
  TFlag extends string = never,
>({
  definition,
  options,
  log,
}: RunEvalArgs<TModel, TScenario, TDetail, TFlag>): Promise<
  Result<EvalRunRecord<TDetail>[], EvalUsageError>
> => {
  const { scenarioFilter } = options;
  const scenarios =
    scenarioFilter === null
      ? definition.scenarios
      : definition.scenarios.filter((scenario) =>
          matchesScenarioFilter(scenarioFilter, scenario.id),
        );
  if (scenarios.length === 0) {
    return Result.err(
      new EvalUsageError({
        message:
          `No scenario matches "${String(scenarioFilter)}" for ${definition.id}; ` +
          `known: ${definition.scenarios.map((scenario) => scenario.id).join(", ")}`,
      }),
    );
  }
  const flagCheck = await definition.checkFlags?.(options.flags);
  if (flagCheck !== undefined && Result.isError(flagCheck)) {
    return Result.err(flagCheck.error);
  }
  const targets = await definition.resolveModels(options.models);
  const records: EvalRunRecord<TDetail>[] = [];
  for (const target of targets) {
    for (const scenario of scenarios) {
      for (let repeat = 1; repeat <= options.runs; repeat += 1) {
        log(`${target.id} · ${scenario.id} · run ${String(repeat)}`);
        const identity = {
          evalId: definition.id,
          modelId: target.id,
          scenarioId: scenario.id,
          repeat,
        };
        switch (target.type) {
          case "resolution-error":
            records.push({
              ...identity,
              outcome: EVAL_OUTCOME.error,
              issues: [target.message],
              latencyMs: 0,
              usage: null,
              detail: null,
            });
            break;
          case "resolved": {
            const start = performance.now();
            // One crashed run must not discard the paid runs before it.
            const result = await Result.tryPromise({
              try: async () =>
                await definition.run({
                  model: target.model,
                  modelId: target.id,
                  scenario,
                  repeat,
                  flags: options.flags,
                }),
              catch: (error) =>
                error instanceof Error ? error.message : String(error),
            });
            records.push(
              Result.isError(result)
                ? {
                    ...identity,
                    outcome: EVAL_OUTCOME.error,
                    issues: [result.error],
                    latencyMs: Math.round(performance.now() - start),
                    usage: null,
                    detail: null,
                  }
                : { ...identity, ...result.value },
            );
            break;
          }
          default:
            target satisfies never;
            panic(`Unhandled model target: ${String(target)}`);
        }
      }
    }
  }
  return Result.ok(records);
};

export type EvalModelSummary = {
  modelId: string;
  runs: number;
  passed: number;
  failed: number;
  errors: number;
  /** Passed over scored runs; null when every run errored. */
  passRate: number | null;
  inputTokens: number;
  outputTokens: number;
};

export const summarizeEvalRuns = (
  records: readonly EvalRunRecord<JsonValue>[],
): EvalModelSummary[] =>
  [...new Set(records.map((record) => record.modelId))].map((modelId) => {
    const modelRecords = records.filter((record) => record.modelId === modelId);
    const count = (outcome: EvalOutcome) =>
      modelRecords.filter((record) => record.outcome === outcome).length;
    const passed = count(EVAL_OUTCOME.pass);
    const failed = count(EVAL_OUTCOME.fail);
    return {
      modelId,
      runs: modelRecords.length,
      passed,
      failed,
      errors: count(EVAL_OUTCOME.error),
      passRate: passed + failed === 0 ? null : passed / (passed + failed),
      inputTokens: modelRecords.reduce(
        (sum, record) => sum + (record.usage?.promptTokens ?? 0),
        0,
      ),
      outputTokens: modelRecords.reduce(
        (sum, record) => sum + (record.usage?.completionTokens ?? 0),
        0,
      ),
    };
  });

const tableCell = (text: string): string =>
  text.replaceAll("|", "\\|").replaceAll(/\r\n|\r|\n/gu, " ");

export const renderEvalReport = <TDetail extends JsonValue>(
  { columns, summarize }: EvalReportShape<TDetail>,
  records: readonly EvalRunRecord<TDetail>[],
): string => {
  const lines: string[] = [];
  for (const summary of summarizeEvalRuns(records)) {
    const modelRecords = records.filter(
      (record) => record.modelId === summary.modelId,
    );
    lines.push(
      `\n### ${summary.modelId}\n`,
      `| ${["scenario", "run", "outcome", ...columns.map((column) => column.header), "issues", "ms"].join(" | ")} |`,
      `| ${["---", "---:", "---", ...columns.map((column) => (column.align === "right" ? "---:" : "---")), "---", "---:"].join(" | ")} |`,
    );
    for (const record of modelRecords) {
      const { detail } = record;
      lines.push(
        `| ${[
          record.scenarioId,
          String(record.repeat),
          record.outcome,
          ...columns.map((column) =>
            detail === null ? "-" : column.cell(detail),
          ),
          record.issues.length === 0 ? "-" : record.issues.join("; "),
          String(record.latencyMs),
        ]
          .map(tableCell)
          .join(" | ")} |`,
      );
    }
    const details = modelRecords.flatMap((record) =>
      record.detail === null ? [] : [record.detail],
    );
    const extra = summarize?.(details) ?? "";
    lines.push(
      "",
      [
        `passed ${String(summary.passed)}/${String(summary.runs)}`,
        `errors ${String(summary.errors)}`,
        ...(extra === "" ? [] : [extra]),
        `tokens ${String(summary.inputTokens)} in / ${String(summary.outputTokens)} out`,
      ].join(", "),
    );
  }
  return lines.join("\n");
};

// Every run is a paid request; keep a typo from turning into a bill.
const MAX_RUNS = 20;

export type EvalCliOptions<TFlag extends string> = EvalRunOptions<TFlag> & {
  jsonPath: string | null;
};

const SHARED_FLAGS = ["models", "runs", "scenario", "json"] as const;

type EvalCliShape<TFlag extends string> = {
  defaultModels: readonly string[];
  flags?: readonly TFlag[];
};

export const parseEvalCliArgs = <TFlag extends string = never>(
  argv: readonly string[],
  { defaultModels, flags = [] }: EvalCliShape<TFlag>,
): Result<EvalCliOptions<TFlag>, EvalUsageError> => {
  const taken = flags.filter((flag) =>
    SHARED_FLAGS.some((shared) => shared === flag),
  );
  if (taken.length > 0) {
    panic(`An eval cannot redeclare a shared flag: ${taken.join(", ")}`);
  }
  const parsed = Result.try({
    try: () =>
      parseArgs({
        args: [...argv],
        options: Object.fromEntries(
          [...SHARED_FLAGS, ...flags].map((flag) => [
            flag,
            { type: "string" as const },
          ]),
        ),
        strict: true,
        allowPositionals: false,
      }).values,
    catch: (error) =>
      new EvalUsageError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });
  if (Result.isError(parsed)) {
    return parsed;
  }
  const value = (flag: string): string | undefined => {
    const given = parsed.value[flag];
    return typeof given === "string" ? given : undefined;
  };
  const models = value("models");
  const runs = value("runs");
  const runCount = runs === undefined ? 1 : Number(runs);
  if (!Number.isSafeInteger(runCount) || runCount < 1 || runCount > MAX_RUNS) {
    return Result.err(
      new EvalUsageError({
        message: `--runs takes a whole number from 1 to ${String(MAX_RUNS)}, got "${String(runs)}"`,
      }),
    );
  }
  const modelSpecs =
    models === undefined
      ? defaultModels
      : models
          .split(",")
          .map((spec) => spec.trim())
          .filter((spec) => spec !== "");
  if (modelSpecs.length === 0) {
    return Result.err(
      new EvalUsageError({ message: "--models needs at least one model id" }),
    );
  }
  return Result.ok({
    models: modelSpecs,
    runs: runCount,
    scenarioFilter: value("scenario") ?? null,
    jsonPath: value("json") ?? null,
    flags: new Map(flags.map((flag) => [flag, value(flag) ?? null])),
  });
};

/** Route library diagnostics to stderr so stdout stays a Markdown report. */
export const redirectEvalConsole = (
  target: typeof console,
  stderr: NodeJS.WritableStream,
): void => {
  const stderrConsole = new Console({ stdout: stderr, stderr });
  target.log = stderrConsole.log.bind(stderrConsole);
  target.info = stderrConsole.info.bind(stderrConsole);
  target.debug = stderrConsole.debug.bind(stderrConsole);
  target.dir = stderrConsole.dir.bind(stderrConsole);
  target.dirxml = stderrConsole.dirxml.bind(stderrConsole);
  target.table = stderrConsole.table.bind(stderrConsole);
  target.group = stderrConsole.group.bind(stderrConsole);
  target.groupCollapsed = stderrConsole.groupCollapsed.bind(stderrConsole);
  target.groupEnd = stderrConsole.groupEnd.bind(stderrConsole);
  target.write = (...data) => {
    let size = 0;
    for (const chunk of data) {
      if (typeof chunk === "string") {
        stderr.write(chunk);
        size += Buffer.byteLength(chunk);
        continue;
      }
      const bytes = ArrayBuffer.isView(chunk)
        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : new Uint8Array(chunk);
      stderr.write(bytes);
      size += bytes.byteLength;
    }
    return size;
  };
};

/**
 * Entry point of an eval file: parses the command line, runs the eval,
 * prints the Markdown report, and writes the full record when `--json` is
 * given. Only the report goes to stdout; anything a library logs goes to
 * stderr. Exits non-zero when a run could not be scored, so a run that
 * measured nothing does not read as a result.
 */
export const runEvalCli = async <
  TModel,
  TScenario extends { id: string },
  TDetail extends JsonValue,
  TFlag extends string = never,
>(
  definition: EvalDefinition<TModel, TScenario, TDetail, TFlag>,
): Promise<void> => {
  const startedAt = new Date().toISOString();
  // The eval is a one-shot script, so the console is not put back.
  redirectEvalConsole(console, process.stderr);
  const outcome = await Result.gen(async function* () {
    const options = yield* parseEvalCliArgs(process.argv.slice(2), definition);
    const runs = yield* Result.await(
      runEval({
        definition,
        options,
        log: (line) => {
          process.stderr.write(`${line}\n`);
        },
      }),
    );
    return Result.ok({ options, runs });
  });
  if (Result.isError(outcome)) {
    process.stderr.write(`${outcome.error.message}\n`);
    process.exitCode = 2;
    return;
  }
  const { options, runs } = outcome.value;
  process.stdout.write(`${renderEvalReport(definition, runs)}\n`);
  const summary = summarizeEvalRuns(runs);
  if (options.jsonPath !== null) {
    await Bun.write(
      options.jsonPath,
      JSON.stringify(
        { eval: definition.id, startedAt, summary, runs },
        null,
        2,
      ),
    );
  }
  if (summary.some((model) => model.errors > 0)) {
    process.exitCode = 1;
  }
};
