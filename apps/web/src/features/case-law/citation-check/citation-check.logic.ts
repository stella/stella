/**
 * What makes a check a new one, what the card holds as checks run, and how
 * the answer reads.
 */

import { panic } from "better-result";

import type { CitationRelationReading } from "@stll/api-contract/citation-check";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";

import type { CitationCheckTranslationKey } from "@/features/case-law/citation-check/citation-check-catalog";
import { citingSentenceOf } from "@/features/case-law/citation-check/citing-sentence.logic";
import { decisionReferencesIn } from "@/features/case-law/citation-check/decision-reference.logic";
import type { SafeId } from "@/lib/safe-id";

/**
 * What makes two checks the same check: the reference and the sentence it
 * stands in, with runs of whitespace flattened so re-wrapping a line is not a
 * new claim. NUL joins them because no document text carries one.
 */
export const citationCheckKey = ({
  citation,
  claim,
}: {
  citation: string;
  claim: string;
}): string => `${citation}\u0000${claim.replace(/\s+/gu, " ").trim()}`;

/** The key of a check of a sentence against the decision its link names. */
export const linkedCitationCheckKey = ({
  claim,
  decisionId,
}: {
  claim: string;
  decisionId: SafeId<"caseLawDecision">;
}): string => citationCheckKey({ citation: decisionId, claim });

/** Why an automatic check did not run, when it did not. */
type AutomaticCitationCheckSkip =
  "no_reference" | "no_sentence" | "already_checked";

export type AutomaticCitationCheckDecision =
  | { type: "run"; citation: string; claim: string; key: string }
  | { type: "skip"; reason: AutomaticCitationCheckSkip };

/**
 * Whether the paragraph the caret rests in has something to check.
 *
 * Asked once the writing there has settled, never per keystroke. `checked`
 * holds the keys this editor session has already asked about, so a caret
 * returning to a paragraph, or an edit to one of its other sentences, asks
 * nothing again: only a changed reference, or a change to the sentence it is
 * cited for, is a new question.
 */
export const decideAutomaticCitationCheck = ({
  checked,
  paragraphText,
}: {
  checked: ReadonlySet<string>;
  paragraphText: string;
}): AutomaticCitationCheckDecision => {
  const reference = decisionReferencesIn(paragraphText).at(0);
  if (reference === undefined) {
    return { type: "skip", reason: "no_reference" };
  }
  const claim = citingSentenceOf({ text: paragraphText }, reference);
  if (claim === null) {
    return { type: "skip", reason: "no_sentence" };
  }
  const citation = reference.text;
  const key = citationCheckKey({ citation, claim });
  if (checked.has(key)) {
    return { type: "skip", reason: "already_checked" };
  }
  return { type: "run", citation, claim, key };
};

/**
 * How many answers the card keeps. Enough to read a page's citations back
 * without the stack becoming a second document to scroll.
 */
export const MAX_CITATION_CHECK_RESULTS = 5;

/** A check on its way. Run ids grow in the order the checks start. */
export type CitationCheckRun = { runId: number; key: string; citation: string };

type AnsweredRun = { runId: number; key: string };

export type CitationCheckRuns<TResult extends AnsweredRun> = {
  /** Newest started first, one for each key. */
  results: readonly TResult[];
  /** Newest started first. */
  running: readonly CitationCheckRun[];
  /** The last run started when the card was dismissed. */
  dismissedThrough: number;
};

export type CitationCheckEvent<TResult extends AnsweredRun> =
  | { type: "started"; run: CitationCheckRun }
  | { type: "answered"; result: TResult }
  /** The run ended with nothing to show. */
  | { type: "stopped"; runId: number }
  | { type: "dismissed"; through: number };

/**
 * What the card holds after an event. Checks are ordered by when they
 * started, never by when they were answered: the last one started is about
 * what the writer turned to last, however long an earlier one takes.
 */
export const citationCheckTransition = <TResult extends AnsweredRun>(
  runs: CitationCheckRuns<TResult>,
  event: CitationCheckEvent<TResult>,
): CitationCheckRuns<TResult> => {
  switch (event.type) {
    case "started":
      return { ...runs, running: [event.run, ...runs.running] };
    case "answered": {
      const { key, runId } = event.result;
      // An older run of the same key could only bring an answer to drop.
      const running = runs.running.filter(
        (run) => run.runId !== runId && (run.key !== key || run.runId > runId),
      );
      if (
        runId <= runs.dismissedThrough ||
        runs.results.some((held) => held.key === key && held.runId > runId)
      ) {
        return { ...runs, running };
      }
      return {
        ...runs,
        running,
        results: [
          event.result,
          ...runs.results.filter((held) => held.key !== key),
        ]
          .toSorted((left, right) => right.runId - left.runId)
          .slice(0, MAX_CITATION_CHECK_RESULTS),
      };
    }
    case "stopped":
      return {
        ...runs,
        running: runs.running.filter(({ runId }) => runId !== event.runId),
      };
    case "dismissed":
      return { results: [], running: [], dismissedThrough: event.through };
    default:
      event satisfies never;
      return panic("Unhandled citation-check event");
  }
};

/**
 * What the card shows. While a check runs again, the answer it had is not
 * shown: it would offer to ask or choose a second time.
 */
export const shownCitationChecks = <TResult extends AnsweredRun>({
  results,
  running,
}: CitationCheckRuns<TResult>) => ({
  results: results.filter(({ key }) => running.every((run) => run.key !== key)),
  pending: running.at(0) ?? null,
});

/**
 * How each answer reads: one tone, one label and one line saying what the
 * document's text does, total over the vocabulary the endpoint answers with, so a
 * relation added to the contract has no rendering until someone decides on
 * one.
 */
export const CITATION_RELATION_DISPLAY = {
  supports: {
    tone: "success",
    label: "citationCheck.supports",
    hint: "citationCheck.supportsHint",
  },
  contradicts: {
    tone: "destructive",
    label: "citationCheck.contradicts",
    hint: "citationCheck.contradictsHint",
  },
  does_not_address: {
    tone: "warning",
    label: "citationCheck.doesNotAddress",
    hint: "citationCheck.doesNotAddressHint",
  },
  // Amber, like "does not address": both are answers the writer has to go
  // and read the decision for, which is a different state from a green or a
  // red the writer can act on.
  uncertain: {
    tone: "warning",
    label: "citationCheck.uncertain",
    hint: "citationCheck.uncertainHint",
  },
} as const satisfies Record<
  CitationRelationReading,
  {
    tone: ReviewStatusTone;
    label: CitationCheckTranslationKey;
    hint: CitationCheckTranslationKey;
  }
>;
