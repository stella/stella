/**
 * Shared harness for the evals under `apps/api/evals/`. An eval registers its
 * scenarios, how to run one against a model, and how the result reads in a
 * table; the harness owns the command line, the model x scenario x repeat
 * loop, the common run record, the report, and the exit code.
 */
import type { TokenUsage } from "@tanstack/ai";
import { panic, Result, TaggedError } from "better-result";
import { Console } from "node:console";
import { format, parseArgs } from "node:util";
import * as v from "valibot";

import { toJsonValue } from "@/api/lib/json-value";
import type { JsonValue } from "@/api/lib/json-value";

import type { JudgeVerdict } from "./judge";
import type { JudgeAsk, JudgeCriterionId } from "./judge-criteria";
import { usdPriceFor } from "./run-cost";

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
  /** Set when a model call was made but reported no tokens: the run's cost
   *  is unknown, even when it ended in an error. */
  usageUnknown?: true;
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

/** One run read back from a `--json` file. */
export type RecordedEvalRun = {
  modelId: string;
  repeat: number;
  latencyMs: number;
  usage: TokenUsage | null;
  /** As the file holds it; the eval reads what it needs out of it. */
  detail: JsonValue;
};

/** The value given for each flag an eval declares; null when it was left out. */
type EvalFlagValues<TFlag extends string> = ReadonlyMap<TFlag, string | null>;

type BoundEvalJudge = {
  /** The name the judge model was given by, as the record reports it. */
  modelId: string;
  ask: JudgeAsk;
};

/** How an eval that asks the judge reaches it (`EVAL_JUDGE` in
 *  `judge-model.ts`). */
export type EvalJudge = {
  /** The judge model when `--judge-model` is left out. */
  defaultModel: string;
  /** Resolves a model name once, before any run. */
  bind: (spec: string) => Result<BoundEvalJudge, EvalUsageError>;
};

type EvalRunArgs<TModel, TScenario, TFlag extends string> = {
  model: TModel;
  modelId: string;
  scenario: TScenario;
  repeat: number;
  flags: EvalFlagValues<TFlag>;
  /** Asks the judge. Only an eval that declares `judge` may call it. */
  judge: JudgeAsk;
};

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
  /** Declared by an eval that asks the judge; it then takes
   *  `--judge-model`, and every judge call of a run is recorded. */
  judge?: EvalJudge;
  run: (
    args: EvalRunArgs<TModel, TScenario, TFlag>,
  ) => Promise<EvalRunResult<TDetail>>;
  /** Scores a recorded run again from what it left in its detail, with no
   *  model call and no judge. An eval that defines it takes `--rescore`. */
  rescore?: (args: {
    scenario: TScenario;
    recorded: RecordedEvalRun;
  }) => Promise<EvalRunResult<TDetail>>;
};

type JudgeCallRecord = { criterionId: JudgeCriterionId; latencyMs: number } & (
  | { type: "answered"; verdict: JudgeVerdict; rationale: string }
  | { type: "failed"; message: string }
);

/** What the judge was asked during one run. */
type RunJudgeRecord = {
  calls: JudgeCallRecord[];
  /** The judge's own tokens, apart from the tested model's `usage`. */
  usage: TokenUsage | null;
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
  /** As on `EvalRunResult`. */
  usageUnknown?: true;
  /** Null when no run happened to measure. */
  detail: TDetail | null;
  /** The detail of a recorded run whose replay failed, kept so that a later
   *  `--rescore` of the saved file replays it again. */
  recordedDetail?: JsonValue;
  /** Present on every run of an eval that declares `judge`. */
  judge?: RunJudgeRecord;
};

type EvalRunOptions<TFlag extends string> = {
  models: readonly string[];
  runs: number;
  scenarioFilter: string | null;
  /** The `--judge-model` value; null when it was left out. */
  judgeModel: string | null;
  /** Null when the run has no spending limit. */
  maxUsd: number | null;
  flags: EvalFlagValues<TFlag>;
};

/** How to price one run of a model from its reported tokens, in USD; null
 *  when the model has no known rate. */
export type EvalRunPricer = (
  modelId: string,
) => ((usage: TokenUsage) => number) | null;

