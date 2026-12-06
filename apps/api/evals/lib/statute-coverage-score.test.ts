import { describe, expect, test } from "bun:test";

import { scoreStatuteCoverageRun } from "./statute-coverage-score";
import type {
  StatuteCoverageCall,
  StatuteCoverageScenario,
} from "./statute-coverage-score";

const scenario: StatuteCoverageScenario = {
  id: "financial-assistance-jsc@en",
  prompt: "",
  surfacedAnchors: ["par_41", "par_311"],
  citedSections: ["311"],
};

const queryCall = (anchors: string[]): StatuteCoverageCall => ({
  input: {},
  query: "finanční asistence",
  matchedAnchors: anchors,
  error: null,
});

describe("scoreStatuteCoverageRun", () => {
  test("passes when the queries surfaced every anchor and the answer cites the section", () => {
    const score = scoreStatuteCoverageRun(
      scenario,
      [queryCall(["par_41"]), queryCall(["par_200", "par_311"])],
      "The joint-stock company must follow § 311 of the Act.",
    );
    expect(score).toEqual({
      queried: true,
      surfaced: true,
      cited: true,
      missingAnchors: [],
      missingCitations: [],
    });
  });

  test("names the anchors no query surfaced and the sections the answer left out", () => {
    const score = scoreStatuteCoverageRun(
      scenario,
      [{ input: {}, query: null, matchedAnchors: [], error: null }],
      "Under § 200 and §3110 the company may lend; see also § 311a.",
    );
    expect(score).toMatchObject({
      queried: false,
      surfaced: false,
      cited: false,
      missingAnchors: ["par_41", "par_311"],
      missingCitations: ["311"],
    });
  });

  test("reads a section cited with no space after the sign", () => {
    expect(
      scoreStatuteCoverageRun(
        scenario,
        [queryCall(["par_41", "par_311"])],
        "viz §311 odst. 1",
      ).cited,
    ).toBe(true);
  });
});
