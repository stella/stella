import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { CSV_PARSE_STATUS, parseCSV } from "@stll/spreadsheet/csv";

import { EvalVersionError } from "./eval-version";
import { buildEvalFile, EvalUsageError } from "./harness";
import type { EvalModelSummary } from "./harness";
import { DEFAULT_JUDGE_MODEL } from "./judge-model";
import { parseSuiteArgs, RESULTS_REPO_PATH, runSuite } from "./suite";
import type {
  SuiteDeps,
  SuiteEvalOutcome,
  SuiteEvalRun,
  WorkingCopy,
} from "./suite";
import { SUITE_EVAL_IDS, SUITE_EVAL_TYPE, SUITE_EVALS } from "./suite-evals";
import { RESULT_COLUMNS } from "./suite-results";

const HEADER = `${RESULT_COLUMNS.join(",")}\n`;
const COMMIT = "45a2d1e60c3fb039bab26aca6e2a3e2cbbe6462e";
const RUNS_PER_MODEL = 6;

const summaryOf = (
  modelId: string,
  counts: Partial<EvalModelSummary> = {},
): EvalModelSummary => ({
  modelId,
  runs: RUNS_PER_MODEL,
  passed: 5,
  failed: 1,
  errors: 0,
  passRate: 5 / 6,
  inputTokens: 9000,
  outputTokens: 1200,
  latencyMs: 12_000,
  costUsd: 0.25,
  ...counts,
});

const flagValue = (flags: readonly string[], name: string): string | null => {
  const at = flags.indexOf(name);
  return at === -1 ? null : (flags.at(at + 1) ?? null);
};

/** The file a finished eval writes for the models and limit it was given. */
const finished = (
  { evalId, flags }: SuiteEvalRun,
  summarize: (modelId: string) => EvalModelSummary | null = summaryOf,
  unpricedRuns = 0,
): SuiteEvalOutcome => {
  const maxUsd = flagValue(flags, "--max-usd");
  const summary = (flagValue(flags, "--models") ?? "")
    .split(",")
    .flatMap((modelId) => summarize(modelId) ?? []);
  return {
    type: "wrote-file",
    content: buildEvalFile({
      evalId,
      startedAt: "2026-12-08T14:31:07.000Z",
      judgeModelId:
        SUITE_EVALS[evalId].type === SUITE_EVAL_TYPE.judged
          ? flagValue(flags, "--judge-model")
          : null,
      plannedRunsPerModel: RUNS_PER_MODEL,
      summary,
      spend:
        maxUsd === null
          ? null
          : {
              maxUsd: Number(maxUsd),
              spentUsd: summary.reduce(
                (sum, { costUsd }) => sum + (costUsd ?? 0),
                0,
              ),
              unpricedRuns,
              skippedRuns: 0,
            },
      runs: [],
    }),
  };
};

type Fakes = {
  /** One answer per reading of the working copy; the last one repeats. */
  workingCopies?: Result<WorkingCopy, EvalUsageError>[];
  results?: string | null;
  runEval?: (run: SuiteEvalRun) => SuiteEvalOutcome;
  evalVersion?: SuiteDeps["evalVersion"];
};

const CLEAN: WorkingCopy = { commit: COMMIT, changedFiles: [] };