const EVAL_SPEND_SCHEMA = v.object({
  maxUsd: v.number(),
  spentUsd: v.number(),
  /** Runs that reported no tokens, so `spentUsd` leaves their cost out. */
  unpricedRuns: v.number(),
  /** Runs not started: the limit was reached, or a run could not be priced. */
  skippedRuns: v.number(),
});
export type EvalSpend = v.InferOutput<typeof EVAL_SPEND_SCHEMA>;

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
  priceFor: EvalRunPricer;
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

type EvalScenarios<TScenario extends { id: string }> = {
  id: string;
  scenarios: readonly TScenario[];
};

const selectScenarios = <TScenario extends { id: string }>(
  definition: EvalScenarios<TScenario>,
  scenarioFilter: string | null,
): Result<readonly TScenario[], EvalUsageError> => {
  const scenarios =
    scenarioFilter === null
      ? definition.scenarios
      : definition.scenarios.filter((scenario) =>
          matchesScenarioFilter(scenarioFilter, scenario.id),
        );
  return scenarios.length === 0
    ? Result.err(
        new EvalUsageError({
          message:
            `No scenario matches "${String(scenarioFilter)}" for ${definition.id}; ` +
            `known: ${definition.scenarios.map((scenario) => scenario.id).join(", ")}`,
        }),
      )
    : Result.ok(scenarios);
};

type EvalRunIdentity = Pick<
  EvalRunRecord<JsonValue>,
  "evalId" | "modelId" | "scenarioId" | "repeat"
>;

type KeptMeasurements = Pick<
  EvalRunRecord<JsonValue>,
  "latencyMs" | "usage"
> & { recordedDetail: JsonValue };

/** `kept` is what a recorded run measured; a failed replay keeps it next to
 *  the new error instead of replacing it with the replay's own. */
const scoredRecord = async <TDetail extends JsonValue>(
  identity: EvalRunIdentity,
  score: () => Promise<EvalRunResult<TDetail>>,
  kept: KeptMeasurements | null = null,
): Promise<EvalRunRecord<TDetail>> => {
  const start = performance.now();
  // One crashed run must not discard the paid runs before it.
  const result = await Result.tryPromise({
    try: score,
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });
  if (Result.isOk(result)) {
    return { ...identity, ...result.value };
  }
  return kept === null
    ? {
        ...identity,
        outcome: EVAL_OUTCOME.error,
        issues: [result.error],
        latencyMs: Math.round(performance.now() - start),
        usage: null,
        detail: null,
      }
    : {
        ...identity,
        outcome: EVAL_OUTCOME.error,
        issues: [result.error],
        latencyMs: kept.latencyMs,
        usage: kept.usage,
        detail: null,
        recordedDetail: kept.recordedDetail,
      };
};

const addUsage = (
  sum: TokenUsage | null,
  usage: TokenUsage | null,
): TokenUsage | null =>
  usage === null
    ? sum
    : {
        promptTokens: (sum?.promptTokens ?? 0) + usage.promptTokens,
        completionTokens: (sum?.completionTokens ?? 0) + usage.completionTokens,
        totalTokens: (sum?.totalTokens ?? 0) + usage.totalTokens,
      };

/** The judge for one run: every call it answers or fails is written to
 *  `record`, so an eval cannot ask the judge off the record. */
const recordingJudge = (
  bound: BoundEvalJudge,
): { ask: JudgeAsk; record: RunJudgeRecord } => {
  const record: RunJudgeRecord = { calls: [], usage: null };
  return {
    record,
    ask: async (criterionId, text) => {
      const startedAt = performance.now();
      const result = await bound.ask(criterionId, text);
      if (Result.isError(result)) {
        record.calls.push({
          type: "failed",
          criterionId,
          latencyMs: Math.round(performance.now() - startedAt),
          message: result.error.message,
        });
        record.usage = addUsage(record.usage, result.error.usage);
        return result;
      }
      const { verdict, rationale, latencyMs, usage } = result.value;
      record.calls.push({
        type: "answered",
        criterionId,
        latencyMs,
        verdict,
        rationale,
      });
      record.usage = addUsage(record.usage, usage);
      return result;
    },
  };
};

