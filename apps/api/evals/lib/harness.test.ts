import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";

import {
  EVAL_OUTCOME,
  EvalUsageError,
  parseEvalCliArgs,
  redirectEvalConsole,
  renderEvalReport,
  renderEvalSpend,
  rescoreEval,
  runEval,
  summarizeEvalRuns,
  writeAndFlush,
} from "./harness";
import type {
  EvalColumn,
  EvalDefinition,
  EvalJudge,
  EvalRunPricer,
} from "./harness";
import { JUDGE_VERDICT, JudgeError } from "./judge";

type Detail = { words: number };

const definition: EvalDefinition<string, { id: string }, Detail> = {
  id: "fixture",
  defaultModels: ["model-a"],
  scenarios: [{ id: "passes" }, { id: "fails" }, { id: "throws" }],
  resolveModels: (specs) =>
    specs.map((id) =>
      id === "unknown"
        ? { type: "resolution-error", id, message: "no such model" }
        : { type: "resolved", id, model: id.toUpperCase() },
    ),
  run: async ({ model, scenario }) => {
    if (scenario.id === "throws") {
      return panic(`${model} crashed`);
    }
    const passed = scenario.id === "passes";
    return await Promise.resolve({
      outcome: passed ? EVAL_OUTCOME.pass : EVAL_OUTCOME.fail,
      issues: passed ? [] : ["wrong | answer\r\nsecond line"],
      latencyMs: 7,
      usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
      detail: { words: 3 },
    });
  },
  columns: [
    { header: "words", align: "right", cell: ({ words }) => String(words) },
  ],
  summarize: (details) => `details ${String(details.length)}`,
};

/** One dollar a run; `unpriced` stands for a model with no known rate. */
const priceFor: EvalRunPricer = (modelId) =>
  modelId === "unpriced" ? null : () => 1;

type RunOptions = {
  models?: string[];
  runs?: number;
  scenarioFilter?: string;
  maxUsd?: number;
};

const runWithSpend = async (options: RunOptions = {}) =>
  await runEval({
    definition,
    options: {
      models: ["model-a"],
      runs: 1,
      scenarioFilter: null,
      judgeModel: null,
      maxUsd: null,
      flags: new Map<never, string | null>(),
      ...options,
    },
    priceFor,
    log: () => {},
  });

const run = async (options: RunOptions = {}) =>
  (await runWithSpend(options)).map(({ runs }) => runs);