const suite = async (argv: string[], fakes: Fakes = {}) => {
  const workingCopies = [...(fakes.workingCopies ?? [Result.ok(CLEAN)])];
  let results = fakes.results === undefined ? HEADER : fakes.results;
  const started: SuiteEvalRun[] = [];
  const log: string[] = [];
  let report = "";
  const deps: SuiteDeps = {
    now: () => new Date("2026-12-08T14:30:00.000Z"),
    readWorkingCopy: async () =>
      await Promise.resolve(
        (workingCopies.length > 1 ? workingCopies.shift() : workingCopies[0]) ??
          panic("no working copy answer left"),
      ),
    readResults: () => results,
    appendResults: (text) => {
      results = `${results ?? ""}${text}`;
    },
    evalVersion:
      fakes.evalVersion ?? ((evalId) => Result.ok(`v-${evalId}`.slice(0, 12))),
    openOutDir: (given) => given ?? "/tmp/stella-eval-suite-k3Yq1x",
    runEval: async (run) => {
      started.push(run);
      return await Promise.resolve((fakes.runEval ?? finished)(run));
    },
    writeReport: async (text) => {
      report += text;
      await Promise.resolve();
    },
    log: (line) => {
      log.push(line);
    },
  };
  const exit = await Result.tryPromise(async () => await runSuite(argv, deps));
  const parsed = parseCSV(results ?? "");
  const rows =
    parsed.status === CSV_PARSE_STATUS.SUCCESS ? parsed.rows.slice(1) : [];
  return {
    exitCode: Result.isOk(exit) ? exit.value : null,
    /** [eval, model] of each data row of the results file, in file order. */
    added: rows.map((row) => [row[2], row[4]]),
    rows,
    started,
    log: log.join("\n"),
    report,
  };
};

describe("the suite command line", () => {
  test("needs --models and defaults to every eval, three repeats and the default judge", () => {
    expect(parseSuiteArgs([]).isErr()).toBe(true);
    expect(
      parseSuiteArgs([
        "--models",
        "gpt-5.6-luna, gpt-6-sol,gpt-5.6-luna",
      ]).unwrap(),
    ).toEqual({
      models: ["gpt-5.6-luna", "gpt-6-sol"],
      runs: 3,
      evalIds: SUITE_EVAL_IDS,
      judgeModel: DEFAULT_JUDGE_MODEL,
      maxUsd: null,
      outDir: null,
    });
  });

  test("reads every flag and keeps the suite's own order of evals", () => {
    expect(
      parseSuiteArgs([
        "--models",
        "gpt-6-sol",
        "--runs",
        "5",
        "--evals",
        "template-fill,extraction",
        "--judge-model",
        "claude-haiku-5-5",
        "--max-usd",
        "7.5",
        "--out",
        "/tmp/suite-out",
      ]).unwrap(),
    ).toEqual({
      models: ["gpt-6-sol"],
      runs: 5,
      evalIds: ["extraction", "template-fill"],
      judgeModel: "claude-haiku-5-5",
      maxUsd: 7.5,
      outDir: "/tmp/suite-out",
    });
  });

  test.each([
    [
      ["--models", "gpt-6-sol", "--evals", "extraction,contract-review"],
      '"contract-review"; known: judge-cases, extraction',
    ],
    [
      ["--models", "gpt-6-sol", "--runs", "21"],
      "--runs takes a whole number from 1 to 20",
    ],
    [
      ["--models", "gpt-6-sol", "--max-usd", "0"],
      "--max-usd takes a positive number",
    ],
    [["--models", "gpt-6-sol", "--scenario", "en-nda"], "scenario"],
  ])("refuses %j", (argv, message) => {
    const parsed = parseSuiteArgs(argv);

    expect(parsed.isErr() && parsed.error.message).toContain(message);
  });

  test("a usage error starts nothing and exits with 2", async () => {
    const { exitCode, started, log } = await suite(["--runs", "3"]);

    expect(exitCode).toBe(2);
    expect(started).toEqual([]);
    expect(log).toContain("--models is required");
  });
});