type PreparedRuns<
  TModel,
  TScenario,
  TDetail extends JsonValue,
  TFlag extends string,
> = {
  /** Null for an eval that declares no judge. */
  judgeModelId: string | null;
  runOne: (
    identity: EvalRunIdentity,
    args: Omit<EvalRunArgs<TModel, TScenario, TFlag>, "judge">,
  ) => Promise<EvalRunRecord<TDetail>>;
};

/** Binds the judge of an eval that declares one, before any run. */
const prepareRuns = <
  TModel,
  TScenario extends { id: string },
  TDetail extends JsonValue,
  TFlag extends string,
>(
  { id, judge, run }: EvalDefinition<TModel, TScenario, TDetail, TFlag>,
  judgeModel: string | null,
): Result<PreparedRuns<TModel, TScenario, TDetail, TFlag>, EvalUsageError> => {
  if (judge === undefined) {
    const undeclared: JudgeAsk = () =>
      panic(`${id} asks the judge without declaring \`judge\``);
    return Result.ok({
      judgeModelId: null,
      runOne: async (identity, args) =>
        await scoredRecord(
          identity,
          async () => await run({ ...args, judge: undeclared }),
        ),
    });
  }
  const bound = judge.bind(judgeModel ?? judge.defaultModel);
  if (Result.isError(bound)) {
    return Result.err(bound.error);
  }
  return Result.ok({
    judgeModelId: bound.value.modelId,
    runOne: async (identity, args) => {
      const { ask, record } = recordingJudge(bound.value);
      const scored = await scoredRecord(
        identity,
        async () => await run({ ...args, judge: ask }),
      );
      return { ...scored, judge: record };
    },
  });
};

type RunPrice = (usage: TokenUsage) => number;

/** Prices every model a capped run calls, the judge included, or names the
 *  first one the catalog has no rate for. */
const priceModels = (
  modelIds: readonly string[],
  priceFor: EvalRunPricer,
): Result<Map<string, RunPrice>, EvalUsageError> => {
  const prices = new Map<string, RunPrice>();
  for (const modelId of modelIds) {
    const price = priceFor(modelId);
    if (price === null) {
      return Result.err(
        new EvalUsageError({
          message: `--max-usd cannot price ${modelId}: the model catalog has no rate for it`,
        }),
      );
    }
    prices.set(modelId, price);
  }
  return Result.ok(prices);
};

/** The cost of each part of one finished run, the tested model's and then
 *  the judge's when it was asked; a part that reported no tokens is null. */
const runCostParts = (
  record: EvalRunRecord<JsonValue>,
  testedPrice: RunPrice,
  judgePrice: RunPrice | undefined,
): (number | null)[] => {
  const tested = record.usage === null ? null : testedPrice(record.usage);
  const judge = record.judge;
  if (judge === undefined || judge.calls.length === 0) {
    return [tested];
  }
  return [
    tested,
    judge.usage === null || judgePrice === undefined
      ? null
      : judgePrice(judge.usage),
  ];
};

/** The cost of one finished run, its judge calls included; null when a part
 *  of it reported no tokens. */
const runCostUsd = (
  record: EvalRunRecord<JsonValue>,
  testedPrice: RunPrice,
  judgePrice: RunPrice | undefined,
): number | null => {
  let cost = 0;
  for (const part of runCostParts(record, testedPrice, judgePrice)) {
    if (part === null) {
      return null;
    }
    cost += part;
  }
  return cost;
};

type EvalRunOutput<TDetail extends JsonValue> = {
  runs: EvalRunRecord<TDetail>[];
  /** The selected scenarios times the repeats. */
  plannedRunsPerModel: number;
  /** Null for an eval that declares no judge. */
  judgeModelId: string | null;
  /** Null when the run had no spending limit. */
  spend: EvalSpend | null;
};

/**
 * With a spending limit, the cost so far is checked before each run, so the
 * total can pass the limit by the cost of one run. A run's cost includes its
 * judge calls. A run that reported no tokens has an unknown cost, so no run
 * starts after it.
 */