describe("runEval", () => {
  test("records one run per model, scenario and repeat", async () => {
    const records = (await run({ runs: 2 })).unwrap();

    expect(
      records.map(({ scenarioId, repeat, outcome }) => [
        scenarioId,
        repeat,
        outcome,
      ]),
    ).toEqual([
      ["passes", 1, "pass"],
      ["passes", 2, "pass"],
      ["fails", 1, "fail"],
      ["fails", 2, "fail"],
      ["throws", 1, "error"],
      ["throws", 2, "error"],
    ]);
    expect(records.at(0)).toMatchObject({
      evalId: "fixture",
      modelId: "model-a",
      detail: { words: 3 },
    });
  });

  test("a run that throws becomes an error record and later runs continue", async () => {
    const records = (await run({ models: ["model-a", "model-b"] })).unwrap();

    expect(records).toHaveLength(6);
    expect(records.at(2)).toMatchObject({
      outcome: "error",
      issues: ["MODEL-A crashed"],
      detail: null,
    });
    expect(records.at(3)).toMatchObject({
      modelId: "model-b",
      outcome: "pass",
    });
  });

  test("a model that does not resolve errors every scenario without running it", async () => {
    const records = (await run({ models: ["unknown"] })).unwrap();

    expect(records.map((record) => record.outcome)).toEqual([
      "error",
      "error",
      "error",
    ]);
    expect(records.at(0)?.issues).toEqual(["no such model"]);
  });

  test("an unknown scenario is a usage error naming the known ones", async () => {
    const result = await run({ scenarioFilter: "nope" });

    expect(result.isErr() && result.error.message).toContain(
      "known: passes, fails, throws",
    );
  });

  test.each([
    { scenarioFilter: "*s", expected: ["passes", "fails", "throws"] },
    { scenarioFilter: "*a*s", expected: ["passes", "fails"] },
    { scenarioFilter: "pass*", expected: ["passes"] },
    { scenarioFilter: "f*l*", expected: ["fails"] },
    { scenarioFilter: "fails", expected: ["fails"] },
  ])("selects the scenarios in %j", async ({ scenarioFilter, expected }) => {
    const records = (await run({ scenarioFilter })).unwrap();
    expect(records.map((record) => record.scenarioId)).toEqual([...expected]);
  });

  test.each(["fail", "*x", "ss*ss", "passes*passes"])(
    "the scenario filter %j selects nothing",
    async (scenarioFilter) => {
      expect((await run({ scenarioFilter })).isErr()).toBe(true);
    },
  );

  test("hands an eval the values of the flags it declares", async () => {
    const seen: (string | null | undefined)[] = [];
    await runEval({
      definition: {
        id: "flagged",
        defaultModels: [],
        scenarios: [{ id: "passes" }],
        resolveModels: (specs) =>
          specs.map((id) => ({ type: "resolved", id, model: id })),
        columns: [],
        flags: ["out-dir"],
        run: async ({ flags }) => {
          seen.push(flags.get("out-dir"));
          return await Promise.resolve({
            outcome: EVAL_OUTCOME.pass,
            issues: [],
            latencyMs: 0,
            usage: null,
            detail: null,
          });
        },
      },
      options: {
        models: ["model-a"],
        runs: 1,
        scenarioFilter: null,
        judgeModel: null,
        maxUsd: null,
        flags: new Map([["out-dir", "/tmp/out"]]),
      },
      priceFor,
      log: () => {},
    });

    expect(seen).toEqual(["/tmp/out"]);
  });

  test("a flag value the eval rejects is a usage error and nothing runs", async () => {
    let ran = 0;
    const result = await runEval({
      definition: {
        ...definition,
        checkFlags: () =>
          Result.err(new EvalUsageError({ message: "bad flag value" })),
        run: async (args) => {
          ran += 1;
          return await definition.run(args);
        },
      },
      options: {
        models: ["model-a"],
        runs: 2,
        scenarioFilter: null,
        judgeModel: null,
        maxUsd: null,
        flags: new Map<never, string | null>(),
      },
      priceFor,
      log: () => {},
    });

    expect(result.isErr() && result.error.message).toBe("bad flag value");
    expect(ran).toBe(0);
  });
});

const JUDGE_USAGE = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };

const fakeJudge: EvalJudge = {
  defaultModel: "judge-default",
  bind: (spec) =>
    spec === "unknown"
      ? Result.err(
          new EvalUsageError({ message: `--judge-model "${spec}" is unknown` }),
        )
      : Result.ok({
          modelId: spec,
          ask: async (_criterionId, text) =>
            await Promise.resolve(
              text === "unreadable"
                ? Result.err(
                    new JudgeError({
                      message: "the judge call failed",
                      usage: JUDGE_USAGE,
                    }),
                  )
                : Result.ok({
                    verdict: text.endsWith("?")
                      ? JUDGE_VERDICT.yes
                      : JUDGE_VERDICT.no,
                    rationale: `read "${text}"`,
                    usage: JUDGE_USAGE,
                    latencyMs: 5,
                  }),
            ),
        }),
};

const judgedDefinition: EvalDefinition<
  string,
  { id: string; texts: readonly string[] },
  null