describe("a suite run", () => {
  test("adds one row per eval and model, plus one for the judge check on the judge model", async () => {
    const { exitCode, added, rows, report } = await suite([
      "--models",
      "gpt-5.6-luna,gpt-6-sol",
      "--judge-model",
      "claude-haiku-5-5",
    ]);

    expect(exitCode).toBe(0);
    expect(added).toEqual(
      SUITE_EVAL_IDS.flatMap((evalId) =>
        SUITE_EVALS[evalId].type === SUITE_EVAL_TYPE.judgeCheck
          ? [[evalId, "claude-haiku-5-5"]]
          : [
              [evalId, "gpt-5.6-luna"],
              [evalId, "gpt-6-sol"],
            ],
      ),
    );
    // One start time and one commit for the whole suite run.
    expect(new Set(rows.map((row) => row.slice(0, 2).join(" ")))).toEqual(
      new Set([`2026-12-08T14:30:00.000Z ${COMMIT}`]),
    );
    // The judge model is named only on the rows of an eval that asked it.
    expect(
      rows.filter((row) => row[5] !== "").map((row) => [row[2], row[5]]),
    ).toEqual(
      SUITE_EVAL_IDS.flatMap((evalId) =>
        SUITE_EVALS[evalId].type === SUITE_EVAL_TYPE.judged
          ? [
              [evalId, "claude-haiku-5-5"],
              [evalId, "claude-haiku-5-5"],
            ]
          : [],
      ),
    );
    expect(report).toContain(`added ${String(added.length)} row(s)`);
    expect(report).not.toContain("Left out:");
  });

  test("starts each eval with the models, the repeats and, for a judged eval only, the judge model", async () => {
    const { started } = await suite([
      "--models",
      "gpt-6-sol",
      "--evals",
      "judge-cases,extraction,template-fill",
      "--out",
      "/tmp/suite-out",
    ]);

    expect(
      started.map(({ evalId, flags, outDir }) => [evalId, flags, outDir]),
    ).toEqual([
      [
        "judge-cases",
        ["--models", DEFAULT_JUDGE_MODEL, "--runs", "3"],
        "/tmp/suite-out",
      ],
      [
        "extraction",
        ["--models", "gpt-6-sol", "--runs", "3"],
        "/tmp/suite-out",
      ],
      [
        "template-fill",
        [
          "--models",
          "gpt-6-sol",
          "--runs",
          "3",
          "--judge-model",
          DEFAULT_JUDGE_MODEL,
        ],
        "/tmp/suite-out",
      ],
    ]);
  });

  test("an eval that crashed leaves its rows out, names them, and the evals around it keep theirs", async () => {
    const { exitCode, added, report } = await suite(
      [
        "--models",
        "gpt-6-sol",
        "--evals",
        "extraction,graph-tools,template-fill",
      ],
      {
        runEval: (run) =>
          run.evalId === "graph-tools"
            ? {
                type: "no-file",
                reason: "the eval exited with code 1 and wrote no file",
              }
            : finished(run),
      },
    );

    expect(exitCode).toBe(1);
    expect(added).toEqual([
      ["extraction", "gpt-6-sol"],
      ["template-fill", "gpt-6-sol"],
    ]);
    expect(report).toContain(
      "- graph-tools · gpt-6-sol: the eval exited with code 1 and wrote no file",
    );
  });

  test("a file that is not a harness file counts as no file", async () => {
    const { exitCode, added, report } = await suite(
      ["--models", "gpt-6-sol", "--evals", "extraction"],
      {
        runEval: () => ({
          type: "wrote-file",
          content: { eval: "extraction" },
        }),
      },
    );

    expect(exitCode).toBe(1);
    expect(added).toEqual([]);
    expect(report).toContain("wrote a file the suite cannot read");
  });

  test("a file that names another eval is a bug in the list, not a row", async () => {
    const { exitCode, added } = await suite(
      ["--models", "gpt-6-sol", "--evals", "extraction"],
      { runEval: (run) => finished({ ...run, evalId: "graph-tools" }) },
    );

    expect(exitCode).toBeNull();
    expect(added).toEqual([]);
  });

  test("a model with errored runs keeps its row and the suite run exits with 1", async () => {
    const { exitCode, rows } = await suite(
      ["--models", "gpt-6-sol", "--evals", "extraction"],
      {
        runEval: (run) =>
          finished(run, (modelId) =>
            summaryOf(modelId, { passed: 3, failed: 1, errors: 2 }),
          ),
      },
    );

    expect(exitCode).toBe(1);
    expect(rows.map((row) => [row[6], row[7], row[8]])).toEqual([
      ["6", "3", "2"],
    ]);
  });

  test("hands each eval what is left of --max-usd and stops starting evals once it is used up", async () => {
    const { exitCode, added, started, report } = await suite([
      "--models",
      "gpt-5.6-luna,gpt-6-sol",
      "--evals",
      "extraction,graph-tools,statute-coverage,create-document",
      "--max-usd",
      "1",
    ]);

    // Each model costs $0.25 an eval, so two evals use the limit up.
    expect(
      started.map(({ evalId, flags }) => [
        evalId,
        flagValue(flags, "--max-usd"),
      ]),
    ).toEqual([
      ["extraction", "1"],
      ["graph-tools", "0.5"],
    ]);
    expect(exitCode).toBe(1);
    expect(added).toEqual([
      ["extraction", "gpt-5.6-luna"],
      ["extraction", "gpt-6-sol"],
      ["graph-tools", "gpt-5.6-luna"],
      ["graph-tools", "gpt-6-sol"],
    ]);
    expect(report).toContain(
      "- statute-coverage · gpt-6-sol: not started: the --max-usd limit was used up",
    );
    expect(report).toContain("- create-document · gpt-5.6-luna: not started");
  });

  test.each([
    [
      "wrote no file",
      (): SuiteEvalOutcome => ({ type: "no-file", reason: "timed out" }),
    ],
    [
      "had runs that reported no tokens",
      (run: SuiteEvalRun): SuiteEvalOutcome => finished(run, summaryOf, 1),
    ],
  ] as const)(
    "starts no eval under --max-usd after one that %s, since its spending is unknown",
    async (_name, firstEval) => {
      const { exitCode, started, report } = await suite(
        [
          "--models",
          "gpt-6-sol",
          "--evals",
          "extraction,graph-tools",
          "--max-usd",
          "1",
        ],
        {
          runEval: (run) =>
            run.evalId === "extraction" ? firstEval(run) : finished(run),
        },
      );

      expect(started.map(({ evalId }) => evalId)).toEqual(["extraction"]);
      expect(exitCode).toBe(1);
      expect(report).toContain(
        "- graph-tools · gpt-6-sol: not started: what extraction spent is unknown, so the --max-usd limit cannot be kept",
      );
    },
  );

  test("a model the limit cut short gets no row and the model that finished in the same eval keeps its own", async () => {
    const { exitCode, added, report } = await suite(
      [
        "--models",
        "gpt-5.6-luna,gpt-6-sol",
        "--evals",
        "extraction",
        "--max-usd",
        "1",
      ],
      {
        runEval: (run) =>
          finished(run, (modelId) =>
            modelId === "gpt-6-sol"
              ? summaryOf(modelId, { runs: 2, passed: 2, failed: 0 })
              : summaryOf(modelId),
          ),
      },
    );

    expect(exitCode).toBe(1);
    expect(added).toEqual([["extraction", "gpt-5.6-luna"]]);
    expect(report).toContain(
      "- extraction · gpt-6-sol: completed 2 of 6 planned runs",
    );
  });

  test("a working copy with uncommitted changes says so before any eval starts, runs, and adds nothing", async () => {
    const order: string[] = [];
    const { exitCode, added, started, log, report } = await suite(
      ["--models", "gpt-6-sol", "--evals", "extraction"],
      {
        workingCopies: [
          Result.ok({
            commit: COMMIT,
            changedFiles: ["apps/api/evals/extraction.ts"],
          }),
        ],
        // A header the suite would refuse: a run that adds no rows skips
        // the check.
        results: "date,eval\n",
        runEval: (run) => {
          order.push("started");
          return finished(run);
        },
      },
    );

    expect(log.indexOf("will add no rows")).toBeGreaterThan(-1);
    expect(log.indexOf("will add no rows")).toBeLessThan(
      log.indexOf("## extraction"),
    );
    expect(started).toHaveLength(1);
    expect(order).toEqual(["started"]);
    expect(added).toEqual([]);
    expect(report).toContain("| extraction | gpt-6-sol | - | 6 | 5 | 0 |");
    expect(report).toContain("added 0 row(s)");
    expect(exitCode).toBe(0);
  });

  test("rows this suite run and earlier ones added to results.csv do not make the working copy dirty", async () => {
    const { exitCode, added } = await suite(
      ["--models", "gpt-6-sol", "--evals", "extraction,graph-tools"],
      {
        workingCopies: [
          Result.ok({ commit: COMMIT, changedFiles: [RESULTS_REPO_PATH] }),
        ],
      },
    );

    expect(exitCode).toBe(0);
    expect(added).toHaveLength(2);
  });

  test.each([
    [
      "a header that is not the column list",
      "date,eval,model\n",
      "does not start with the header",
    ],
    ["no results file", null, "results.csv is missing"],
  ])(
    "%s refuses the suite run before any eval starts",
    async (_name, results, message) => {
      const { exitCode, started, log } = await suite(
        ["--models", "gpt-6-sol"],
        { results },
      );

      expect(exitCode).toBe(2);
      expect(started).toEqual([]);
      expect(log).toContain(message);
    },
  );

  test("an eval whose version cannot be computed refuses the suite run before any eval starts", async () => {
    const { exitCode, started, log } = await suite(["--models", "gpt-6-sol"], {
      evalVersion: () =>
        Result.err(
          new EvalVersionError({ message: 'Cannot read "./lib/gone"' }),
        ),
    });

    expect(exitCode).toBe(2);
    expect(started).toEqual([]);
    expect(log).toContain('Cannot read "./lib/gone"');
  });

  test.each([
    [
      "the commit changes",
      Result.ok({
        commit: "7d1e9b2c44a05f6e8b3d1c9a7f2e4b6d8a0c1e3f",
        changedFiles: [],
      }),
      "the commit changed from",
    ],
    [
      "a tracked file changes",
      Result.ok({
        commit: COMMIT,
        changedFiles: ["apps/api/evals/lib/harness.ts"],
      }),
      "tracked files changed during the suite run: apps/api/evals/lib/harness.ts",
    ],
    [
      "git can no longer be read",
      Result.err(
        new EvalUsageError({ message: "git status failed: timed out" }),
      ),
      "git status failed: timed out",
    ],
  ])(
    "when %s during the run, the rows added before stay and none are added after",
    async (_name, later, reason) => {
      const { exitCode, added, started, report } = await suite(
        [
          "--models",
          "gpt-6-sol",
          "--evals",
          "extraction,graph-tools,statute-coverage",
        ],
        {
          // Read at the start, after the first eval, then after the second.
          workingCopies: [Result.ok(CLEAN), Result.ok(CLEAN), later],
        },
      );

      expect(started).toHaveLength(3);
      expect(added).toEqual([["extraction", "gpt-6-sol"]]);
      expect(report).toContain(`- graph-tools · gpt-6-sol: ${reason}`);
      expect(report).toContain("- statute-coverage · gpt-6-sol:");
      expect(exitCode).toBe(1);
    },
  );

  test("a suite run stopped during its third eval has already added the rows of the first two", async () => {
    const { exitCode, added } = await suite(
      [
        "--models",
        "gpt-6-sol",
        "--evals",
        "extraction,graph-tools,statute-coverage",
      ],
      {
        runEval: (run) =>
          run.evalId === "statute-coverage"
            ? panic("interrupted")
            : finished(run),
      },
    );

    expect(exitCode).toBeNull();
    expect(added).toEqual([
      ["extraction", "gpt-6-sol"],
      ["graph-tools", "gpt-6-sol"],
    ]);
  });
});
