import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  spawnSubagentsInputSchema,
  spawnSubagentsOutputSchema,
  startEffortOf,
  SUBAGENT_ACTION,
  SUBAGENT_EFFORT,
  SUBAGENT_EFFORTS,
  SUBAGENT_RESULT_STATUS,
} from "./spawn-subagents";

const RUN_ID = "019e7000-0000-7000-8000-0000000000a1";

describe("spawn_subagents calls stored before runs existed", () => {
  // Chat history re-validates every stored tool call against the registered
  // schemas, so a call written before efforts and runs must still parse.
  test("a stored call without action or effort reads as a standard start", () => {
    const parsed = v.parse(spawnSubagentsInputSchema, {
      subagents: [{ title: "Authorities", task: "Find the authorities" }],
    });

    const [entry] = parsed.subagents;
    if (entry === undefined || entry.action === SUBAGENT_ACTION.continue) {
      throw new Error("The stored call did not parse as a new run.");
    }
    expect(entry.action).toBeUndefined();
    expect(startEffortOf(entry)).toBe(SUBAGENT_EFFORT.standard);
  });

  test("stored results without a runId still parse", () => {
    const parsed = v.safeParse(spawnSubagentsOutputSchema, {
      results: [
        { index: 0, status: "completed", result: "Found two." },
        { index: 1, status: "failed", error: "The subagent run failed." },
      ],
    });

    expect(parsed.success).toBe(true);
  });
});

describe("spawn_subagents continuation and result contract", () => {
  test("a continuation names its run and carries only an instruction", () => {
    const continuation = {
      action: SUBAGENT_ACTION.continue,
      runId: RUN_ID,
      title: "Authorities",
      instruction: "Use the 2024 amendment.",
    };

    expect(
      v.safeParse(spawnSubagentsInputSchema, { subagents: [continuation] })
        .success,
    ).toBe(true);
    for (const invalid of [
      { ...continuation, runId: "run-1" },
      { ...continuation, instruction: "" },
      { ...continuation, task: "Start over" },
      { ...continuation, effort: SUBAGENT_EFFORT.deep },
    ]) {
      expect(
        v.safeParse(spawnSubagentsInputSchema, { subagents: [invalid] })
          .success,
      ).toBe(false);
    }
  });

  test("every effort is accepted and nothing else is", () => {
    for (const effort of SUBAGENT_EFFORTS) {
      expect(
        v.safeParse(spawnSubagentsInputSchema, {
          subagents: [{ title: "Read", task: "Read it", effort }],
        }).success,
      ).toBe(true);
    }
    expect(
      v.safeParse(spawnSubagentsInputSchema, {
        subagents: [{ title: "Read", task: "Read it", effort: "maximum" }],
      }).success,
    ).toBe(false);
  });

  test("a continued run's id reads lowercase, however it was written", () => {
    const parsed = v.parse(spawnSubagentsInputSchema, {
      subagents: [
        {
          action: SUBAGENT_ACTION.continue,
          runId: RUN_ID.toUpperCase(),
          title: "Read",
          instruction: "Go on",
        },
      ],
    });

    expect(parsed.subagents.at(0)).toMatchObject({ runId: RUN_ID });
  });

  test("a question and an exhausted budget always name the run to continue", () => {
    for (const result of [
      { index: 0, status: SUBAGENT_RESULT_STATUS.needsInput, question: "?" },
      {
        index: 0,
        status: SUBAGENT_RESULT_STATUS.budgetExhausted,
        error: "Out of steps",
      },
    ]) {
      expect(
        v.safeParse(spawnSubagentsOutputSchema, { results: [result] }).success,
      ).toBe(false);
      expect(
        v.safeParse(spawnSubagentsOutputSchema, {
          results: [{ ...result, runId: RUN_ID }],
        }).success,
      ).toBe(true);
    }
  });
});
