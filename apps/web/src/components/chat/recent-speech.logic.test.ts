import { expect, test } from "bun:test";

import { recentSpeech, SILENT_DBFS } from "@stll/ui/speech-level";

import { decibels } from "./recent-speech.logic";

test("the meter reads sample power regardless of polarity", () => {
  expect(decibels(new Float32Array(20))).toBe(SILENT_DBFS);
  expect(decibels(new Float32Array([0.1, -0.1]))).toBeCloseTo(-20);
});
test("a pause keeps the phrase, clears it after 2.4 seconds and reports silence after five", () => {
  const read = recentSpeech();
  const first = read(40, -18);
  expect(first.bars(60, false).at(-1)).toBeGreaterThan(0);
  const pause = read(80, SILENT_DBFS);
  expect(pause.bars(60, false).at(-2)).toBeGreaterThan(0);
  expect(pause.bars(60, false).at(-1)).toBe(0);
  expect(pause.bars(60, true).every((level) => level === 0)).toBe(true);
  expect(
    read(2480, SILENT_DBFS)
      .bars(60, false)
      .every((level) => level === 0),
  ).toBe(true);
  expect(read(5000, SILENT_DBFS).quiet).toBe(false);
  expect(read(5040, SILENT_DBFS).quiet).toBe(true);
  expect(read(5080, -18).quiet).toBe(false);
});