> = {
  id: "judged",
  defaultModels: ["model-a"],
  scenarios: [
    { id: "asks", texts: ["Which law?", "English law."] },
    { id: "unreadable", texts: ["unreadable"] },
    { id: "throws", texts: ["Which law?", "crash"] },
  ],
  resolveModels: (specs) =>
    specs.map((id) => ({ type: "resolved", id, model: id })),
  judge: fakeJudge,
  run: async ({ scenario, judge }) => {
    const issues: string[] = [];
    for (const text of scenario.texts) {
      if (text === "crash") {
        return panic("crashed after asking");
      }
      const answer = await judge("asks-for-governing-law", text);
      if (answer.isErr()) {
        issues.push(`judge: ${answer.error.message}`);
      }
    }
    return {
      outcome: issues.length === 0 ? EVAL_OUTCOME.pass : EVAL_OUTCOME.error,
      issues,
      latencyMs: 7,
      usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
      detail: null,
    };
  },
  columns: [],
};

const runJudged = async (judgeModel: string | null = null) =>
  await runEval({
    definition: judgedDefinition,
    options: {
      models: ["model-a"],
      runs: 1,
      scenarioFilter: null,
      judgeModel,
      maxUsd: null,
      flags: new Map<never, string | null>(),
    },
    priceFor,
    log: () => {},
  });

describe("an eval that declares a judge", () => {
  test("records every judge call of a run and sums the judge's tokens apart from the model's", async () => {
    const { runs, judgeModelId } = (await runJudged()).unwrap();

    expect(judgeModelId).toBe("judge-default");
    expect(runs.at(0)).toMatchObject({
      scenarioId: "asks",
      usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
      judge: {
        calls: [
          {
            type: "answered",
            criterionId: "asks-for-governing-law",
            verdict: "yes",
            rationale: 'read "Which law?"',
            latencyMs: 5,
          },
          {
            type: "answered",
            criterionId: "asks-for-governing-law",
            verdict: "no",
            rationale: 'read "English law."',
            latencyMs: 5,
          },
        ],
        usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24 },
      },
    });
  });

  test("a judge call that fails is recorded as failed, with its tokens and no verdict", async () => {
    const { runs } = (await runJudged()).unwrap();

    expect(runs.at(1)).toMatchObject({
      outcome: "error",
      issues: ["judge: the judge call failed"],
      judge: {
        calls: [
          {
            type: "failed",
            criterionId: "asks-for-governing-law",
            message: "the judge call failed",
          },
        ],
        usage: JUDGE_USAGE,
      },
    });
    expect(runs.at(1)?.judge?.calls.at(0)).not.toHaveProperty("verdict");
  });

  test("a run that throws keeps the judge calls it made first", async () => {
    const { runs } = (await runJudged()).unwrap();

    expect(runs.at(2)).toMatchObject({
      outcome: "error",
      issues: ["crashed after asking"],
    });
    expect(runs.at(2)?.judge?.calls).toHaveLength(1);
  });

  test("--judge-model replaces the default judge model", async () => {
    const { judgeModelId } = (await runJudged("judge-other")).unwrap();

    expect(judgeModelId).toBe("judge-other");
  });

  test("a judge model that does not resolve is a usage error and nothing runs", async () => {
    let resolved = 0;
    const result = await runEval({
      definition: {
        ...judgedDefinition,
        resolveModels: (specs) => {
          resolved += 1;
          return specs.map((id) => ({ type: "resolved", id, model: id }));
        },
      },
      options: {
        models: ["model-a"],
        runs: 1,
        scenarioFilter: null,
        judgeModel: "unknown",
        maxUsd: null,
        flags: new Map<never, string | null>(),
      },
      priceFor,
      log: () => {},
    });

    expect(result.isErr() && result.error.message).toBe(
      '--judge-model "unknown" is unknown',
    );
    expect(resolved).toBe(0);
  });

  test("the summary line names the judge model and counts its calls", async () => {
    const { runs, judgeModelId } = (await runJudged()).unwrap();

    expect(renderEvalReport(judgedDefinition, runs, judgeModelId)).toEndWith(
      "passed 1/3, errors 2, judge judge-default 4 calls, tokens 200 in / 20 out",
    );
  });

  test("an eval that declares none records no judge", async () => {
    const result = (
      await runEval({
        definition,
        options: {
          models: ["model-a"],
          runs: 1,
          scenarioFilter: null,
          judgeModel: null,
          maxUsd: null,
          flags: new Map<never, string | null>(),
        },
        priceFor,
        log: () => {},
      })
    ).unwrap();

    expect(result.judgeModelId).toBeNull();
    for (const record of result.runs) {
      expect(record).not.toHaveProperty("judge");
    }
    expect(renderEvalReport(definition, result.runs)).not.toContain("judge");
  });

  test("an eval that asks the judge without declaring it errors the run", async () => {
    const result = (
      await runEval({
        definition: {
          ...definition,
          scenarios: [{ id: "passes" }],
          run: async (args) => {
            await args.judge("asks-for-governing-law", "Which law?");
            return await definition.run(args);
          },
        },
        options: {
          models: ["model-a"],
          runs: 1,
          scenarioFilter: null,
          judgeModel: null,
          maxUsd: null,
          flags: new Map<never, string | null>(),
        },
        priceFor,
        log: () => {},
      })
    ).unwrap();

    expect(result.runs.at(0)).toMatchObject({
      outcome: "error",
      issues: ["fixture asks the judge without declaring `judge`"],
    });
  });
});

