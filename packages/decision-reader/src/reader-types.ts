import type { DecisionBodySource } from "@stll/api-contract/case-law-body-source";
import type { CourtSentenceRecord } from "@stll/api-contract/case-law-court-sentences";
import type { CourtTierLabel } from "@stll/api-contract/case-law-court-tiers";
import type { CaseLawDecisionLanguageAlternate } from "@stll/api-contract/case-law-decision-route";
import type { DecisionJudgeRole } from "@stll/api-contract/case-law-judges";
import type {
  DecisionBodyUnavailableReason,
  ReadDecisionTextFields,
} from "@stll/api-contract/case-law-text-field";
import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";
import type { ProvisionWordingOnDay } from "@stll/api-contract/provision-wording-on-day";
import type { SourceAttribution } from "@stll/api-contract/source-attribution";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import type { HeadingLevel } from "@stll/legal-ast/document-ast";
import type { TextGap } from "@stll/legal-ast/inline";
import type { ProvisionWordingChoice } from "@stll/legal-ast/provision-wording";
import type { PreviewBlock } from "@stll/legal-ast/statute-list";

import type { ReaderCitationTreatment } from "./citation-treatment";
import type { StatuteCitationAnchor } from "./fallback-legal-anchors";
import type { ProvisionAnchorSource } from "./provision-anchors";

export type ReaderDecision = {
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  country: string;
  court: string;
  courtAbbreviation: string | null;
  courtTier: CourtTierLabel;
  /** Absent where no court publishes sentences of its own about it. */
  courtLegalSentences?: readonly CourtSentenceRecord[] | undefined;
  documentAst: unknown;
  documentPending: boolean;
  documentReadFailed: boolean;
  documentUnavailable: boolean;
  /** Older API tasks and cached responses omit this during rollout. */
  bodyUnavailableReason?: DecisionBodyUnavailableReason | null | undefined;
  fulltext: string | null;
  id: string;
  judges: readonly {
    name: string;
    role: DecisionJudgeRole;
    judgeId: string | null;
    portrait: { url: string; attribution: string } | null;
  }[];
  language: string;
  source?: { adapterKey: string };
  sourceAttributionUrl: string | null;
  sourceAttribution?: SourceAttribution | null | undefined;
  /** Older API tasks and cached host responses omit provenance during rollout. */
  bodySource?: DecisionBodySource;
  textFields: ReadDecisionTextFields;
};

export type CitedDecisionTarget = {
  courtAbbreviation?: string | null | undefined;
  sourceUrl?: string | null | undefined;
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  ecli: string | null;
  country: string;
  court: string;
  decisionDate: string | null;
  decisionType?: string | null | undefined;
  id: string;
  language: string | null;
  languageAlternates: readonly CaseLawDecisionLanguageAlternate[] | null;
  slug: string | null;
};
/**
 * A citation the corpus could not resolve to a held decision: the citing
 * text's words and where they sit, nothing more.
 */
export type UnresolvedCitationAnchorSource = {
  citationText: string;
  id: string;
  sectionIndex?: number | null | undefined;
};
export type CitationAnchorSource = {
  citationText: string;
  decision: CitedDecisionTarget;
  id: string;
  sectionIndex?: number | null | undefined;
  treatment: ReaderCitationTreatment;
};

export type ProvisionViewPayload = {
  documentId: string;
  eli: string;
  jurisdiction: string;
  anchorId: string;
  wording: ProvisionWordingChoice;
  highlightAnchorId?: string | undefined;
  provisionLabel: string;
  statuteTitle: string;
  versionValidFrom: string | null;
  versionCount: number;
  decisionContext?:
    | { court: string; caseNumber: string; appliedDocumentId: string }
    | undefined;
};
export type ProvisionPreviewData = {
  documentId: string;
  anchorId: string;
  citedAnchorId: string | null;
  /** Absent on a page of a server that does not send it; see the MCP output. */
  wordingOnDay?: ProvisionWordingOnDay | undefined;
  language: string;
  headings: readonly { anchorId: string; level: HeadingLevel; text: string }[];
  heading: {
    id: string;
    anchorId: string;
    level: HeadingLevel;
    text: string;
    gaps?: PreviewBlock["gaps"];
  } | null;
  blocks: readonly PreviewBlock[];
  /** Words missing in the act or the part around the blocks. */
  otherGaps?: readonly (TextGap & { anchorId: string | null })[] | undefined;
};
export type CitedStatuteTarget = {
  document: {
    country: string;
    eli: string | null;
    id: string;
    slug: string | null;
    versionValidFrom: string | null;
  };
  statuteTitle: string;
};
export type CitedProvisionTarget = {
  windowEnd: LegislationWindowEnd;
  document: CitedStatuteTarget["document"];
  /** A citation is read for a day, never for a wording picked off a page. */
  payload: ProvisionViewPayload & {
    wording: Extract<ProvisionWordingChoice, { type: "on_day" }>;
  };
  preview: ProvisionPreviewData | null;
};
export type ExternalDecisionProvisionAnchor = ProvisionAnchorSource<{
  href: string;
}>;
export type DecisionProvisionAnchor =
  ProvisionAnchorSource<CitedProvisionTarget>;
export type DecisionStatuteCitationAnchor = StatuteCitationAnchor & {
  target: CitedStatuteTarget;
};
