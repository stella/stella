import { panic } from "better-result";

import type { ReaderAnswerCitation } from "@stll/api-contract/reader-answers";
import { visibleDecisionParts } from "@stll/legal-ast/case-law-reader";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";

import { decisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import type { QueryView } from "@/lib/query-view.logic";

import { resolveParagraphReference } from "./paragraph-reference.logic";
import type { ResolvedParagraphReference } from "./paragraph-reference.logic";

const NO_BLOCKS: readonly Block[] = [];

// Both endpoints of a range must resolve inside its starting edition.
export const readerCitationView = ({
  primary,
  editions,
}: Pick<ReturnType<typeof visibleDecisionParts>, "primary" | "editions">) => {
  const byAnchor = new Map<string, readonly Block[]>();
  for (const blocks of [primary, ...editions.map((part) => part.blocks)]) {
    for (const block of blocks) {
      byAnchor.set(block.anchorId, blocks);
    }
  }
  return {
    blocksForAnchor: (anchorId: string): readonly Block[] =>
      byAnchor.get(anchorId) ?? NO_BLOCKS,
  };
};

export type ReaderCitationView = ReturnType<typeof readerCitationView>;

/** Another decision an answer cites, as far as the reader has read it. */
export type CitedDecisionRead =
  | { type: "pending" }
  | { type: "unavailable" }
  | {
      type: "loaded";
      decision: DecisionCitationMetadata;
      view: ReaderCitationView;
    };

/** A cited decision's read, parsed once for every citation into it. */
export const citedDecisionRead = (
  view: QueryView<PublicCaseLawDecision, unknown>,
): CitedDecisionRead => {
  switch (view.type) {
    case "pending":
      return { type: "pending" };
    case "error":
    case "empty":
      return { type: "unavailable" };
    case "items":
      return {
        type: "loaded",
        decision: decisionCitationMetadata(view.items),
        view: readerCitationView(
          visibleDecisionParts(
            parseDocumentAst(view.items.documentAst),
            view.items.caseNumberType,
          ),
        ),
      };
    default:
      view satisfies never;
      return panic("Unhandled cited decision query state");
  }
};

/** What an answer's citation draws: the chip kind and what that chip needs. */
export type ReaderAnswerCitationTarget =
  | { type: "paragraph"; reference: ResolvedParagraphReference }
  | {
      type: "decision";
      decision: DecisionCitationMetadata;
      paragraphNumber: number | null;
    }
  | { type: "pending" }
  | { type: "unresolved" };

type ResolveReaderAnswerCitationOptions = {
  citation: ReaderAnswerCitation;
  /** The decision being read, whose text is loaded. */
  decisionId: string;
  view: ReaderCitationView;
  formatNumber: (value: number) => string;
  readCitedDecision: (
    decisionId: ReaderAnswerCitation["decisionId"],
  ) => CitedDecisionRead;
};

/**
 * A paragraph of the decision being read previews from its loaded text; a
 * paragraph of another decision is cited as that decision, opened at the
 * paragraph. A paragraph the open text lacks resolves to nothing, as does a
 * decision whose read failed (the reader reports that failure itself).
 */
export const resolveReaderAnswerCitation = ({
  citation,
  decisionId,
  view,
  formatNumber,
  readCitedDecision,
}: ResolveReaderAnswerCitationOptions): ReaderAnswerCitationTarget => {
  if (citation.decisionId === decisionId) {
    const reference = resolveParagraphReference({
      blocks: view.blocksForAnchor(citation.paragraphId),
      formatNumber,
      range: {
        startAnchorId: citation.paragraphId,
        endAnchorId: citation.paragraphId,
      },
    });
    return reference === null
      ? { type: "unresolved" }
      : { type: "paragraph", reference };
  }
  const read = readCitedDecision(citation.decisionId);
  switch (read.type) {
    case "pending":
      return { type: "pending" };
    case "unavailable":
      return { type: "unresolved" };
    case "loaded": {
      const block = read.view
        .blocksForAnchor(citation.paragraphId)
        .find(({ anchorId }) => anchorId === citation.paragraphId);
      return {
        type: "decision",
        decision: {
          ...read.decision,
          // Native navigation follows the href, so the paragraph lives in it.
          readerUrl: `${read.decision.readerUrl}#${encodeURIComponent(citation.paragraphId)}`,
        },
        paragraphNumber:
          block?.type === "paragraph" ? (block.number ?? null) : null,
      };
    }
    default:
      read satisfies never;
      return panic("Unhandled cited decision read");
  }
};
