import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import nodePath from "node:path";

import { assertProperty } from "@stll/property-testing";
import { CSV_PARSE_STATUS, parseCSV } from "@stll/spreadsheet/csv";

import { buildEvalFile } from "./harness";
import type { EvalModelSummary } from "./harness";
import {
  checkResultsFile,
  formatResultRows,
  LEFT_OUT_CAUSE,
  RESULT_COLUMNS,
  selectResultRows,
} from "./suite-results";
import type { EvalAttempt, ResultRow, WorkingCopyState } from "./suite-results";

const HEADER = RESULT_COLUMNS.join(",");
const COMMIT = "45a2d1e60c3fb039bab26aca6e2a3e2cbbe6462e";
const STARTED_AT = "2026-12-08T14:30:00.000Z";

const summaryOf = (
  modelId: string,
  counts: Partial<EvalModelSummary> = {},
): EvalModelSummary => ({
  modelId,
  runs: 6,
  passed: 4,
  failed: 2,
  errors: 0,
  passRate: 4 / 6,
  inputTokens: 18_400,
  outputTokens: 2150,
  latencyMs: 25_001,
  costUsd: 0.00626,
  ...counts,
});

const CLEAN: WorkingCopyState = { type: "clean" };

const wroteFile = (
  summary: EvalModelSummary[],
  judgeModelId: string | null = null,
): EvalAttempt => ({
  type: "wrote-file",
  file: buildEvalFile({
    evalId: "template-fill",
    startedAt: "2026-12-08T14:31:07.000Z",
    judgeModelId,
    plannedRunsPerModel: 6,
    summary,
    spend: null,
    runs: [],
  }),
});

const select = (
  attempt: EvalAttempt,
  workingCopy: WorkingCopyState = CLEAN,
  models = ["gpt-5.6-luna"],
) =>
  selectResultRows({
    evalId: "template-fill",
    evalVersion: "9f2c41d07ab3",
    startedAt: STARTED_AT,
    commit: COMMIT,
    models,
    attempt,
    workingCopy,
  });

describe("which rows a suite run adds", () => {
  test("a model that completed every planned run gets a row with the suite run's start, commit and version", () => {
    expect(select(wroteFile([summaryOf("gpt-5.6-luna")], "gpt-6-sol"))).toEqual(
      [
        {
          evalId: "template-fill",
          model: "gpt-5.6-luna",
          type: "added",
          row: {
            started_at: STARTED_AT,
            commit: COMMIT,
            eval: "template-fill",
            eval_version: "9f2c41d07ab3",
            model: "gpt-5.6-luna",
            judge_model: "gpt-6-sol",
            runs: "6",
            passed: "4",
            errors: "0",
            latency_ms: "4167",
            input_tokens: "18400",
            output_tokens: "2150",
            cost_usd: "0.006260",
          },
        },
      ],
    );
  });

  test("an eval that asks no judge leaves the judge model empty, and an unknown cost is an empty cell", () => {
    const [planned] = select(
      wroteFile([summaryOf("gpt-5.6-luna", { costUsd: null })]),
    );

    expect(planned).toMatchObject({
      type: "added",
      row: { judge_model: "", cost_usd: "" },
    });
  });

  test("a model with some errored runs gets its row, with the count in errors", () => {
    const [planned] = select(
      wroteFile([
        summaryOf("gpt-5.6-luna", { passed: 3, failed: 1, errors: 2 }),
      ]),
    );

    expect(planned).toMatchObject({
      type: "added",
      row: { runs: "6", passed: "3", errors: "2" },
    });
  });

  test("a model whose runs all ended in an error gets no row", () => {
    expect(
      select(
        wroteFile([
          summaryOf("gpt-5.6-luna", {
            passed: 0,
            failed: 0,
            errors: 6,
            passRate: null,
          }),
        ]),
      ),
    ).toEqual([
      {
        evalId: "template-fill",
        model: "gpt-5.6-luna",
        type: "left-out",
        cause: LEFT_OUT_CAUSE.allErrored,
        reason: "all 6 runs ended in an error",
        measured: null,
      },
    ]);
  });

  test("a model the spending limit cut short gets no row, and the model that finished before it keeps its own", () => {
    const planned = select(
      wroteFile([
        summaryOf("gpt-5.6-luna"),
        summaryOf("gpt-5.4-mini", { runs: 2, passed: 2, failed: 0 }),
      ]),
      CLEAN,
      ["gpt-5.6-luna", "gpt-5.4-mini", "gpt-6-sol"],
    );

    expect(planned.map(({ model, type }) => [model, type])).toEqual([
      ["gpt-5.6-luna", "added"],
      ["gpt-5.4-mini", "left-out"],
      ["gpt-6-sol", "left-out"],
    ]);
    expect(planned.slice(1)).toMatchObject([
      {
        cause: LEFT_OUT_CAUSE.incomplete,
        reason: "completed 2 of 6 planned runs",
      },
      {
        cause: LEFT_OUT_CAUSE.incomplete,
        reason: "completed 0 of 6 planned runs",
      },
    ]);
  });

  test("an eval that left no file gets no rows, each with the reason", () => {
    expect(
      select(
        { type: "no-file", reason: "exited with code 1 and wrote no file" },
        CLEAN,
        ["gpt-5.6-luna", "gpt-6-sol"],
      ),
    ).toMatchObject([
      {
        model: "gpt-5.6-luna",
        type: "left-out",
        cause: LEFT_OUT_CAUSE.noFile,
        reason: "exited with code 1 and wrote no file",
      },
      { model: "gpt-6-sol", type: "left-out", cause: LEFT_OUT_CAUSE.noFile },
    ]);
  });

  test.each([
    [{ type: "dirty-at-start" }, LEFT_OUT_CAUSE.dirtyAtStart],
    [
      { type: "changed-during-run", detail: "the commit changed to 7d1e9b2" },
      LEFT_OUT_CAUSE.changedDuringRun,
    ],
  ] as const)(
    "a working copy that is %o adds nothing and keeps the measurement for the report",
    (workingCopy, cause) => {
      const attempt = wroteFile([summaryOf("gpt-5.6-luna")]);
      const [clean] = select(attempt);
      const [planned] = select(attempt, workingCopy);

      expect(clean?.type).toBe("added");
      expect(planned).toMatchObject({
        type: "left-out",
        cause,
        measured: clean?.type === "added" ? clean.row : null,
      });
    },
  );
});

