/**
 * How a public decision read's address reached the decision it returned.
 *
 * A publisher can serve part of a decision under an id of its own, such as
 * written reasons published apart from their ruling. Once the ruling holds
 * that part, the part's standalone row is absorbed into it, and a read of the
 * old id or slug returns the ruling with this resolution, so a client can
 * move to the ruling's address and to the part inside it.
 *
 * One decision can also be stored twice. One copy is then the decision's own
 * address, and a read of the other copy's id or slug returns that one.
 *
 * Two publishers can also serve one official document, one of them without
 * its text. The textless row is absorbed into the one holding the text, and
 * a read of its old address returns that decision: the same document, whose
 * blocks carry the same anchors.
 */
export const DECISION_READ_RESOLUTION = {
  /** The address names the returned decision itself. */
  DIRECT: "direct",
  /** The address names a supplement absorbed into the returned decision. */
  ABSORBED_SUPPLEMENT: "absorbed-supplement",
  /** The address names a copy retired in favour of the returned decision. */
  RETIRED_COPY: "retired-copy",
  /**
   * The address names another publisher's row of the same document,
   * absorbed into the returned decision.
   */
  ABSORBED_SAME_DOCUMENT: "absorbed-same-document",
} as const;

export type DecisionReadResolution<TDecisionId extends string = string> =
  | { type: typeof DECISION_READ_RESOLUTION.DIRECT }
  | {
      type: typeof DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT;
      /** The absorbed row the address named. */
      absorbedDecisionId: TDecisionId;
      /**
       * The prefix the supplement's block anchors carry in the returned
       * decision's document: an anchor into the old row, prefixed, names the
       * same block.
       */
      anchorPrefix: string;
    }
  | {
      type: typeof DECISION_READ_RESOLUTION.RETIRED_COPY;
      /**
       * The copy the address named. Its document is its own, so an anchor
       * into it names nothing in the returned decision's document.
       */
      retiredDecisionId: TDecisionId;
    }
  | {
      type: typeof DECISION_READ_RESOLUTION.ABSORBED_SAME_DOCUMENT;
      /**
       * The absorbed row the address named. An anchor into it names the
       * same block in the returned decision.
       */
      absorbedDecisionId: TDecisionId;
    };
