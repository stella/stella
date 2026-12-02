import { decisionBodyContent } from "@stll/decision-reader/reader-text-pieces.logic";
import { buildFulltextParagraphBlocks } from "@stll/legal-ast/case-law-reader";

import type { Decision } from "@/state/case-law";
import { plainTextBlocks, readerBlocks } from "@/state/decision-document";
import type { ReaderBlock } from "@/state/decision-document";
import { isWebUrl } from "@/state/links";

/**
 * A decision as the reader's web view draws it, all of it plain data: what
 * the decision is, its headnote, its text in blocks, and the publisher's page.
 * The app's words come in already translated, since the web view has no
 * catalogue of its own.
 */
export type DecisionPage = {
  readonly caseNumber: string;
  /** Court, kind and date, in that order, those the decision has. */
  readonly details: readonly string[];
  readonly ecli: string | null;
  readonly headnote: { readonly label: string; readonly text: string } | null;
  readonly blocks: readonly ReaderBlock[];
  readonly bodyUnavailable: boolean;
  /** What the reader says when it has no text to show. */
  readonly unavailable: string;
  /** The publisher's own page for the decision, when it is a web address. */
  readonly source: { readonly label: string; readonly href: string } | null;
};

/** The app's words the page shows, in the person's language. */
type DecisionPageLabels = {
  readonly headnote: string;
  readonly textUnavailable: string;
  readonly openSource: string;
};

export const decisionPage = ({
  decision,
  decided,
  labels,
}: {
  decision: Decision;
  /** The decision's date as the person's locale writes it, or null. */
  decided: string | null;
  labels: DecisionPageLabels;
}): DecisionPage => {
  const body = decisionBodyContent({
    ast: decision.documentAst,
    caseNumberType: decision.caseNumberType,
    textFields: decision.textFields,
    fulltext: decision.fulltext,
  });
  const existing = readerBlocks(
    decision.blocks ?? decision.documentAst?.blocks ?? [],
    decision.sourceUrl,
  );
  // Preserve structured paragraphs already rendered on the phone; only an
  // empty judgment body gains the shared plaintext fallback.
  // A loose envelope was already renderable before canonical parsing was
  // introduced. Its nonempty mobile result remains authoritative.
  const preservedLegacy = decision.documentAst === null && existing.length > 0;
  let blocks = existing;
  if (!preservedLegacy && body.content.type === "fulltext") {
    blocks =
      decision.documentAst === null
        ? plainTextBlocks(body.content.text)
        : [
            ...existing,
            ...readerBlocks(
              buildFulltextParagraphBlocks(body.content.text),
              decision.sourceUrl,
            ),
          ];
  }
  return {
    caseNumber: decision.caseNumber,
    details: [decision.court, decision.decisionType, decided].filter(
      (detail): detail is string => detail !== null && detail !== "",
    ),
    ecli: decision.ecli,
    headnote:
      decision.headnote === null
        ? null
        : { label: labels.headnote, text: decision.headnote },
    blocks,
    bodyUnavailable: !preservedLegacy && body.content.type === "absent",
    unavailable: labels.textUnavailable,
    source:
      decision.sourceUrl === null || !isWebUrl(decision.sourceUrl)
        ? null
        : { label: labels.openSource, href: decision.sourceUrl.trim() },
  };
};
