/**
 * Running citation checks and holding what they answered.
 *
 * An answer belongs to the sentence it was asked about, not to the document,
 * so it lives in component state rather than in a query cache: keyed by
 * anything else it would show up beside a sentence that has since changed.
 * A person asks for one by selecting a citation or from a citation's card;
 * the document editor asks for the rest on its own as paragraphs settle,
 * which is why the results accumulate rather than replace each other.
 */

import { useRef, useState } from "react";

import { panic, Result } from "better-result";

import {
  CITATION_CHECK_CLAIM_MAX_CHARS,
  CITED_AS,
} from "@stll/api-contract/citation-check";
import { servedCompleteness } from "@stll/api-contract/legal-resolve";
import type { LegalAnswerBasis } from "@stll/api-contract/legal-resolve";

import { citationCheckFailureOf } from "@/features/case-law/citation-check/citation-check-refusal";
import type { CitationCheckRefusal } from "@/features/case-law/citation-check/citation-check-refusal";
import {
  citationCheckKey,
  decideAutomaticCitationCheck,
} from "@/features/case-law/citation-check/citation-check.logic";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { SafeId } from "@/lib/safe-id";

type CitationCheckRequest = Parameters<typeof api.case.citations.check.post>[0];

// A read posted as a body: an in-app affordance with no automation
// capability behind it.
const requestCitationCheck = async (body: CitationCheckRequest) =>
  await invokeAppOnlyWrite("case-law.citations.check", async () =>
    unwrapApiResponse(await api.case.citations.check.post(body)),
  );

/** The endpoint's answer, so the card cannot drift from what the API sends. */
type CitationCheckAnswer = Awaited<ReturnType<typeof requestCitationCheck>>;
type CheckedAnswer = Extract<CitationCheckAnswer, { status: "checked" }>;
type AmbiguousAnswer = Extract<CitationCheckAnswer, { status: "ambiguous" }>;
type NotFoundAnswer = Extract<CitationCheckAnswer, { status: "not_found" }>;

/**
 * What the card shows for one finished check. `key` is also its list key.
 * An answer that lists decisions to choose from keeps the sentence it was
 * asked about, so choosing one checks that sentence against it.
 */
export type CitationCheckResult = { key: string; blockId: string | null } & (
  | { status: "failed"; citation: string }
  | { status: "refused"; citation: string; refusal: CitationCheckRefusal }
  | ({
      status: "not_found";
      citation: string;
      claim: string;
      /** How far the lookup read before it found nothing. */
      completeness: LegalAnswerBasis["completeness"];
    } & Pick<NotFoundAnswer, "heldDecisions">)
  | ({ status: "ambiguous"; citation: string; claim: string } & Pick<
      AmbiguousAnswer,
      "candidates" | "candidateSet"
    >)
  | {
      status: "unavailable";
      citation: string;
      reason: Extract<CitationCheckAnswer, { status: "unavailable" }>["reason"];
    }
  | ({ status: "checked"; citation: string } & Pick<
      CheckedAnswer,
      "decision" | "relation" | "probability" | "passage"
    >)
);

export type CitationCheckState = {
  /** Newest first: the card reads the first entry in full. */
  results: readonly CitationCheckResult[];
  pending: {
    runId: number;
    citation: string;
    origin: CitationCheckOrigin;
  } | null;
};

/**
 * Who asked. An automatic check is a background read of what the writer is
 * typing, so a failure leaves the card as it was; a check the writer asked
 * for owes them an answer, including that it did not complete.
 */
type CitationCheckOrigin = "manual" | "automatic";

export type CitationCheckController = {
  state: CitationCheckState;
  /**
   * Check the citation in a selection the writer chose. Runs even for a pair
   * already checked: asking again is the point of asking by hand.
   */
  runSelected: (request: {
    citation: string;
    claim: string;
    /** The paragraph the selection sits in, so the answer stays keyed to it. */
    blockId: string | null;
  }) => Promise<void>;
  /** Check a sentence against the decision its citation links to. */
  runLinked: (request: {
    decisionId: SafeId<"caseLawDecision">;
    /** The case number the citation is shown under. */
    citation: string;
    claim: string;
    /** The chat whose answer carries the link. */
    threadId: SafeId<"chatThread">;
  }) => Promise<void>;
  /**
   * Check a listed answer's sentence against the decision the writer chose
   * from it. The answer is replaced by what that decision reads.
   */
  runChosen: (request: {
    result: Extract<CitationCheckResult, { claim: string }>;
    decisionId: SafeId<"caseLawDecision">;
  }) => Promise<void>;
  /**
   * Check the paragraph the caret settled in, if it asks a new question. Asked
   * only once the writer has moved on from the last check they asked for.
   */
  runSettledParagraph: (request: {
    paragraphText: string;
    blockId: string | null;
  }) => Promise<void>;
  dismiss: () => void;
};

