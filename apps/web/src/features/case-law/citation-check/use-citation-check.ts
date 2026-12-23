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

import { useState } from "react";

import { panic, Result } from "better-result";
import { createStore, useStore } from "zustand";
import type { StoreApi } from "zustand";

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
  citationCheckTransition,
  decideAutomaticCitationCheck,
  linkedCitationCheckKey,
  shownCitationChecks,
} from "@/features/case-law/citation-check/citation-check.logic";
import type {
  CitationCheckEvent,
  CitationCheckRun,
  CitationCheckRuns,
} from "@/features/case-law/citation-check/citation-check.logic";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { SafeId } from "@/lib/safe-id";

type CitationCheckRequest = Parameters<typeof api.case.citations.check.post>[0];

// A read posted as a body: an in-app affordance with no automation
// capability behind it.
const requestCitationCheck = async (
  body: CitationCheckRequest,
  signal?: AbortSignal,
) =>
  await invokeAppOnlyWrite("case-law.citations.check", async () =>
    unwrapApiResponse(
      await api.case.citations.check.post(
        body,
        signal === undefined ? undefined : { fetch: { signal } },
      ),
    ),
  );

/**
 * Who asked. An automatic check is a background read of what the writer is
 * typing, so a failure leaves the card as it was; a check the writer asked
 * for owes them an answer, including that it did not complete.
 */
type CitationCheckOrigin = "manual" | "automatic";

/** The endpoint's answer, so the card cannot drift from what the API sends. */
type CitationCheckAnswer = Awaited<ReturnType<typeof requestCitationCheck>>;
type CheckedAnswer = Extract<CitationCheckAnswer, { status: "checked" }>;
type AmbiguousAnswer = Extract<CitationCheckAnswer, { status: "ambiguous" }>;
type NotFoundAnswer = Extract<CitationCheckAnswer, { status: "not_found" }>;

/**
 * What the card shows for one finished check. `key` is also its list key.
 * An answer that lists decisions to choose from keeps the sentence it was
 * asked about, so choosing one checks that sentence against it; a check that
 * did not complete keeps all it asked, so it can be asked again.
 */
export type CitationCheckResult = {
  runId: number;
  key: string;
  blockId: string | null;
  origin: CitationCheckOrigin;
} & (
  | ({ status: "failed"; citation: string } & CitationCheckRequest)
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
  /** Newest started first: the card reads the first entry in full. */
  results: readonly CitationCheckResult[];
  /** The newest check still running. */
  pending: CitationCheckRun | null;
};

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
    result: Extract<CitationCheckResult, { status: "not_found" | "ambiguous" }>;
    decisionId: SafeId<"caseLawDecision">;
  }) => Promise<void>;
  /** Ask again what a check that did not complete asked. */
  runAgain: (
    result: Extract<CitationCheckResult, { status: "failed" }>,
  ) => Promise<void>;
  /** Check the paragraph the caret settled in, if it asks a new question. */
  runSettledParagraph: (request: {
    paragraphText: string;
    blockId: string | null;
  }) => Promise<void>;
  /** Ends the automatic checks still running; the answers given stay. */
  stopAutomatic: () => void;
  dismiss: () => void;
};

/**
 * How many (reference, sentence) pairs a session remembers asking about.
 * Every settled edit to a cited sentence mints one, so the set is capped and
 * the oldest entries drop out; re-asking about a paragraph the writer left
 * long ago costs one request, never a wrong answer.
 */
const MAX_REMEMBERED_CHECKS = 200;

type ResultOfArgs = {
  answer: Awaited<ReturnType<typeof requestCitationCheck>>;
  blockId: string | null;
  citation: string;
  claim: string;
  key: string;
  origin: CitationCheckOrigin;
  runId: number;
};

