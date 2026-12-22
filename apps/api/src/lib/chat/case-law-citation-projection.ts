import * as v from "valibot";

import { DOCTRINAL_TREATMENTS } from "@stll/api-contract/case-law-doctrine";
import { extractionWarningsSchema } from "@stll/api-contract/case-law-extraction-warnings";
import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import {
  CITATION_EVIDENCE_INCOMPLETE_REASONS,
  CITATION_TEXT_INCOMPLETE_REASONS,
  DECISION_TEXT_WITHHELD_REASON,
} from "@stll/api-contract/case-law-text-field";
import { CITATION_TRACKINGS } from "@stll/api-contract/citation-tracking";
import { CITATION_PASSAGE_MENTIONS } from "@stll/legal-ast/citation-passage";

import {
  CITATION_POLARITY_SOURCES,
  CITATION_READ_DIRECTIONS,
  CITATION_TREATMENTS,
  SERVED_CITED_PARTS,
} from "../case-law/citation-vocabulary";
import { caseNumberTypeProjection } from "./case-law-result-projections";
import { DECISION_REVIEWS_PROJECTION } from "./decision-review-projection";
import { contentText, passthroughId, publicUrl } from "./projection-fields";

/**
 * read_case_law_citations. Source of truth: `handleReadCaseLawCitationsTool`
 * (`stella-tools.ts`) mapping `readGatedDecisionCitations`. All ids are public
 * case-law corpus ids (citation, decision). `passage` is publisher decision
 * text, withheld where the source bars derived AI use.
 */
export const READ_CASE_LAW_CITATIONS_PROJECTION = v.strictObject({
  appealReviews: DECISION_REVIEWS_PROJECTION,
  // Tracking describes link support, never the completeness of a page.
  tracking: v.picklist(CITATION_TRACKINGS),
  // Their citations by number stay text, so one without a decision is not missing.
  linkedOnlyByEcli: v.pipe(
    v.array(v.picklist(CASE_LAW_JURISDICTIONS)),
    v.maxLength(CASE_LAW_JURISDICTIONS.length),
  ),
  doctrineAvailability: v.picklist(["available", "unavailable"]),
  doctrine: v.optional(
    v.picklist(DOCTRINAL_TREATMENTS.filter((value) => value !== "not_stated")),
  ),
  polarity: v.optional(v.picklist(CITATION_TREATMENTS)),
  // Echoed, like `doctrine` and `polarity`, when the passage filter ran, with
  // how many citations the page read before it did.
  passageQuery: v.optional(v.string()),
  scannedCitations: v.optional(v.number()),
  // The decision the citations were read from, echoed so a paged reply still
  // says what it is about.
  decisionId: passthroughId(),
  direction: v.picklist(CITATION_READ_DIRECTIONS),
  // Opaque citation-id cursor, base64url-encoded.
  nextCursor: v.nullable(passthroughId()),
  citations: v.array(
    v.strictObject({
      citationId: passthroughId(),
      citationText: v.nullable(v.string()),
      textIncompleteReason: v.nullable(
        v.picklist(CITATION_TEXT_INCOMPLETE_REASONS),
      ),
      evidenceIncompleteReason: v.nullable(
        v.picklist(CITATION_EVIDENCE_INCOMPLETE_REASONS),
      ),
      textWithheldReason: v.nullable(
        v.literal(DECISION_TEXT_WITHHELD_REASON.SOURCE_LICENCE),
      ),
      // The classified reading, or `unclassified` where there is none: a row
      // the classifier never reached and one it could not answer for are both
      // the absence of a reading, never a neutral one.
      polarity: v.picklist(CITATION_TREATMENTS),
      doctrine: v.nullable(v.picklist([...DOCTRINAL_TREATMENTS, "unread"])),
      polarityEvidence: v.nullable(
        v.strictObject({
          source: v.nullable(v.picklist(CITATION_POLARITY_SOURCES)),
          ruleId: v.nullable(passthroughId()),
          classifierVersion: v.nullable(v.string()),
          excerpt: v.nullable(contentText()),
        }),
      ),
      citedPart: v.nullable(v.picklist(SERVED_CITED_PARTS)),
      // Null for a citation the corpus holds no decision for.
      decision: v.nullable(
        v.strictObject({
          // Nullable for the same reason as search_case_law's `url`.
          url: v.nullable(publicUrl()),
          source_url: v.optional(publicUrl()),
          caseNumber: v.string(),
          caseNumberType: caseNumberTypeProjection,
          citationAuthority: v.number(),
          court: v.string(),
          decisionDate: v.nullable(v.string()),
          decisionId: passthroughId(),
          decisionType: v.nullable(v.string()),
          resourceName: passthroughId(),
        }),
      ),
      // Extraction defects in the citing decision's stored text.
      extractionWarnings: extractionWarningsSchema,
      // An excerpt of the citing paragraph, by AST anchor. Null where none is
      // available. `truncated` says the block was longer than the excerpt;
      // `mention` says whether the document left a choice of paragraph, in
      // which case `polarity` may have been read from another one.
      passage: v.nullable(
        v.strictObject({
          anchorId: passthroughId(),
          text: contentText(),
          truncated: v.boolean(),
          mention: v.picklist(CITATION_PASSAGE_MENTIONS),
          evidenceQuote: v.optional(v.string()),
          evidenceAnchorId: v.optional(v.nullable(passthroughId())),
        }),
      ),
    }),
  ),
});