describe("runEval with a spending limit", () => {
  test("reports no spend without a limit", async () => {
    expect((await runWithSpend()).unwrap().spend).toBeNull();
  });

  test("stops before the next run once the limit is reached and counts the skipped runs", async () => {
    const { runs, spend } = (
      await runWithSpend({ runs: 2, maxUsd: 2 })
    ).unwrap();

    expect(runs.map(({ scenarioId, repeat }) => [scenarioId, repeat])).toEqual([
      ["passes", 1],
      ["passes", 2],
    ]);
    expect(spend).toEqual({
      maxUsd: 2,
      spentUsd: 2,
      unpricedRuns: 0,
      skippedRuns: 4,
    });
  });

  test("no run starts after one that reported no tokens, whose cost is unknown", async () => {
    const { runs, spend } = (
      await runWithSpend({ models: ["model-a", "model-b"], maxUsd: 10 })
    ).unwrap();

    expect(runs.map(({ scenarioId }) => scenarioId)).toEqual([
      "passes",
      "fails",
      "throws",
    ]);
    expect(spend).toEqual({
      maxUsd: 10,
      spentUsd: 2,
      unpricedRuns: 1,
      skippedRuns: 3,
    });
  });

  test("a model with no known rate is a usage error under a limit only", async () => {
    const limited = await runWithSpend({ models: ["unpriced"], maxUsd: 1 });

    expect(limited.isErr() && limited.error.message).toContain(
      "--max-usd cannot price unpriced",
    );
    expect((await run({ models: ["unpriced"] })).unwrap()).toHaveLength(3);
  });

  test("a model that does not resolve costs nothing and is not refused", async () => {
    const { spend } = (
      await runWithSpend({ models: ["unknown"], maxUsd: 1 })
    ).unwrap();

    expect(spend).toMatchObject({ spentUsd: 0, unpricedRuns: 0 });
  });
});

describe("renderEvalSpend", () => {
  test("names the total alone when every run was priced and none skipped", () => {
    expect(
      renderEvalSpend({
        maxUsd: 5,
        spentUsd: 0.12345,
        unpricedRuns: 0,
        skippedRuns: 0,
      }),
    ).toBe("spent $0.1235 of --max-usd 5");
  });

  test("names the runs the limit skipped", () => {
    expect(
      renderEvalSpend({
        maxUsd: 1,
        spentUsd: 1.2,
        unpricedRuns: 0,
        skippedRuns: 7,
      }),
    ).toBe("spent $1.2000 of --max-usd 1; limit reached, 7 run(s) skipped");
  });

  test("names an unpriced run and the runs skipped after it", () => {
    expect(
      renderEvalSpend({
        maxUsd: 1,
        spentUsd: 0.2,
        unpricedRuns: 1,
        skippedRuns: 7,
      }),
    ).toBe(
      "spent $0.2000 of --max-usd 1; 1 run(s) reported no tokens and are not in that total; stopped at the unpriced run, 7 run(s) skipped",
    );
  });
});

