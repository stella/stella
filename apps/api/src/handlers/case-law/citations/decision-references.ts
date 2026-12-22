/**
 * What one decision cites, read off its own text and nothing else.
 *
 * Extraction finds the citations; this turns them into references: the
 * identity each one names, the words the citing sentence printed about the
 * cited decision, what the citation is doing, and the windows its treatment is
 * read from. Every value is a function of the decision's sections and the
 * publisher's procedural history, so the same document always yields the same
 * references in the same order, whatever is or is not stored anywhere.
 *
 * Storage is a projection of this: a citation row is one reference plus the
 * polarity the rules and reviews gave it and the resolver's answer.
 */

import * as v from "valibot";
import type { BrandSymbol } from "valibot";

import { readsUsReporterCitations } from "@stll/api-contract/us-reporter-citation";
import {
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifierType,
} from "@stll/legal-ast/decision-identifier";

import { classifyCitation } from "@/api/handlers/case-law/citation-kind";
import type {
  CitationKind,
  ProceduralKeys,
} from "@/api/handlers/case-law/citation-kind";
import type { extractCitations } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  citationKeyOf,
  normalizeDecisionIdentifierValue,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { extractContexts } from "@/api/handlers/case-law/polarity/context";
import type { CitationWindows } from "@/api/handlers/case-law/polarity/context";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationCourtCountry } from "@/api/lib/case-law/citation-court-country";
import type { CitationDecisionTypeHint } from "@/api/lib/case-law/citation-decision-type-hint";

type ExtractedCitation = ReturnType<typeof extractCitations>[number];

/** One typed identity a reference names, normalized for lookup. */
type DecisionReferenceIdentifier = {
  type: DecisionIdentifierType;
  normalizedValue: string;
};

/**
 * What the citing sentence says about the cited decision besides its
 * identity. Null is "the text did not say".
 */
export type DecisionReferenceHints = {
  court: string | null;
  /** The state the text marked the court as belonging to. */
  courtCountry: CitationCourtCountry | null;
  decisionType: CitationDecisionTypeHint | null;
  sheetNumber: string | null;
  /** `YYYY-MM-DD`. */
  decisionDate: string | null;
};

export type DecisionReference = {
  /**
   * Position in the decision's extraction order, from zero. Extraction is a
   * pure function of the sections, so a document keeps its indexes.
   */
  index: number;
  /** The citation as the text prints it. */
  printed: string;
  /**
   * The normalized key of the printed form: what reviews are keyed by and what
   * the legacy docket bridge resolves through. Null when the text does not
   * canonicalize, which also leaves the reference out of resolution.
   */
  citationKey: CitationKey | null;
  /** The identity the reference resolves through. */
  identifiers: readonly [DecisionReferenceIdentifier];
  kind: CitationKind;
  hints: DecisionReferenceHints;
  /** The section the citation was found in; null when not located. */
  sectionIndex: number | null;
  /** The one extraction used for treatment, cited-part hints, and evidence. */
  polarityWindows: CitationWindows | null;
};

type DecisionReferences = {
  citingDecisionId: SafeId<"caseLawDecision">;
  references: readonly DecisionReference[];
};

type DeriveDecisionReferencesOptions = {
  language?: string | undefined;
  citingDecisionId: SafeId<"caseLawDecision">;
  citingJurisdiction?: string | undefined;
  citations: readonly ExtractedCitation[];
  /** The publisher's statement of the case's own procedural history. */
  proceduralKeys: ProceduralKeys;
  sections: { text: string }[];
};

type CitationReferenceIdentityOptions = Pick<
  ExtractedCitation,
  "citationText" | "identifierType" | "identifierValue"
> & {
  citedCourtCountry: string | null;
  citingJurisdiction?: string | undefined;
};

const citationKeyBrand = Symbol("CitationKey");
const citationKeySchema = v.pipe(v.string(), v.brand(citationKeyBrand));

// Drizzle declarations need a public name for the brand without exposing its symbol.
export type CitationKeyMarker = {
  [BrandSymbol]: v.InferOutput<typeof citationKeySchema>[typeof BrandSymbol];
};

/** A canonical key for a citation row, separate from a decision's key. */
export type CitationKey = string & CitationKeyMarker;

/** The stored citation identity, shared by ingestion and reconciliation. */
export const citationReferenceIdentity = ({
  citationText,
  identifierType,
  identifierValue,
  citedCourtCountry,
  citingJurisdiction,
}: CitationReferenceIdentityOptions) => {
  const docketJurisdiction =
    identifierType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER
      ? (citedCourtCountry ?? citingJurisdiction)
      : undefined;
  const usesUsDocketKey = readsUsReporterCitations(docketJurisdiction);
  const key = citationKeyOf(citationText, docketJurisdiction);
  return {
    citationKey: key === null ? null : v.parse(citationKeySchema, key),
    normalizedValue: usesUsDocketKey
      ? normalizeDecisionIdentifierValueIn(
          docketJurisdiction,
          identifierType,
          identifierValue,
        )
      : normalizeDecisionIdentifierValue(identifierType, identifierValue),
    usesUsDocketKey,
  };
};

/**
 * One decision's references, in extraction order. Pure: the citing decision's
 * identity is carried, never looked up.
 */
export const deriveDecisionReferences = ({
  language,
  citingDecisionId,
  citingJurisdiction,
  citations,
  proceduralKeys,
  sections,
}: DeriveDecisionReferencesOptions): DecisionReferences => ({
  citingDecisionId,
  references: citations.map((citation, index) => {
    const { citationKey, normalizedValue } = citationReferenceIdentity({
      ...citation,
      citingJurisdiction,
    });
    const windows = extractContexts(
      sections,
      citation.citationText,
      citation.sectionIndex,
    );
    const kind = classifyCitation({
      language,
      identifierType: citation.identifierType,
      citationText: citation.citationText,
      citationKey,
      proceduralKeys,
      context: windows?.contexts[0] ?? null,
    });
    return {
      index,
      printed: citation.citationText,
      citationKey,
      identifiers: [
        {
          type: citation.identifierType,
          normalizedValue,
        },
      ],
      kind,
      hints: {
        court: citation.citedCourtHint,
        courtCountry: citation.citedCourtCountry,
        decisionType: citation.citedDecisionTypeHint,
        sheetNumber: citation.citedSheetNumber,
        decisionDate: citation.citedDecisionDate,
      },
      sectionIndex: citation.sectionIndex,
      polarityWindows: windows,
    };
  }),
});