export const runEval = async <
  TModel,
  TScenario extends { id: string },
  TDetail extends JsonValue,
  TFlag extends string = never,
>({
  definition,
  options,
  priceFor,
  log,
}: RunEvalArgs<TModel, TScenario, TDetail, TFlag>): Promise<
  Result<EvalRunOutput<TDetail>, EvalUsageError>
> => {
  const selected = selectScenarios(definition, options.scenarioFilter);
  if (Result.isError(selected)) {
    return Result.err(selected.error);
  }
  const scenarios = selected.value;
  const flagCheck = await definition.checkFlags?.(options.flags);
  if (flagCheck !== undefined && Result.isError(flagCheck)) {
    return Result.err(flagCheck.error);
  }
  const prepared = prepareRuns(definition, options.judgeModel);
  if (Result.isError(prepared)) {
    return Result.err(prepared.error);
  }
  const { runOne, judgeModelId } = prepared.value;
  const targets = await definition.resolveModels(options.models);
  const { maxUsd } = options;
  let prices = new Map<string, RunPrice>();
  if (maxUsd !== null) {
    const priced = priceModels(
      [
        ...targets.flatMap((target) =>
          target.type === "resolved" ? [target.id] : [],
        ),
        ...(judgeModelId === null ? [] : [judgeModelId]),
      ],
      priceFor,
    );
    if (Result.isError(priced)) {
      return Result.err(priced.error);
    }
    prices = priced.value;
  }
  const judgePrice =
    judgeModelId === null ? undefined : prices.get(judgeModelId);
  const planned = targets.flatMap((target) =>
    scenarios.flatMap((scenario) =>
      Array.from({ length: options.runs }, (_, index) => ({
        target,
        scenario,
        repeat: index + 1,
      })),
    ),
  );
  const records: EvalRunRecord<TDetail>[] = [];
  let spentUsd = 0;
  let unpricedRuns = 0;
  for (const { target, scenario, repeat } of planned) {
    if (maxUsd !== null && (spentUsd >= maxUsd || unpricedRuns > 0)) {
      break;
    }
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
        const record = await runOne(identity, {
          model: target.model,
          modelId: target.id,
          scenario,
          repeat,
          flags: options.flags,
        });
        records.push(record);
        const price = prices.get(target.id);
        if (price !== undefined) {
          const cost = runCostUsd(record, price, judgePrice);
          if (cost === null) {
            unpricedRuns += 1;
          } else {
            spentUsd += cost;
          }
        }
        break;
      }
      default:
        target satisfies never;
        panic(`Unhandled model target: ${String(target)}`);
    }
  }
  return Result.ok({
    runs: records,
    plannedRunsPerModel: scenarios.length * options.runs,
    judgeModelId,
    spend:
      maxUsd === null
        ? null
        : {
            maxUsd,
            spentUsd,
            unpricedRuns,
            skippedRuns: planned.length - records.length,
          },
  });
};

const EVAL_MODEL_SUMMARY_SCHEMA = v.object({
  modelId: v.string(),
  runs: v.number(),
  passed: v.number(),
  failed: v.number(),
  errors: v.number(),
  /** Passed over scored runs; null when every run errored. */
  passRate: v.nullable(v.number()),
  inputTokens: v.number(),
  outputTokens: v.number(),
  /** Summed over the model's runs. */
  latencyMs: v.number(),
  /** Estimated, judge calls included; null when it is unknown: the model or
   *  the judge model has no catalog rate, a run that did not end in an error
   *  reported no tokens, a run marked `usageUnknown`, or the file came from
   *  `--rescore`. Any other errored run that reported no tokens adds
   *  nothing. */
  costUsd: v.nullable(v.number()),
});
export type EvalModelSummary = v.InferOutput<typeof EVAL_MODEL_SUMMARY_SCHEMA>;

/**
 * The file `--json` writes. What a run record holds beyond these fields (its
 * judge calls, a provider's per-category token breakdown) stays in the file
 * and is not read back: nothing that reads the file uses it.
 */
