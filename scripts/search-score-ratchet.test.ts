import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  assessMeasurements,
  openSourceTree,
  RATCHET_METRICS,
  scanTree,
} from "./ratchet";

const BASELINE = "apps/api/src/tests/query-perf/search-score.baseline.json";
const metrics = RATCHET_METRICS.filter(
  ({ id }) => id === "search-score-baseline",
);

const baselineWith = (blocks: number, missed: number) =>
  JSON.stringify({
    version: 1,
    shapes: {
      "term/none/1/first": {
        work: { pgSharedBlocks: blocks, pgStatements: 10 },
        quality: { missedAnswers: missed },
        answers: 4,
        top10: ["a"],
      },
    },
  });

const measure = (content: string | null) => {
  const root = mkdtempSync(path.join(tmpdir(), "search-score-ratchet-"));
  try {
    if (content !== null) {
      const file = path.join(root, BASELINE);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    return scanTree({ tree: openSourceTree(root), metrics }).snapshot;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("every shape and stage of the scorecard baseline is a count of its own", () => {
  expect(metrics).toHaveLength(1);
  expect(measure(null)["search-score-baseline"]).toEqual({
    count: 0,
    files: {},
  });
  expect(measure(baselineWith(50, 0))["search-score-baseline"]).toEqual({
    count: 60,
    files: {
      "term/none/1/first#pgSharedBlocks": 50,
      "term/none/1/first#pgStatements": 10,
    },
  });
});

test("a baseline count may fall freely; one that rises needs funding, even when another falls", () => {
  const base = measure(baselineWith(50, 1));
  expect(
    assessMeasurements({ metrics, baseline: base, current: base }).allowed,
  ).toBe(true);
  expect(
    assessMeasurements({
      metrics,
      baseline: base,
      current: measure(baselineWith(40, 0)),
    }).allowed,
  ).toBe(true);
  // Fewer pages bought with a missed answer: the totals fall, the trade does not net out.
  const traded = assessMeasurements({
    metrics,
    baseline: base,
    current: measure(baselineWith(45, 2)),
  });
  expect(traded.allowed).toBe(false);
  expect(traded.diffs.at(0)?.regressedFiles).toEqual([
    { file: "term/none/1/first#missedAnswers", from: 1, to: 2 },
  ]);
});
