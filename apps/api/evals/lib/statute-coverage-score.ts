import { regExpEscape } from "@stll/text-normalize";

/**
 * Scoring for `statute-coverage.ts`: deterministic, over the read_statute
 * calls a run made and the answer it gave. No judge model.
 */
import type { JsonValue } from "@/api/lib/json-value";

/** One scenario: a question about one party's form, and what must surface. */
export type StatuteCoverageScenario = {
  id: string;
  prompt: string;
  /**
   * Anchors the run's `query` calls must have surfaced between them: the
   * general rule and the rule for the party's own form.
   */
  surfacedAnchors: string[];
  /** Section numbers the answer must cite (`311` for `§ 311`). */
  citedSections: string[];
};

/** One read_statute call as the eval recorded it. */
export type StatuteCoverageCall = {
  input: JsonValue;
  /** The `query` it carried, or null for a text read. */
  query: string | null;
  /** The anchors its `matches` listed; empty for a text read or a refusal. */
  matchedAnchors: string[];
  /** The refusal's message, or null when the call answered. */
  error: string | null;
};

export type StatuteCoverageScore = {
  /** Some call searched the act with `query`. */
  queried: boolean;
  /** The query calls together surfaced every expected anchor. */
  surfaced: boolean;
  /** The answer cites every expected section. */
  cited: boolean;
  /** Expected anchors no query surfaced. */
  missingAnchors: string[];
  /** Expected sections the answer does not cite. */
  missingCitations: string[];
};

/** `§ 311` and `§311`, never `§ 3110` or `§ 311a`. */
const citesSection = (answer: string, section: string): boolean =>
  new RegExp(
    String.raw`§\s*${regExpEscape(section)}(?![\p{L}\p{N}])`,
    "u",
  ).test(answer);

export const scoreStatuteCoverageRun = (
  scenario: StatuteCoverageScenario,
  calls: readonly StatuteCoverageCall[],
  answer: string,
): StatuteCoverageScore => {
  const surfaced = new Set(
    calls.flatMap(({ matchedAnchors }) => matchedAnchors),
  );
  const missingAnchors = scenario.surfacedAnchors.filter(
    (anchor) => !surfaced.has(anchor),
  );
  const missingCitations = scenario.citedSections.filter(
    (section) => !citesSection(answer, section),
  );
  return {
    queried: calls.some(({ query }) => query !== null),
    surfaced: missingAnchors.length === 0,
    cited: missingCitations.length === 0,
    missingAnchors,
    missingCitations,
  };
};