describe("the results file", () => {
  test("the committed file starts with the column list", () => {
    const committed = readFileSync(
      nodePath.join(import.meta.dir, "..", "results.csv"),
      "utf-8",
    );

    expect(committed.split("\n").at(0)).toBe(HEADER);
    expect(checkResultsFile(committed).isOk()).toBe(true);
  });

  test.each([
    ["a file with other columns", "date,eval,model\n"],
    ["a file whose columns are in another order", `commit,${HEADER}\n`],
    [
      "a file whose last line is not closed",
      `${HEADER}\n2026-12-08T14:30:00.000Z,45a2d1e`,
    ],
    ["an empty file", ""],
  ])("refuses %s", (_name, text) => {
    const result = checkResultsFile(text);

    expect(result.isErr() && result.error.message).toContain(
      `Expected the first line to be: ${HEADER}`,
    );
  });

  test("quotes a field that holds a comma, a quote or a line break", () => {
    const [planned] = select(
      wroteFile([summaryOf('lab::"sol", v2\nbeta')]),
      {
        type: "clean",
      },
      ['lab::"sol", v2\nbeta'],
    );
    const row = planned?.type === "added" ? planned.row : null;

    expect(row).not.toBeNull();
    expect(formatResultRows(row === null ? [] : [row])).toBe(
      `${STARTED_AT},${COMMIT},template-fill,9f2c41d07ab3,"lab::""sol"", v2\nbeta",,6,4,0,4167,18400,2150,0.006260\n`,
    );
  });

  test("any rows written and read back are the same rows", async () => {
    const rowArbitrary = fc.record<ResultRow>({
      started_at: fc.string(),
      commit: fc.string(),
      eval: fc.string(),
      eval_version: fc.string(),
      model: fc.string(),
      judge_model: fc.string(),
      runs: fc.string(),
      passed: fc.string(),
      errors: fc.string(),
      latency_ms: fc.string(),
      input_tokens: fc.string(),
      output_tokens: fc.string(),
      cost_usd: fc.string(),
    });

    await assertProperty(
      "any rows written and read back are the same rows",
      fc.property(fc.array(rowArbitrary), (rows) => {
        const text = `${HEADER}\n${formatResultRows(rows)}`;
        const parsed = parseCSV(text);

        expect(checkResultsFile(text).isOk()).toBe(true);
        expect(parsed).toEqual({
          status: CSV_PARSE_STATUS.SUCCESS,
          rows: [
            [...RESULT_COLUMNS],
            ...rows.map((row) => RESULT_COLUMNS.map((column) => row[column])),
          ],
        });
      }),
      {},
    );
  });
});
