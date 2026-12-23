import type { CitationGap } from "./citation-details";
import { citationText } from "./citation-text";
import type { CitationText } from "./citation-text";
import { citedDraft } from "./cited-draft";
import type { CitationRequest, NoForm } from "./cited-draft";

export type { CitationGap } from "./citation-details";
export type { CitationRequest } from "./cited-draft";

/**
 * A citation, and whether it says all its style asks for:
 * - `complete`: every required detail is there.
 * - `incomplete`: the details in `missing` are not stated by the source, so
 *   `citation` is a start to finish by hand and never the finished form.
 * - `no-form`: the style defines no such form.
 */
export type CitationResult =
  | { type: "complete"; citation: CitationText }
  | {
      type: "incomplete";
      citation: CitationText;
      missing: readonly CitationGap[];
    }
  | NoForm;

/**
 * One source, cited at one place, in one style and form. A footnote's text
 * carries no closing period, so it also sits inside a sentence;
 * `closedCitation` adds it. A bibliography entry ends as its style ends it.
 */
export const formatCitation = (request: CitationRequest): CitationResult => {
  const cited = citedDraft(request);
  if (cited.type === "no-form") {
    return cited;
  }
  const { missing, parts } = cited.draft;
  const citation = citationText(parts);
  return missing.length === 0
    ? { type: "complete", citation }
    : { type: "incomplete", citation, missing };
};