describe("runEval with a spending limit and a judge", () => {
  // The tested model costs a dollar a run; the judge a cent a prompt token.
  const judgedPriceFor: EvalRunPricer = (modelId) => {
    if (modelId === "judge-unpriced") {
      return null;
    }
    if (modelId.startsWith("judge")) {
      return ({ promptTokens }) => promptTokens / 100;
    }
    return () => 1;
  };

  const runJudgedWithSpend = async (judgeModel: string | null) =>
    await runEval({
      definition: judgedDefinition,
      options: {
        models: ["model-a"],
        runs: 2,
        scenarioFilter: "asks",
        judgeModel,
        maxUsd: 100,
        flags: new Map<never, string | null>(),
      },
      priceFor: judgedPriceFor,
      log: () => {},
    });

  test("a run's cost includes its judge calls at the judge model's rate", async () => {
    const { spend } = (await runJudgedWithSpend(null)).unwrap();

    // Each run: $1 for the model, plus 20 judge prompt tokens at $0.01.
    expect(spend).toEqual({
      maxUsd: 100,
      spentUsd: 2.4,
      unpricedRuns: 0,
      skippedRuns: 0,
    });
  });

  test("a judge model with no known rate is a usage error under a limit", async () => {
    const result = await runJudgedWithSpend("judge-unpriced");

    expect(result.isErr() && result.error.message).toContain(
      "--max-usd cannot price judge-unpriced",
    );
  });
});

