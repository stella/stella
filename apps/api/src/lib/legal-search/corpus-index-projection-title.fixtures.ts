import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  brandPersistedCaseLawDecisionId,
  brandPersistedCaseLawSourceId,
} from "@/api/lib/safe-id-boundaries";

export const TITLE_PROJECTION_MANIFESTS = [
  "case_law_v5",
  "case_law_v7",
  "case_law_v9",
] as const;

const LANGUAGES = {
  AUT: "de",
  BRA: "pt",
  ESP: "es",
  COE: "en",
  CZE: "cs",
  EU: "fr",
  GBR: "en",
  HUN: "hu",
  ITA: "it",
  POL: "pl",
  SVK: "sk",
  USA: "en",
} as const satisfies Record<CaseLawJurisdiction, string>;

export const TITLE_PROJECTION_FIXTURES = CASE_LAW_JURISDICTIONS.flatMap(
  (jurisdiction) => {
    const primary = {
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: `${jurisdiction} 92833/2029`,
    };
    const citations = [
      {
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: `[2029] ${jurisdiction} 92833`,
      },
      {
        type: DECISION_IDENTIFIER_TYPES.ECLI,
        value: `ECLI:${jurisdiction}:TEST:2029:92833`,
      },
      primary,
    ];
    const canonical = {
      documentId: brandPersistedCaseLawDecisionId(
        "0198e331-e578-7000-8000-000000000011",
      ),
      sourceId: brandPersistedCaseLawSourceId(
        "0198e331-e578-7000-8000-000000000012",
      ),
      jurisdiction,
      language: LANGUAGES[jurisdiction],
      documentType: "judgment",
      contentHash: "a".repeat(64),
      redactedAt: null,
      retiredAt: null,
      caseNumber: primary.value,
      caseNumberType: primary.type,
      identifiers: citations,
      court:
        jurisdiction === "USA"
          ? "Supreme Court of the United States"
          : `${jurisdiction} Test Court`,
      courtId: jurisdiction === "USA" ? "scotus" : null,
      decisionDate: "2029-03-26",
      ecli: null,
      metadata: null,
      courtSentences: [],
      provisionKeys: [],
      rankingSignals: {
        citationAuthorityBucket: 0,
        languageGroupKey: null,
        languageGroupShared: false,
      },
      vacatedFrom: null,
      sourceDescriptor: null,
    };
    const primaryFirst = { name: `${jurisdiction}:primary-first`, canonical };
    return jurisdiction === "USA"
      ? [primaryFirst]
      : [
          primaryFirst,
          {
            name: `${jurisdiction}:authority-first`,
            canonical: {
              ...canonical,
              identifiers: [
                ...citations,
                {
                  type: DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
                  value: `${jurisdiction}-92833`,
                },
              ],
            },
          },
        ];
  },
);
