/**
 * The typed judgment behind a citation check.
 *
 * "Does this decision say what the sentence cites it for?" is a reading, not
 * a piece of writing: the answer space is three findings and one passage, so
 * it goes to the decision model rather than a generative one. One request
 * carries both questions, because the relation and the passage it rests on
 * are one judgment and asking twice would let them disagree.
 *
 * The model chooses; it does not quote. The passage that comes back is the
 * one the request offered, verbatim, which is what makes it citable.
 */

import type { DecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import { checkedDocumentOf } from "@stll/api-contract/citation-check";
import type { CheckedDocument } from "@stll/api-contract/citation-check";

import {
  CITATION_RELATION_RUBRICS,
  readCitationRelation,
} from "@/api/handlers/case-law/citations/check.logic";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { sourceChoiceCriteria } from "@/api/lib/workflow/decisions/answer-questions";
import type { AnswerSource } from "@/api/lib/workflow/decisions/answer-questions";
import { decideWithoutRecovery } from "@/api/lib/workflow/decisions/decide";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import type { DecisionUsageMetering } from "@/api/lib/workflow/decisions/decision-usage";
import {
  choice,
  SYSTEM_ONE_MAX_CHOICE_OPTIONS,
} from "@/api/lib/workflow/decisions/system-one";

/** Stable decision name, for the decision log line and later replay. */
const CITATION_CHECK_DECISION_ID = "case-law.citation-check";

/** One reading; the transport already retries the statuses worth retrying. */
const REQUEST_TIMEOUT_MS = 15_000;

type Rubric = (typeof CITATION_RELATION_RUBRICS)[CheckedDocument];

const relationQuestion = ({ criteria, judge }: Rubric) =>
  choice(
    {
      task: "How does the text in `decision` stand to the statement in `claim`?",
      judge,
      language_note:
        "`claim` may be written in a language other than the decision's. Judge what it asserts, not how it is worded.",
    },
    criteria,
  );

export type CheckCitationDecisionOptions = {
  orgAIConfig: OrgAIConfig | null;
  /** The sentence the decision was cited for, in whatever language it is written. */
  claim: string;
  /** The claim's language when the caller knows it; the decision's otherwise. */
  claimLanguage: string;
  decision: {
    caseNumber: string;
    court: string;
    country: string;
    decisionDate: string | null;
    decisionTypeKind: DecisionTypeKind | null;
    language: string;
  };
  /** The decision's passages, in reading order or ranked against the claim. */
  sources: readonly AnswerSource[];
  usageMetering?: DecisionUsageMetering | undefined;
  /** Injected by tests; the organization's resolved model otherwise. */
  client?: DecisionModel | null | undefined;
};

export const checkCitationDecision = async ({
  claim,
  claimLanguage,
  client,
  decision,
  orgAIConfig,
  sources,
  usageMetering,
}: CheckCitationDecisionOptions) => {
  const document = checkedDocumentOf(decision.decisionTypeKind);
  const rubric = CITATION_RELATION_RUBRICS[document];
  const relation = relationQuestion(rubric);
  // The where-question offers one option per passage plus `__none`, so a
  // decision cut into more passages than a question may offer is judged
  // without naming the passage.
  const where =
    sources.length < SYSTEM_ONE_MAX_CHOICE_OPTIONS
      ? choice(
          {
            claim,
            task: "Which entry of `passages` carries the treatment you chose for `relation`? Choose `__none` when no single passage does.",
          },
          sourceChoiceCriteria(sources, rubric.noPassage),
        )
      : null;
  const state = {
    claim,
    claimLanguage,
    decision: {
      caseNumber: decision.caseNumber,
      court: decision.court,
      country: decision.country,
      decisionDate: decision.decisionDate ?? "unknown",
      // Whose voice `passages` speaks in, and the stated kind behind it.
      document,
      kind: decision.decisionTypeKind ?? "unknown",
      language: decision.language,
    },
    passages: sources.map((source) => ({ id: source.id, text: source.text })),
  };
  const shared = {
    id: CITATION_CHECK_DECISION_ID,
    orgAIConfig,
    // The claim is the member's own prose.
    dataClass: "customer",
    state,
    timeoutMs: REQUEST_TIMEOUT_MS,
    client,
    usageMetering,
  } as const;
  if (where === null) {
    const { decisions, model } = await decideWithoutRecovery({
      ...shared,
      questions: { relation },
    });
    return {
      model,
      result: readCitationRelation({
        relation: decisions.relation,
        where: null,
        sources,
      }),
    };
  }
  const { decisions, model } = await decideWithoutRecovery({
    ...shared,
    questions: { relation, where },
  });
  return {
    model,
    result: readCitationRelation({
      relation: decisions.relation,
      where: decisions.where,
      sources,
    }),
  };
};