describe("rescoreEval", () => {
  const rescoring: EvalDefinition<string, { id: string }, Detail> = {
    ...definition,
    rescore: async ({ scenario, recorded: { detail, latencyMs, usage } }) => {
      if (scenario.id === "throws") {
        return panic("replay crashed");
      }
      const words = typeof detail === "number" ? detail : 0;
      return await Promise.resolve({
        outcome: words > 2 ? EVAL_OUTCOME.pass : EVAL_OUTCOME.fail,
        issues: [],
        latencyMs,
        usage,
        detail: { words },
      });
    },
  };

  const recordedRun = (scenarioId: string, detail: unknown) => ({
    evalId: "fixture",
    modelId: "model-a",
    scenarioId,
    repeat: 1,
    outcome: "fail",
    issues: ["old issue"],
    latencyMs: 9,
    usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
    detail,
  });

  const rescore = async (
    recorded: unknown,
    scenarioFilter: string | null = null,
    target = rescoring,
  ) =>
    await rescoreEval({
      definition: target,
      recorded,
      scenarioFilter,
      log: () => {},
    });

  test("scores each recorded run again and keeps what the run measured", async () => {
    const records = (
      await rescore({
        eval: "fixture",
        runs: [recordedRun("passes", 3), recordedRun("fails", 1)],
      })
    ).unwrap();

    expect(records).toEqual([
      {
        evalId: "fixture",
        modelId: "model-a",
        scenarioId: "passes",
        repeat: 1,
        outcome: "pass",
        issues: [],
        latencyMs: 9,
        usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
        detail: { words: 3 },
      },
      expect.objectContaining({ scenarioId: "fails", outcome: "fail" }),
    ]);
  });

  test("carries over a run that left nothing to score, and records a crashed replay as an error", async () => {
    const records = (
      await rescore({
        eval: "fixture",
        runs: [
          { ...recordedRun("passes", null), outcome: "error" },
          recordedRun("throws", 3),
        ],
      })
    ).unwrap();

    expect(records).toMatchObject([
      { outcome: "error", issues: ["old issue"], detail: null },
      { outcome: "error", issues: ["replay crashed"], detail: null },
    ]);
  });

  test("the scenario filter narrows the recorded runs", async () => {
    const records = (
      await rescore(
        {
          eval: "fixture",
          runs: [recordedRun("passes", 3), recordedRun("fails", 1)],
        },
        "f*",
      )
    ).unwrap();

    expect(records.map((record) => record.scenarioId)).toEqual(["fails"]);
  });

  test("the filter is applied before a recorded scenario the eval no longer has is rejected", async () => {
    const recorded = {
      eval: "fixture",
      runs: [recordedRun("gone", 3), recordedRun("passes", 3)],
    };

    const filtered = (await rescore(recorded, "passes")).unwrap();
    const unfiltered = await rescore(recorded);
    const matching = await rescore(recorded, "*o*");

    expect(filtered.map((record) => record.scenarioId)).toEqual(["passes"]);
    expect(unfiltered.isErr() && unfiltered.error.message).toContain(
      'unknown scenario "gone"',
    );
    expect(matching.isErr() && matching.error.message).toContain(
      'unknown scenario "gone"',
    );
  });

  test("a filter that selects no recorded run is an error naming it", async () => {
    const result = await rescore(
      { eval: "fixture", runs: [recordedRun("passes", 3)] },
      "fails",
    );

    expect(result.isErr() && result.error.message).toContain('"fails"');
  });

  test("a failed replay keeps the recorded measurements and detail, and a saved file is replayed again", async () => {
    const [failed] = (
      await rescore({ eval: "fixture", runs: [recordedRun("throws", 3)] })
    ).unwrap();

    expect(failed).toMatchObject({
      outcome: "error",
      issues: ["replay crashed"],
      latencyMs: 9,
      usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
      detail: null,
      recordedDetail: 3,
    });

    const fixed = (
      await rescore(
        { eval: "fixture", runs: [structuredClone(failed)] },
        null,
        {
          ...rescoring,
          rescore: async ({ recorded }) =>
            await Promise.resolve({
              outcome: EVAL_OUTCOME.pass,
              issues: [],
              latencyMs: recorded.latencyMs,
              usage: recorded.usage,
              detail: { words: Number(recorded.detail) },
            }),
        },
      )
    ).unwrap();

    expect(fixed).toMatchObject([
      { outcome: "pass", latencyMs: 9, detail: { words: 3 } },
    ]);
    expect(fixed.at(0)).not.toHaveProperty("recordedDetail");
  });

  test.each([
    {
      name: "a file another eval wrote",
      recorded: { eval: "other", runs: [] },
      target: rescoring,
      message: "--json wrote for fixture",
    },
    {
      name: "a file written before the eval moved onto the harness",
      recorded: { runs: [{ taskId: "passes" }] },
      target: rescoring,
      message: "written before the eval moved onto the shared harness",
    },
    {
      name: "a run of a scenario the eval no longer has",
      recorded: { eval: "fixture", runs: [recordedRun("gone", 3)] },
      target: rescoring,
      message: 'unknown scenario "gone"',
    },
    {
      name: "an eval that defines no rescore",
      recorded: { eval: "fixture", runs: [] },
      target: definition,
      message: "does not take --rescore",
    },
  ])("refuses $name", async ({ recorded, target, message }) => {
    const result = await rescore(recorded, null, target);

    expect(result.isErr() && result.error.message).toContain(message);
  });
});

test("a run detail that JSON cannot hold is a type error", () => {
  // @ts-expect-error A function in the detail would be dropped from the saved record.
  const columns: EvalColumn<{ score: () => number }>[] = [];

  expect(columns).toEqual([]);
});

test("redirects console.write diagnostics with string and binary chunks", async () => {
  const output = new PassThrough();
  output.setEncoding("utf-8");
  const target = { ...console };
  redirectEvalConsole(target, output);

  target.log("log");
  const bytes = new TextEncoder().encode("_binary_");
  expect(
    await target.write(
      "✓ ",
      bytes.subarray(1, -1),
      new Uint8Array([10]).buffer,
    ),
  ).toBe(11);
  expect(output.read()).toBe("log\n✓ binary\n");
});

