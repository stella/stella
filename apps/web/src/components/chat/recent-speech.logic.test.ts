import { expect, test } from "bun:test";

import { recentSpeech, SILENT_DBFS } from "@stll/ui/speech-level";

import { decibels } from "./recent-speech.logic";

test("the meter reads sample power regardless of polarity", () => {
  expect(decibels(new Float32Array(20))).toBe(SILENT_DBFS);
  expect(decibels(new Float32Array([0.1, -0.1]))).toBeCloseTo(-20);
});
test("a pause dims the phrase, clears after 2.4 seconds and reports silence after five", () => {
  const read = recentSpeech();
  const first = read(40, -18);
  expect(first.at(0, false)).toBeGreaterThan(0);
  const pause = read(80, SILENT_DBFS);
  expect(pause.dim).toBe(true);
  expect(pause.at(0, false)).toBeGreaterThan(0);
  expect(pause.at(1, false)).toBe(0);
  expect(pause.at(0, true)).toBe(0);
  expect(read(2480, SILENT_DBFS).at(0, false)).toBe(0);
  expect(read(5000, SILENT_DBFS).quiet).toBe(false);
  expect(read(5040, SILENT_DBFS).quiet).toBe(true);
  expect(read(5080, -18).quiet).toBe(false);
});