export const EVAL_FILE_SCHEMA = v.object({
  eval: v.string(),
  startedAt: v.string(),
  judgeModel: v.optional(v.string()),
  /** A model completed its runs when its summary counts this many, errors
   *  included. Null in a file `--rescore` wrote, which planned none. */
  plannedRunsPerModel: v.nullable(v.number()),
  summary: v.array(EVAL_MODEL_SUMMARY_SCHEMA),
  spend: v.nullable(EVAL_SPEND_SCHEMA),
  runs: v.array(
    v.object({
      modelId: v.string(),
      scenarioId: v.string(),
      repeat: v.number(),
      outcome: v.picklist(Object.values(EVAL_OUTCOME)),
      issues: v.pipe(v.array(v.string()), v.readonly()),
      latencyMs: v.number(),
      usage: v.nullable(
        v.object({
          promptTokens: v.number(),
          completionTokens: v.number(),
          totalTokens: v.number(),
        }),
      ),
      usageUnknown: v.optional(v.literal(true)),
      detail: v.unknown(),
      recordedDetail: v.optional(v.unknown()),
    }),
  ),
});
export type EvalFile = v.InferOutput<typeof EVAL_FILE_SCHEMA>;

type RescoreEvalArgs<
  TModel,
  TScenario extends { id: string },
  TDetail extends JsonValue,
  TFlag extends string,
> = {
  definition: EvalDefinition<TModel, TScenario, TDetail, TFlag>;
  /** The parsed content of a file `--json` wrote for the same eval. */
  recorded: unknown;
  scenarioFilter: string | null;
  log: (line: string) => void;
};

/**
 * Scores the runs of a recorded file again through the eval's `rescore`, so a
 * change to the scoring or to the code under test is measured against runs
 * already paid for. A run that left no detail could not be scored the first
 * time either and is carried over as it was.
 */
export const rescoreEval = async <
  TModel,
  TScenario extends { id: string },
  TDetail extends JsonValue,
  TFlag extends string = never,
>({
  definition,
  recorded,
  scenarioFilter,
  log,
}: RescoreEvalArgs<TModel, TScenario, TDetail, TFlag>): Promise<
  Result<EvalRunRecord<TDetail>[], EvalUsageError>
> => {
  const { rescore } = definition;
  if (rescore === undefined) {
    return Result.err(
      new EvalUsageError({
        message: `${definition.id} does not take --rescore`,
      }),
    );
  }
  const selected = selectScenarios(definition, scenarioFilter);
  if (Result.isError(selected)) {
    return Result.err(selected.error);
  }
  const parsed = v.safeParse(EVAL_FILE_SCHEMA, recorded);
  if (!parsed.success || parsed.output.eval !== definition.id) {
    return Result.err(
      new EvalUsageError({
        message:
          `--rescore takes a file that --json wrote for ${definition.id}; ` +
          "a file an earlier version of the harness wrote is not accepted and the eval must be run again",
      }),
    );
  }
  const records: EvalRunRecord<TDetail>[] = [];
  for (const run of parsed.output.runs) {
    if (
      scenarioFilter !== null &&
      !matchesScenarioFilter(scenarioFilter, run.scenarioId)
    ) {
      continue;
    }
    const scenario = definition.scenarios.find(
      ({ id }) => id === run.scenarioId,
    );
    if (scenario === undefined) {
      return Result.err(
        new EvalUsageError({
          message: `The recorded run names unknown scenario "${run.scenarioId}" for ${definition.id}`,
        }),
      );
    }
    log(
      `rescore · ${run.modelId} · ${run.scenarioId} · run ${String(run.repeat)}`,
    );
    const { modelId, repeat, latencyMs, usage } = run;
    const identity = {
      evalId: definition.id,
      modelId,
      scenarioId: run.scenarioId,
      repeat,
    };
    const detail = toJsonValue(run.detail ?? run.recordedDetail);
    records.push(
      detail === null
        ? {
            ...identity,
            outcome: run.outcome,
            issues: run.issues,
            latencyMs,
            usage,
            detail: null,
          }
        : await scoredRecord(
            identity,
            async () =>
              await rescore({
                scenario,
                recorded: { modelId, repeat, latencyMs, usage, detail },
              }),
            { latencyMs, usage, recordedDetail: detail },
          ),
    );
  }
  if (records.length === 0 && scenarioFilter !== null) {
    return Result.err(
      new EvalUsageError({
        message: `The recorded file holds no run of a scenario matching "${scenarioFilter}" for ${definition.id}`,
      }),
    );
  }
  return Result.ok(records);
};