/** What the card shows for an answer the endpoint gave. */
const resultOf = ({
  answer,
  blockId,
  citation,
  claim,
  key,
  origin,
  runId,
}: ResultOfArgs): CitationCheckResult => {
  switch (answer.status) {
    case "not_found":
      return {
        runId,
        key,
        blockId,
        origin,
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
        runId,
        key,
        blockId,
        origin,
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
        runId,
        key,
        blockId,
        origin,
        status: "unavailable",
        citation,
        reason: answer.reason,
      };
    case "checked":
      return {
        runId,
        key,
        blockId,
        origin,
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

const NO_RUNS: CitationCheckRuns<CitationCheckResult> = {
  results: [],
  running: [],
  dismissedThrough: 0,
};

/** The checks one surface ran, held where they outlast the card. */
export type CitationCheckSession = {
  runs: StoreApi<CitationCheckRuns<CitationCheckResult>>;
  /** The keys already asked about; nothing is drawn from them. */
  checked: Set<string>;
  /** The automatic checks still running, to be ended together. */
  automatic: Set<AbortController>;
  nextRunId: () => number;
  /** The last id handed out; 0 before the first run. */
  lastRunId: () => number;
};

export const createCitationCheckSession = (): CitationCheckSession => {
  let lastRunId = 0;
  return {
    runs: createStore(() => NO_RUNS),
    checked: new Set(),
    automatic: new Set(),
    nextRunId: () => {
      lastRunId += 1;
      return lastRunId;
    },
    lastRunId: () => lastRunId,
  };
};

/** Checks that last as long as the component that runs them. */
export const useCitationCheck = (): CitationCheckController => {
  const [session] = useState(createCitationCheckSession);
  return useCitationCheckSession(session);
};

export const useCitationCheckSession = (
  session: CitationCheckSession,
): CitationCheckController => {
  const runs = useStore(session.runs);
  const dispatch = (event: CitationCheckEvent<CitationCheckResult>) =>
    session.runs.setState((held) => citationCheckTransition(held, event));

  const run = async ({
    blockId,
    citation,
    cited,
    claim,
    key,
    origin,
    signal,
  }: {
    blockId: string | null;
    /** The citation as the answer names it. */
    citation: string;
    /** What the endpoint resolves. */
    cited: CitationCheckRequest["cited"];
    claim: string;
    key: string;
    origin: CitationCheckOrigin;
    signal?: AbortSignal;
  }) => {
    const runId = session.nextRunId();
    session.checked.add(key);
    if (session.checked.size > MAX_REMEMBERED_CHECKS) {
      const oldest = session.checked.values().next();
      if (!oldest.done) {
        session.checked.delete(oldest.value);
      }
    }
    dispatch({ type: "started", run: { runId, key, citation } });
    const settle = (result: CitationCheckResult) => {
      dispatch({ type: "answered", result });
    };

    // `language` is left out: the app knows the reader's locale, not the
    // language of the sentence, and the two differ often enough that guessing
    // would be worse than the decision's own language, which is what the
    // endpoint falls back to.
    const checked = await Result.tryPromise(
      async () => await requestCitationCheck({ cited, claim }, signal),
    );
    if (signal?.aborted === true) {
      // It was never answered, so the sentence may be asked about again.
      session.checked.delete(key);
      dispatch({ type: "stopped", runId });
      return;
    }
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
        dispatch({ type: "stopped", runId });
        return;
      }
      switch (failure.type) {
        case "failed":
          settle({
            runId,
            key,
            blockId,
            origin,
            status: "failed",
            citation,
            cited,
            claim,
          });
          return;
        case "refused":
        case "unexpected":
          settle({
            runId,
            key,
            blockId,
            origin,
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
    settle(
      resultOf({
        answer: checked.value,
        blockId,
        citation,
        claim,
        key,
        origin,
        runId,
      }),
    );
  };

  return {
    state: shownCitationChecks(runs),
    runSelected: async ({ blockId, citation, claim }) => {
      const key = citationCheckKey({ citation, claim });
      if (claim.length > CITATION_CHECK_CLAIM_MAX_CHARS) {
        dispatch({
          type: "answered",
          result: {
            runId: session.nextRunId(),
            key,
            blockId,
            origin: "manual",
            status: "refused",
            citation,
            refusal: { reason: "selection_too_long" },
          },
        });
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
        key: linkedCitationCheckKey({ claim, decisionId }),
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
    runAgain: async ({ blockId, citation, cited, claim, key }) => {
      await run({ blockId, citation, cited, claim, key, origin: "manual" });
    },
    runSettledParagraph: async ({ blockId, paragraphText }) => {
      const decision = decideAutomaticCitationCheck({
        checked: session.checked,
        paragraphText,
      });
      if (decision.type === "skip") {
        return;
      }
      const controller = new AbortController();
      session.automatic.add(controller);
      await run({
        blockId,
        citation: decision.citation,
        cited: { as: CITED_AS.REFERENCE, citation: decision.citation },
        claim: decision.claim,
        key: decision.key,
        origin: "automatic",
        signal: controller.signal,
      });
      session.automatic.delete(controller);
    },
    stopAutomatic: () => {
      for (const controller of session.automatic) {
        controller.abort();
      }
    },
    dismiss: () => {
      dispatch({ type: "dismissed", through: session.lastRunId() });
    },
  };
};
