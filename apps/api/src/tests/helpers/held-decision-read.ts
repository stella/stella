import type { DecisionTextIncompleteReason } from "@stll/api-contract/case-law-text-field";

/**
 * Whether a read the completion check held back still permits derived AI.
 * completeDecisionDocumentRead permits it only when the current snapshot
 * names no reason: a changed text (a fingerprint mismatch) keeps a clean
 * snapshot, a failed check has none, and `missing_text` names one.
 */
const HELD_READ_ALLOWS_DERIVED_AI = {
  not_published: false,
  redistribution_withheld: false,
  text_changed: true,
  gate_failed: false,
} as const satisfies Record<DecisionTextIncompleteReason, boolean>;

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
  bodyUnavailableReason: "unavailable" as const,
  textIncompleteReason: reason,
  textWithheldReason: null,
  allowsDerivedAi: HELD_READ_ALLOWS_DERIVED_AI[reason],
});
