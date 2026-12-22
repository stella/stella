import {
  PROVISION_CITATION_TYPE,
  type ProvisionCitation,
} from "@stll/api-contract/provision-citation";

import { provisionClauses } from "./provision-clauses";

const CITATION_LEAD =
  /\b(?<article>art(?:t?\.|icol[oi]\b))(?=\s*(?:dal?\s+)?\d)|\b(?:legge|l\.)(?=\s+(?:n\.\s*)?\d)/giu;

// A law following an article supplies its instrument. Every article lead
// retains its own quotation through the same end, even across contractions.
export function* italianProvisionSpans(source: string) {
  for (const { start, text } of provisionClauses(source)) {
    // Semicolons separate references. Keep terminal dots, which may
    // belong to an abbreviated instrument at the end of a block.
    const trimmed = text.trimEnd();
    let end = trimmed.length;
    while (end > 0 && trimmed[end - 1] === ";") {
      end--;
    }
    const clause = trimmed.slice(0, end).trimEnd();
    let awaitingInstrument = false;
    for (const token of clause.matchAll(CITATION_LEAD)) {
      const article = token.groups?.["article"] !== undefined;
      if (!article && awaitingInstrument) {
        awaitingInstrument = false;
        continue;
      }
      awaitingInstrument = article;
      yield {
        type: PROVISION_CITATION_TYPE.UNVERIFIED,
        leadStart: start + token.index,
        clauseEnd: start + clause.length,
      } as const satisfies ProvisionCitation;
    }
  }
}
