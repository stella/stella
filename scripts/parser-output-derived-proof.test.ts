import { expect, test } from "bun:test";

import { DERIVED_OUTPUT_STREAM } from "./derived-output-streams";
import { compareRuns } from "./parser-output-diff";
import type { ParserOutputs } from "./parser-output-diff";
import { proofFailures } from "./prove-unchanged-parser-output";

// The verdict path `compareCheckouts` and the proof step take once both
// trees are parsed, over derived streams shaped as the fixture harness emits
// them. The end-to-end run over the real fixtures is a depth suite
// (`parser-output-derived.test.ts`).

const CLAIMS = Object.values(DERIVED_OUTPUT_STREAM);
const FIXTURE = "cz-nss / recorded document";

const citationRow = {
  sectionIndex: 2,
  polarity: "positive",
  kind: "precedent",
};
const review = { reviewedCaseNumber: "1 Abc 1/2000", outcome: "upheld" };

const outputs = ({
  row = citationRow,
  plan = review,
}: {
  row?: Record<string, unknown>;
  plan?: Record<string, unknown>;
} = {}): ParserOutputs => ({
  [DERIVED_OUTPUT_STREAM.CITATIONS]: {
    [FIXTURE]: {
      derived: { disposition: "legacy-graph", rows: [row] },
      warnings: [],
    },
  },
  [DERIVED_OUTPUT_STREAM.REVIEWS]: {
    [FIXTURE]: { derived: [plan], warnings: [] },
  },
});

const prove = (base: ParserOutputs, head: ParserOutputs) =>
  proofFailures(compareRuns({ base, head, later: head, adapters: CLAIMS }));

test("a derived claim whose stream derives identically is proven", () => {
  expect(
    compareRuns({
      base: outputs(),
      head: outputs(),
      later: outputs(),
      adapters: CLAIMS,
    }),
  ).toEqual([
    { adapter: DERIVED_OUTPUT_STREAM.CITATIONS, status: "identical" },
    { adapter: DERIVED_OUTPUT_STREAM.REVIEWS, status: "identical" },
  ]);
  expect(prove(outputs(), outputs())).toEqual([]);
});

test("one citation row field derived differently fails only the citation claim", () => {
  expect(
    prove(
      outputs(),
      outputs({ row: { ...citationRow, polarity: "negative" } }),
    ),
  ).toEqual([
    `case-law-citations: fixture ${FIXTURE} derives different output at $.derived.rows[0].polarity; bump its version instead of the marker`,
  ]);
});

test("one review plan field derived differently fails only the review claim", () => {
  expect(
    prove(outputs(), outputs({ plan: { ...review, outcome: "quashed" } })),
  ).toEqual([
    `case-law-reviews: fixture ${FIXTURE} derives different output at $.derived[0].outcome; bump its version instead of the marker`,
  ]);
});

test("a claimed stream no fixture derives is uncovered", () => {
  const { [DERIVED_OUTPUT_STREAM.REVIEWS]: _reviews, ...withoutReviews } =
    outputs();
  expect(
    compareRuns({
      base: outputs(),
      head: withoutReviews,
      later: withoutReviews,
      adapters: CLAIMS,
    }),
  ).toEqual([
    { adapter: DERIVED_OUTPUT_STREAM.CITATIONS, status: "identical" },
    { adapter: DERIVED_OUTPUT_STREAM.REVIEWS, status: "uncovered" },
  ]);
  expect(prove(outputs(), withoutReviews)).toEqual([
    "case-law-reviews: no fixture document derives this output, so its marker cannot be proven; bump its version instead",
  ]);
});

test("a derived stream that differs at the later clock reads the clock", () => {
  const later = outputs({ plan: { ...review, outcome: "quashed" } });
  expect(
    proofFailures(
      compareRuns({
        base: outputs(),
        head: outputs(),
        later,
        adapters: CLAIMS,
      }),
    ),
  ).toEqual([
    `case-law-reviews: fixture ${FIXTURE} depends on the clock at $.derived[0].outcome; derived output must not read the clock`,
  ]);
});