type ModelRunCounts = Omit<EvalModelSummary, "costUsd">;

const countModelRuns = (
  records: readonly EvalRunRecord<JsonValue>[],
): ModelRunCounts[] =>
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
      latencyMs: modelRecords.reduce(
        (sum, record) => sum + record.latencyMs,
        0,
      ),
    };
  });

export type EvalPricing = {
  priceFor: EvalRunPricer;
  /** Null for an eval that declares no judge. */
  judgeModelId: string | null;
};

const modelCostUsd = (
  modelRecords: readonly EvalRunRecord<JsonValue>[],
  testedPrice: RunPrice | null,
  judgePrice: RunPrice | null | undefined,
): number | null => {
  if (testedPrice === null || judgePrice === null) {
    return null;
  }
  let cost = 0;
  for (const record of modelRecords) {
    for (const part of runCostParts(record, testedPrice, judgePrice)) {
      if (part !== null) {
        cost += part;
      } else if (
        record.outcome !== EVAL_OUTCOME.error ||
        record.usageUnknown === true
      ) {
        return null;
      }
    }
  }
  return cost;
};

export const summarizeEvalRuns = (
  records: readonly EvalRunRecord<JsonValue>[],
  { priceFor, judgeModelId }: EvalPricing,
): EvalModelSummary[] => {
  const judgePrice = judgeModelId === null ? undefined : priceFor(judgeModelId);
  return countModelRuns(records).map((counts) => ({
    ...counts,
    costUsd: modelCostUsd(
      records.filter((record) => record.modelId === counts.modelId),
      priceFor(counts.modelId),
      judgePrice,
    ),
  }));
};

type EvalFileArgs = Omit<EvalFile, "eval" | "judgeModel"> & {
  evalId: string;
  judgeModelId: string | null;
};

export const buildEvalFile = ({
  evalId,
  startedAt,
  judgeModelId,
  plannedRunsPerModel,
  summary,
  spend,
  runs,
}: EvalFileArgs): EvalFile => ({
  eval: evalId,
  startedAt,
  ...(judgeModelId === null ? {} : { judgeModel: judgeModelId }),
  plannedRunsPerModel,
  summary,
  spend,
  runs,
});

const tableCell = (text: string): string =>
  text.replaceAll("|", "\\|").replaceAll(/\r\n|\r|\n/gu, " ");

export const renderEvalReport = <TDetail extends JsonValue>(
  { columns, summarize }: EvalReportShape<TDetail>,
  records: readonly EvalRunRecord<TDetail>[],
  judgeModelId: string | null = null,
): string => {
  const lines: string[] = [];
  for (const summary of countModelRuns(records)) {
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
        ...(judgeModelId === null
          ? []
          : [
              `judge ${judgeModelId} ${String(modelRecords.reduce((sum, record) => sum + (record.judge?.calls.length ?? 0), 0))} calls`,
            ]),
        `tokens ${String(summary.inputTokens)} in / ${String(summary.outputTokens)} out`,
      ].join(", "),
    );
  }
  return lines.join("\n");
};

export const renderEvalSpend = ({
  maxUsd,
  spentUsd,
  unpricedRuns,
  skippedRuns,
}: EvalSpend): string =>
  [
    `spent $${spentUsd.toFixed(4)} of --max-usd ${String(maxUsd)}`,
    ...(unpricedRuns === 0
      ? []
      : [
          `${String(unpricedRuns)} run(s) reported no tokens and are not in that total`,
        ]),
    ...(skippedRuns === 0
      ? []
      : [
          `${unpricedRuns === 0 ? "limit reached" : "stopped at the unpriced run"}, ${String(skippedRuns)} run(s) skipped`,
        ]),
  ].join("; ");

// Every run is a paid request; keep a typo from turning into a bill.
const MAX_RUNS = 20;

