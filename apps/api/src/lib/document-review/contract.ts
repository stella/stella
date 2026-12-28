import type { ReviewReplacement } from "@stll/api-contract/review-replacements";

// Plain vocabulary shared by the document-review engine and the surfaces that
// read a run. Plain types, not route schemas: the engine runs from handlers
// and from a background worker, and lib may not import a handler slice. The
// wire schemas in `handlers/document-reviews/schemas.ts` are bound to these
// types, so a request-shape change that stops matching the engine fails
// typecheck there.

// How consistently the reference passages agreed about a position. `single` is
// the degenerate one-passage-source case, normalized after the model answers.
export const REFERENCE_CONSENSUS_VALUES = [
  "single",
  "consistent",
  "mixed",
] as const;
export type ReferenceConsensus = (typeof REFERENCE_CONSENSUS_VALUES)[number];

// A party to the target document, as the document itself names the role
// (Purchaser, Seller, Landlord, Licensee) and, when stated, the party.
export type ReviewParty = { role: string; name: string | null };

// Whose interest a reference comparison judges. A difference between two
// drafts has no direction on its own: "the cap is lower" is bad for a buyer
// and good for a seller. The side is one of the target's own parties, not a
// fixed vocabulary: a lease has a landlord, a licence a licensee. `neutral`
// means no side was chosen, and the comparison then reports impact as
// `unknown`.
export type ReviewPerspective =
  { type: "neutral" } | ({ type: "party" } & ReviewParty);

export const NEUTRAL_PERSPECTIVE: ReviewPerspective = { type: "neutral" };

// Bounds on what a client or the model may put in a party. A role is a
// defined term of a few words; a name is one legal entity.
export const REVIEW_PARTY_ROLE_MAX_LENGTH = 80;
export const REVIEW_PARTY_NAME_MAX_LENGTH = 200;
/** Parties the proposal pass reports at most; a contract with more sides
 *  than this is not a two-document comparison. */
export const REVIEW_PARTIES_MAX = 8;

// Something the reference document covers that the proposal pass deliberately
// did not turn into a position — deal mechanics, structural differences
// between a preliminary and a final agreement, party and schedule particulars.
// Reported rather than dropped: a checklist that silently omits half the
// document reads as if the other half were compliant.
export type ReviewSkippedTerm = { subject: string; reason: ReviewSkipReason };

/** What one source lost to a model's request budget. Sizes only, never text. */
export type ReviewWithheldSource = {
  fileFieldId: string;
  passagesCut: number;
  charactersWithheld: number;
  charactersTotal: number;
};

/**
 * Why a subject was read and not compared.
 *
 * Coded, not prose: the reasons the prompt itself hands the model are decided
 * here and rendered in the reader's language, so a Czech reviewer is not told
 * "deal-specific value" in English. `other` carries the model's own words,
 * which follow the document rather than the interface.
 *
 * `lower-weight` is the reason the checklist's own size produces: the term is
 * comparable and was simply outweighed by the ones that fit under the
 * proposal cap.
 */
export type ReviewSkipReason =
  | { kind: "deal-specific-value" }
  | { kind: "structural" }
  | { kind: "lower-weight" }
  | { kind: "other"; text: string };

export const REVIEW_SKIP_SUBJECT_MAX_LENGTH = 256;
export const REVIEW_SKIP_REASON_MAX_LENGTH = 300;
/** Skips the proposal pass reports at most. Enough to show the reviewer the
 *  shape of what was left out; it is not an inventory of the document. */
export const REVIEW_SKIPPED_MAX = 40;

/** The role and, when known, the party, as one phrase: "the Purchaser
 *  (Example Holdings a.s.)". */
export const perspectivePartyPhrase = (party: ReviewParty): string =>
  party.name === null
    ? `the ${party.role}`
    : `the ${party.role} (${party.name})`;

// Which way a position's difference cuts for the chosen side.
export const REFERENCE_IMPACTS = [
  "favourable",
  "unfavourable",
  "neutral",
  "unknown",
] as const;
export type ReferenceImpact = (typeof REFERENCE_IMPACTS)[number];

// How much a difference matters is a property of the position, not of the
// comparison: `PositionSeverity` on the position the finding answers is the
// one severity a reader sees.

// A folio block citation's navigable payload. Kept in the dependency-light
// contract module so persisted review findings (`run-contract.ts`) and delta /
// fix helpers do not pull in the AI extraction engine (`review-extract.ts`).
export type DocxFolioCitation = {
  blockId: string;
  text: string;
};

/** A cited block as the edit built on it needs it: with the content hash of
 *  the reading that cited it, `null` for a block the editor cannot rewrite. */
export type ReviewFixAnchor = DocxFolioCitation & {
  blockContentHash: string | null;
};

/**
 * The one-click redline a finding carries, derived from its delta. Replacing a
 * whole paragraph names the content it replaces: unlike a find-and-replace,
 * nothing else in the edit would notice that the paragraph has changed.
 * Matches the folio editor's AI-edit op vocabulary (`packages/folio` ai-edits/types.ts).
 */
export type GroundedReviewFix =
  | ({ kind: "replaceInBlock" } & ReviewReplacement)
  | { kind: "replaceParagraphs"; replacements: readonly ReviewReplacement[] }
  | {
      kind: "replaceBlock";
      blockId: string;
      text: string;
      blockContentHash: string;
    }
  | { kind: "insertAfterBlock"; blockId: string; text: string };

/**
 * A fix as a finding row holds it. Findings are kept for as long as their
 * document, and those written before whole-paragraph fixes named the content
 * they replace stay readable; such a fix is shown but never staged.
 */
export type StoredReviewFix =
  | GroundedReviewFix
  | {
      kind: "replaceBlock";
      blockId: string;
      text: string;
      blockContentHash?: never;
    };

/** A fix as a reader of the review sees it. The hash guarding a whole-paragraph
 *  fix belongs to the staged suggestion and says nothing to a reader. */
export type ReaderReviewFix =
  | Exclude<GroundedReviewFix, { kind: "replaceBlock" }>
  | { kind: "replaceBlock"; blockId: string; text: string };
