import {
  DECISION_BODY_UNAVAILABLE_REASON,
  type DecisionBodyUnavailableReason,
  type DecisionTextIncompleteReason,
} from "@stll/api-contract/case-law-text-field";

/**
 * What withheldDecisionRead reports of a read the completion check held back
 * for each reason. Derived AI stays permitted only when the current snapshot
 * names no reason: a changed text (a fingerprint mismatch) keeps a clean
 * snapshot, a failed check has none, and a decision that left the corpus or
 * whose source stopped redistribution names one.
 */
const HELD_READ = {
  not_published: {
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.leftCorpus,
  },
  redistribution_withheld: {
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.withheld,
  },
  text_changed: {
    allowsDerivedAi: true,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.readFailed,
  },
  gate_failed: {
    allowsDerivedAi: false,
    bodyUnavailableReason: DECISION_BODY_UNAVAILABLE_REASON.readFailed,
  },
} as const satisfies Record<
  DecisionTextIncompleteReason,
  {
    allowsDerivedAi: boolean;
    bodyUnavailableReason: DecisionBodyUnavailableReason;
  }
>;

/** The fields withheldDecisionRead leaves of a read held back for `reason`. */
export const heldDecisionReadState = (
  reason: DecisionTextIncompleteReason,
) => ({
  documentAst: null,
  fulltext: null,
  documentPending: false,
  documentReadFailed: false,
  documentUnavailable: true,
  hasDocument: false,
  bodyUnavailableReason: HELD_READ[reason].bodyUnavailableReason,
  textIncompleteReason: reason,
  textWithheldReason: null,
  aiUse: {
    text: HELD_READ[reason].allowsDerivedAi,
    publisherFields: HELD_READ[reason].allowsDerivedAi,
  },
});