export const parseRunCount = (
  given: string | undefined,
  fallback: number,
): Result<number, EvalUsageError> => {
  const runCount = given === undefined ? fallback : Number(given);
  return Number.isSafeInteger(runCount) && runCount >= 1 && runCount <= MAX_RUNS
    ? Result.ok(runCount)
    : Result.err(
        new EvalUsageError({
          message: `--runs takes a whole number from 1 to ${String(MAX_RUNS)}, got "${String(given)}"`,
        }),
      );
};

/** Null when no limit was given. */
export const parseMaxUsd = (
  given: string | undefined,
): Result<number | null, EvalUsageError> => {
  const maxUsd = given === undefined ? null : Number(given);
  return maxUsd === null || (Number.isFinite(maxUsd) && maxUsd > 0)
    ? Result.ok(maxUsd)
    : Result.err(
        new EvalUsageError({
          message: `--max-usd takes a positive number of US dollars, got "${String(given)}"`,
        }),
      );
};

export const parseCommaList = (given: string): string[] =>
  given
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

export type EvalCliOptions<TFlag extends string> = {
  jsonPath: string | null;
} & (
  | ({ type: "run" } & EvalRunOptions<TFlag>)
  | { type: "rescore"; path: string; scenarioFilter: string | null }
);

const SHARED_FLAGS = [
  "models",
  "runs",
  "scenario",
  "json",
  "rescore",
  "max-usd",
] as const;
/** Reserved for every eval, accepted only by one that declares `judge`. */
const JUDGE_MODEL_FLAG = "judge-model";

type EvalCliShape<TFlag extends string> = {
  defaultModels: readonly string[];
  flags?: readonly TFlag[];
  judge?: EvalJudge | undefined;
};