/**
 * How many answers the card keeps. Enough to read a page's citations back
 * without the stack becoming a second document to scroll.
 */
const MAX_RESULTS = 5;

/**
 * How many (reference, sentence) pairs a session remembers asking about.
 * Every settled edit to a cited sentence mints one, so the set is capped and
 * the oldest entries drop out; re-asking about a paragraph the writer left
 * long ago costs one request, never a wrong answer.
 */
const MAX_REMEMBERED_CHECKS = 200;

/** The results with this one first, in place of any earlier one it repeats. */
const withResult = (
  results: readonly CitationCheckResult[],
  result: CitationCheckResult,
): CitationCheckResult[] =>
  [result, ...results.filter((earlier) => earlier.key !== result.key)].slice(
    0,
    MAX_RESULTS,
  );

type ResultOfArgs = {
  answer: Awaited<ReturnType<typeof requestCitationCheck>>;
  blockId: string | null;
  citation: string;
  claim: string;
  key: string;
};

/** What the card shows for an answer the endpoint gave. */
const resultOf = ({
  answer,
  blockId,
  citation,
  claim,
  key,
}: ResultOfArgs): CitationCheckResult => {
  switch (answer.status) {
    case "not_found":
      return {
        key,
        blockId,
        status: "not_found",
        citation,
        claim,
        completeness: servedCompleteness(answer.basis),
        ...(answer.heldDecisions === undefined
          ? {}
          : { heldDecisions: answer.heldDecisions }),
      };
    case "ambiguous":
      return {
        key,
        blockId,
        status: "ambiguous",
        citation,
        claim,
        candidates: answer.candidates,
        ...(answer.candidateSet === undefined
          ? {}
          : { candidateSet: answer.candidateSet }),
      };
    case "unavailable":
      return {
        key,
        blockId,
        status: "unavailable",
        citation,
        reason: answer.reason,
      };
    case "checked":
      return {
        key,
        blockId,
        status: "checked",
        citation,
        decision: answer.decision,
        relation: answer.relation,
        probability: answer.probability,
        passage: answer.passage,
      };
    default:
      answer satisfies never;
      return panic("Unhandled citation-check answer");
  }
};

type WithAutomaticResultArgs = {
  results: readonly CitationCheckResult[];
  result: CitationCheckResult;
  /** The check the writer asked for and has not moved on from. */
  askedKey: string | null;
};

/** An unasked answer goes below the one the writer asked for, never over it. */
const withAutomaticResult = ({
  askedKey,
  result,
  results,
}: WithAutomaticResultArgs): readonly CitationCheckResult[] => {
  const asked = results.find(({ key }) => key === askedKey);
  if (asked === undefined) {
    return withResult(results, result);
  }
  if (asked.key === result.key) {
    return results;
  }
  return withResult(withResult(results, result), asked);
};