test("prints a repeated warning once", () => {
  const output = new PassThrough();
  output.setEncoding("utf-8");
  const target = { ...console };
  redirectEvalConsole(target, output);

  target.warn("tool sent with strict: false", { tool: "a" });
  target.warn("tool sent with strict: false", { tool: "a" });
  target.warn("tool sent with strict: false", { tool: "b" });

  expect(output.read()).toBe(
    "tool sent with strict: false { tool: 'a' }\ntool sent with strict: false { tool: 'b' }\n",
  );
});

describe("summarizeEvalRuns", () => {
  test("counts outcomes per model and leaves errors out of the pass rate", async () => {
    const records = (await run({ models: ["model-a", "unknown"] })).unwrap();

    expect(summarizeEvalRuns(records)).toEqual([
      {
        modelId: "model-a",
        runs: 3,
        passed: 1,
        failed: 1,
        errors: 1,
        passRate: 0.5,
        inputTokens: 200,
        outputTokens: 20,
      },
      {
        modelId: "unknown",
        runs: 3,
        passed: 0,
        failed: 0,
        errors: 3,
        passRate: null,
        inputTokens: 0,
        outputTokens: 0,
      },
    ]);
  });
});

describe("renderEvalReport", () => {
  test("renders a table per model with the eval's own columns and summary", async () => {
    const records = (await run()).unwrap();

    expect(renderEvalReport(definition, records)).toBe(
      [
        "",
        "### model-a",
        "",
        "| scenario | run | outcome | words | issues | ms |",
        "| --- | ---: | --- | ---: | --- | ---: |",
        "| passes | 1 | pass | 3 | - | 7 |",
        String.raw`| fails | 1 | fail | 3 | wrong \| answer second line | 7 |`,
        `| throws | 1 | error | - | MODEL-A crashed | ${String(records.at(2)?.latencyMs)} |`,
        "",
        "passed 1/3, errors 1, details 2, tokens 200 in / 20 out",
      ].join("\n"),
    );
  });
});

