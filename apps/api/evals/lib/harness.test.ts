import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import {
  EVAL_OUTCOME,
  EvalUsageError,
  parseEvalCliArgs,
  redirectEvalConsole,
  renderEvalReport,
  runEval,
  summarizeEvalRuns,
} from "./harness";
import type { EvalColumn, EvalDefinition } from "./harness";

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

const run = async (
  options: { models?: string[]; runs?: number; scenarioFilter?: string } = {},
) =>
  await runEval({
    definition,
    options: {
      models: ["model-a"],
      runs: 1,
      scenarioFilter: null,
      flags: new Map<never, string | null>(),
      ...options,
    },
    log: () => {},
  });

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
        flags: new Map([["out-dir", "/tmp/out"]]),
      },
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
        flags: new Map<never, string | null>(),
      },
      log: () => {},
    });

    expect(result.isErr() && result.error.message).toBe("bad flag value");
    expect(ran).toBe(0);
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
      models: ["model-a"],
      runs: 1,
      scenarioFilter: null,
      jsonPath: null,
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
        ],
        { defaultModels: ["model-a"] },
      ).unwrap(),
    ).toEqual({
      models: ["a", "openrouter::b/c"],
      runs: 3,
      scenarioFilter: "fails",
      jsonPath: "/tmp/out.json",
      flags: new Map<never, string | null>(),
    });
  });

  test("reads a flag the eval declares and leaves an omitted one null", () => {
    const parse = (argv: readonly string[]) =>
      parseEvalCliArgs(argv, {
        defaultModels: ["model-a"],
        flags: ["out-dir", "variant"],
      }).unwrap().flags;

    expect(parse(["--out-dir", "/tmp/out"])).toEqual(
      new Map([
        ["out-dir", "/tmp/out"],
        ["variant", null],
      ]),
    );
  });

  test("an eval with no default models needs --models", () => {
    expect(parseEvalCliArgs([], { defaultModels: [] }).isErr()).toBe(true);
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
    [["--models", " , "]],
    [["--task", "fails"]],
    [["--out-dir", "/tmp/out"]],
  ])("rejects %j", (argv) => {
    expect(parseEvalCliArgs(argv, { defaultModels: ["model-a"] }).isErr()).toBe(
      true,
    );
  });
});
