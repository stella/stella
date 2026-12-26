import { expect, test } from "bun:test";

import {
  DEFAULT_TEST_SEED,
  readNumRunsFactor,
  readReplayPath,
  replayForSeed,
  seedForRun,
  tearTestArgs,
} from "./index";

test("the model runner forwards paths and uses the ordinary property seed", () => {
  expect(seedForRun({})).toEqual({ type: "default", seed: DEFAULT_TEST_SEED });
  for (const files of [[], ["one.tear.ts", "nested/two.tear.ts"]]) {
    expect(tearTestArgs(files)).toEqual([
      "--bun",
      "tear",
      "test",
      ...files,
      "--seed",
      "20260901",
      "--runs",
      "100",
    ]);
  }
});

test("only larger budgets explore, and an explicit zero still pins the run", () => {
  for (const value of ["", "0", "0.5", "-1", "NaN", "Infinity"]) {
    expect(readNumRunsFactor(value)).toBe(1);
  }
  const sweep = { PROPERTY_TEST_NUM_RUNS_FACTOR: "10" };
  expect(seedForRun(sweep)).toEqual({ type: "default", seed: undefined });
  expect(seedForRun({ ...sweep, PROPERTY_TEST_SEED: "0" })).toEqual({
    type: "pinned",
    seed: 0,
  });
  expect(seedForRun({ PROPERTY_TEST_SEED: "1.5" }).type).toBe("invalid");
});

test("a counterexample path applies only to its own seed", () => {
  const env = { PROPERTY_TEST_SEED: "-42", PROPERTY_TEST_PATH: "0:12" };
  expect(replayForSeed(env, -42)).toEqual({ type: "replay", path: "0:12" });
  expect(replayForSeed(env, 42).type).toBe("none");
  expect(replayForSeed({ ...env, PROPERTY_TEST_PATH: "0:" }, -42).type).toBe(
    "invalid",
  );
});

test("a counterexample path reads as its position and shrink steps", () => {
  expect(readReplayPath("8")).toEqual([8]);
  expect(readReplayPath("0:12:3")).toEqual([0, 12, 3]);
  for (const malformed of ["", "0:", "-1", "1.5", "1:x"]) {
    expect(() => readReplayPath(malformed)).toThrow("Invalid format");
  }
});