export const useCitationCheck = (): CitationCheckController => {
  const [state, setState] = useState<CitationCheckState>({
    results: [],
    pending: null,
  });
  // Not state: nothing renders from it, and a check must see the keys its own
  // run just added rather than the ones from the render it started in.
  const checkedRef = useRef(new Set<string>());
  const runIdRef = useRef(0);
  // The last check the writer asked for, until they dismiss it or move on.
  const askedKeyRef = useRef<string | null>(null);

  const run = async ({
    blockId,
    citation,
    cited,
    claim,
    key,
    origin,
  }: {
    blockId: string | null;
    /** The citation as the answer names it. */
    citation: string;
    /** What the endpoint resolves. */
    cited: CitationCheckRequest["cited"];
    claim: string;
    key: string;
    origin: CitationCheckOrigin;
  }) => {
    runIdRef.current += 1;
    const runId = runIdRef.current;
    if (origin === "manual") {
      askedKeyRef.current = key;
    }
    checkedRef.current.add(key);
    if (checkedRef.current.size > MAX_REMEMBERED_CHECKS) {
      const oldest = checkedRef.current.values().next();
      if (!oldest.done) {
        checkedRef.current.delete(oldest.value);
      }
    }
    setState((current) => ({
      results: current.results,
      pending:
        origin === "automatic" && current.pending?.origin === "manual"
          ? current.pending
          : { runId, citation, origin },
    }));
    // Each answer carries the paragraph it is about, so one that lands after
    // a newer check started is still a true answer: it joins the stack rather
    // than replacing what the writer is looking at.
    const settle = (result: CitationCheckResult) => {
      const askedKey = askedKeyRef.current;
      setState((current) => ({
        results:
          origin === "automatic"
            ? withAutomaticResult({
                results: current.results,
                result,
                askedKey,
              })
            : withResult(current.results, result),
        pending: current.pending?.runId === runId ? null : current.pending,
      }));
    };
    const clearPending = () => {
      setState((current) => ({
        results: current.results,
        pending: current.pending?.runId === runId ? null : current.pending,
      }));
    };

    // `language` is left out: the app knows the reader's locale, not the
    // language of the sentence, and the two differ often enough that guessing
    // would be worse than the decision's own language, which is what the
    // endpoint falls back to.
    const checked = await Result.tryPromise(
      async () => await requestCitationCheck({ cited, claim }),
    );
    if (Result.isError(checked)) {
      const failure = citationCheckFailureOf(checked.error.cause);
      // A refusal is the server's answer, not a request that went wrong.
      if (failure.type !== "refused") {
        getAnalytics().captureError(checked.error, {
          fingerprintKey: "citationCheck.request:failure",
          scope: {
            type: "request",
            method: "POST",
            routeTemplate: "/v1/case/citations/check",
          },
        });
      }
      // An automatic check is quiet about its own failure: the writer did not
      // ask for it, so a red card over their draft would be noise. The next
      // edit to the sentence asks again under a new key.
      if (origin === "automatic") {
        clearPending();
        return;
      }
      switch (failure.type) {
        case "failed":
          settle({ key, blockId, status: "failed", citation });
          return;
        case "refused":
        case "unexpected":
          settle({
            key,
            blockId,
            status: "refused",
            citation,
            refusal: failure.refusal,
          });
          return;
        default:
          failure satisfies never;
          panic("Unhandled citation-check failure");
      }
    }
    settle(resultOf({ answer: checked.value, blockId, citation, claim, key }));
  };

  return {
    state,
    runSelected: async ({ blockId, citation, claim }) => {
      const key = citationCheckKey({ citation, claim });
      if (claim.length > CITATION_CHECK_CLAIM_MAX_CHARS) {
        askedKeyRef.current = key;
        setState(({ pending, results }) => ({
          results: withResult(results, {
            key,
            blockId,
            status: "refused",
            citation,
            refusal: { reason: "selection_too_long" },
          }),
          pending,
        }));
        return;
      }
      await run({
        blockId,
        citation,
        cited: { as: CITED_AS.REFERENCE, citation },
        claim,
        key,
        origin: "manual",
      });
    },
    runLinked: async ({ citation, claim, decisionId, threadId }) => {
      await run({
        blockId: null,
        citation,
        cited: { as: CITED_AS.LINK, decisionId, threadId },
        claim,
        key: citationCheckKey({ citation: decisionId, claim }),
        origin: "manual",
      });
    },
    runChosen: async ({ decisionId, result }) => {
      // Same key: the choice's answer replaces the list it was made from.
      await run({
        blockId: result.blockId,
        citation: result.citation,
        cited: {
          as: CITED_AS.REFERENCE,
          citation: result.citation,
          chosenDecisionId: decisionId,
        },
        claim: result.claim,
        key: result.key,
        origin: "manual",
      });
    },
    runSettledParagraph: async ({ blockId, paragraphText }) => {
      askedKeyRef.current = null;
      const decision = decideAutomaticCitationCheck({
        checked: checkedRef.current,
        paragraphText,
      });
      if (decision.type === "skip") {
        return;
      }
      await run({
        blockId,
        citation: decision.citation,
        cited: { as: CITED_AS.REFERENCE, citation: decision.citation },
        claim: decision.claim,
        key: decision.key,
        origin: "automatic",
      });
    },
    dismiss: () => {
      askedKeyRef.current = null;
      setState({ results: [], pending: null });
    },
  };
};