export const parseEvalCliArgs = <TFlag extends string = never>(
  argv: readonly string[],
  { defaultModels, flags = [], judge }: EvalCliShape<TFlag>,
): Result<EvalCliOptions<TFlag>, EvalUsageError> => {
  const taken = flags.filter((flag) =>
    [...SHARED_FLAGS, JUDGE_MODEL_FLAG].some((shared) => shared === flag),
  );
  const judgeFlags = judge === undefined ? [] : [JUDGE_MODEL_FLAG];
  if (taken.length > 0) {
    panic(`An eval cannot redeclare a shared flag: ${taken.join(", ")}`);
  }
  const parsed = Result.try({
    try: () =>
      parseArgs({
        args: [...argv],
        options: Object.fromEntries(
          [...SHARED_FLAGS, ...judgeFlags, ...flags].map((flag) => [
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
  const scenarioFilter = value("scenario") ?? null;
  const jsonPath = value("json") ?? null;
  const rescorePath = value("rescore");
  if (rescorePath !== undefined) {
    const runOnly = ["models", "runs", "max-usd", ...judgeFlags, ...flags];
    const refused = runOnly.filter((flag) => value(flag) !== undefined);
    return refused.length === 0
      ? Result.ok({
          type: "rescore",
          path: rescorePath,
          scenarioFilter,
          jsonPath,
        })
      : Result.err(
          new EvalUsageError({
            message: `--rescore calls no model, so it does not take ${refused.map((flag) => `--${flag}`).join(", ")}`,
          }),
        );
  }
  const models = value("models");
  const runCount = parseRunCount(value("runs"), 1);
  if (Result.isError(runCount)) {
    return Result.err(runCount.error);
  }
  const maxUsd = parseMaxUsd(value("max-usd"));
  if (Result.isError(maxUsd)) {
    return Result.err(maxUsd.error);
  }
  const modelSpecs =
    models === undefined ? defaultModels : parseCommaList(models);
  if (modelSpecs.length === 0) {
    return Result.err(
      new EvalUsageError({ message: "--models needs at least one model id" }),
    );
  }
  return Result.ok({
    type: "run",
    models: modelSpecs,
    runs: runCount.value,
    scenarioFilter,
    maxUsd: maxUsd.value,
    jsonPath,
    judgeModel: value(JUDGE_MODEL_FLAG) ?? null,
    flags: new Map(flags.map((flag) => [flag, value(flag) ?? null])),
  });
};

/**
 * Route library diagnostics to stderr so stdout stays a Markdown report, and
 * print a warning once however many model calls repeat it.
 */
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
  const warned = new Set<string>();
  target.warn = (...data) => {
    const line = format(...data);
    if (warned.has(line)) {
      return;
    }
    warned.add(line);
    stderrConsole.warn(...data);
  };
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

const readRecordedEval = async (
  path: string,
): Promise<Result<unknown, EvalUsageError>> =>
  await Result.tryPromise({
    try: async (): Promise<unknown> => await Bun.file(path).json(),
    catch: (error) =>
      new EvalUsageError({
        message: `--rescore could not read ${path}: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });

/**
 * Resolves once the stream has taken the text, so a caller that exits next
 * does not cut a report that is larger than the pipe buffer.
 */
export const writeAndFlush = async (
  stream: NodeJS.WritableStream,
  text: string,
): Promise<Result<void, EvalUsageError>> =>
  await new Promise((resolve) => {
    // The first settlement wins. A stream reports a failed write to the
    // callback and then emits `error` on the next tick, so the listener
    // outlives the settlement by one macrotask instead of leaving that
    // emission unhandled.
    let settled = false;
    const settle = (error: Error | null | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      setImmediate(() => {
        stream.off("error", settle);
      });
      resolve(
        error === null || error === undefined
          ? Result.ok()
          : Result.err(
              new EvalUsageError({
                message: `Could not write the report: ${error.message}`,
              }),
            ),
      );
    };
    stream.once("error", settle);
    stream.write(text, settle);
  });

/**
 * Entry point of an eval file: parses the command line, runs the eval,
 * prints the Markdown report, and writes the full record when `--json` is
 * given; with `--rescore` it scores a recorded file again and calls no
 * model. Only the report goes to stdout; anything a library logs goes to
 * stderr. Exits non-zero when a run could not be scored or `--max-usd`
 * skipped one, so a run that measured nothing does not read as a result.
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
    const log = (line: string) => {
      process.stderr.write(`${line}\n`);
    };
    switch (options.type) {
      case "run": {
        const output = yield* Result.await(
          runEval({ definition, options, priceFor: usdPriceFor, log }),
        );
        return Result.ok({ options, priceFor: usdPriceFor, ...output });
      }
      case "rescore": {
        const recorded = yield* Result.await(readRecordedEval(options.path));
        const runs = yield* Result.await(
          rescoreEval({
            definition,
            recorded,
            scenarioFilter: options.scenarioFilter,
            log,
          }),
        );
        // A replay calls no model, so it planned no runs and has no cost.
        const priceFor: EvalRunPricer = () => null;
        return Result.ok({
          options,
          priceFor,
          runs,
          plannedRunsPerModel: null,
          judgeModelId: null,
          spend: null,
        });
      }
      default:
        options satisfies never;
        return panic("Unhandled eval mode");
    }
  });
  if (Result.isError(outcome)) {
    process.stderr.write(`${outcome.error.message}\n`);
    process.exitCode = 2;
    return;
  }
  const { options, priceFor, runs, plannedRunsPerModel, judgeModelId, spend } =
    outcome.value;
  const written = await writeAndFlush(
    process.stdout,
    `${renderEvalReport(definition, runs, judgeModelId)}\n${spend === null ? "" : `\n${renderEvalSpend(spend)}\n`}`,
  );
  if (Result.isError(written)) {
    process.stderr.write(`${written.error.message}\n`);
    process.exitCode = 2;
    return;
  }
  const summary = summarizeEvalRuns(runs, { priceFor, judgeModelId });
  if (options.jsonPath !== null) {
    await Bun.write(
      options.jsonPath,
      JSON.stringify(
        buildEvalFile({
          evalId: definition.id,
          startedAt,
          judgeModelId,
          plannedRunsPerModel,
          summary,
          spend,
          runs,
        }),
        null,
        2,
      ),
    );
  }
  if (
    summary.some((model) => model.errors > 0) ||
    (spend !== null && spend.skippedRuns > 0)
  ) {
    process.exitCode = 1;
  }
};