describe("parseEvalCliArgs", () => {
  test("defaults to the eval's models and one run", () => {
    expect(
      parseEvalCliArgs([], { defaultModels: ["model-a"] }).unwrap(),
    ).toEqual({
      type: "run",
      models: ["model-a"],
      runs: 1,
      scenarioFilter: null,
      maxUsd: null,
      jsonPath: null,
      judgeModel: null,
      flags: new Map<never, string | null>(),
    });
  });

  test("reads every flag", () => {
    expect(
      parseEvalCliArgs(
        [
          "--models",
          "a, openrouter::b/c",
          "--runs",
          "3",
          "--scenario",
          "fails",
          "--json",
          "/tmp/out.json",
          "--max-usd",
          "1.5",
        ],
        { defaultModels: ["model-a"] },
      ).unwrap(),
    ).toEqual({
      type: "run",
      models: ["a", "openrouter::b/c"],
      runs: 3,
      scenarioFilter: "fails",
      maxUsd: 1.5,
      jsonPath: "/tmp/out.json",
      judgeModel: null,
      flags: new Map<never, string | null>(),
    });
  });

  test("reads a flag the eval declares and leaves an omitted one null", () => {
    expect(
      parseEvalCliArgs(["--out-dir", "/tmp/out"], {
        defaultModels: ["model-a"],
        flags: ["out-dir", "variant"],
      }).unwrap(),
    ).toMatchObject({
      flags: new Map([
        ["out-dir", "/tmp/out"],
        ["variant", null],
      ]),
    });
  });

  test("--rescore names a recorded file and needs no model", () => {
    expect(
      parseEvalCliArgs(["--rescore", "/tmp/in.json", "--scenario", "fails"], {
        defaultModels: [],
      }).unwrap(),
    ).toEqual({
      type: "rescore",
      path: "/tmp/in.json",
      scenarioFilter: "fails",
      jsonPath: null,
    });
  });

  test.each(["--models", "--runs", "--max-usd", "--out-dir"])(
    "--rescore refuses %s, which only a model run reads",
    (flag) => {
      const result = parseEvalCliArgs(
        ["--rescore", "/tmp/in.json", flag, "2"],
        {
          defaultModels: ["model-a"],
          flags: ["out-dir"],
        },
      );

      expect(result.isErr() && result.error.message).toContain(flag);
    },
  );

  test("an eval with no default models needs --models", () => {
    expect(parseEvalCliArgs([], { defaultModels: [] }).isErr()).toBe(true);
  });

  test("--judge-model is read for an eval that declares a judge", () => {
    expect(
      parseEvalCliArgs(["--judge-model", "judge-other"], {
        defaultModels: ["model-a"],
        judge: fakeJudge,
      }).unwrap(),
    ).toMatchObject({ type: "run", judgeModel: "judge-other" });
  });

  test("--judge-model is refused for an eval that declares no judge", () => {
    expect(
      parseEvalCliArgs(["--judge-model", "judge-other"], {
        defaultModels: ["model-a"],
      }).isErr(),
    ).toBe(true);
  });

  test("--rescore asks no judge, so it does not take --judge-model", () => {
    const result = parseEvalCliArgs(
      ["--rescore", "/tmp/in.json", "--judge-model", "judge-other"],
      { defaultModels: ["model-a"], judge: fakeJudge },
    );

    expect(result.isErr() && result.error.message).toContain("--judge-model");
  });

  test("an eval cannot declare --judge-model as a flag of its own", () => {
    expect(() =>
      parseEvalCliArgs([], {
        defaultModels: ["model-a"],
        flags: ["judge-model"],
      }),
    ).toThrow("judge-model");
  });

  test("an eval cannot redeclare a shared flag", () => {
    expect(() =>
      parseEvalCliArgs([], { defaultModels: ["model-a"], flags: ["runs"] }),
    ).toThrow("shared flag");
  });

  test.each([
    [["--runs", "0"]],
    [["--runs", "21"]],
    [["--runs", "two"]],
    [["--max-usd", "0"]],
    [["--max-usd", "-1"]],
    [["--max-usd", "five"]],
    [["--models", " , "]],
    [["--task", "fails"]],
    [["--out-dir", "/tmp/out"]],
  ])("rejects %j", (argv) => {
    expect(parseEvalCliArgs(argv, { defaultModels: ["model-a"] }).isErr()).toBe(
      true,
    );
  });
});

describe("writeAndFlush", () => {
  test("resolves only after the stream has taken the whole text", async () => {
    const taken: string[] = [];
    const slow = new Writable({
      highWaterMark: 1,
      write: (chunk, _encoding, done) => {
        queueMicrotask(() => {
          taken.push(String(chunk));
          done();
        });
      },
    });
    const report = "x".repeat(4096);

    const written = await writeAndFlush(slow, report);

    expect(written.isOk()).toBe(true);
    expect(taken.join("")).toBe(report);
  });

  test("a write the stream refuses settles with the error and the later error event is handled", async () => {
    const broken = new Writable({
      write: (_chunk, _encoding, done) => {
        done(new Error("pipe closed"));
      },
    });

    const written = await writeAndFlush(broken, "report");
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(written.isErr() && written.error.message).toContain("pipe closed");
    expect(broken.listenerCount("error")).toBe(0);
  });

  test("an error emitted before the callback settles the same promise", async () => {
    const stalled = new Writable({ write: () => {} });
    const pending = writeAndFlush(stalled, "report");
    stalled.emit("error", new Error("pipe closed early"));

    const written = await pending;

    expect(written.isErr() && written.error.message).toContain(
      "pipe closed early",
    );
  });
});
