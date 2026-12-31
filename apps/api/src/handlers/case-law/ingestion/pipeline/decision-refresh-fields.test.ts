import { expect, test } from "bun:test";

import {
  DECISION_TEXT_FIELD_KEYS,
  type DecisionTextFieldKey,
} from "@stll/api-contract/case-law-text-field";
import {
  CORRECTABLE_DECISION_FIELDS,
  type CorrectableDecisionField,
} from "@stll/case-law-ingestion-core/ingestion-types";

import type { RefreshComparedColumn } from "./corpus-mirror";
import type { DecisionWritePlan } from "./decision-plan";
import type {
  describeDecisionRow,
  describeRowUpdateTx,
} from "./decision-row-update";

type Update = Awaited<ReturnType<typeof describeRowUpdateTx>>["set"];
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type Description = ReturnType<typeof describeDecisionRow>;
type RefreshField =
  | KeysOfUnion<Update>
  | RefreshComparedColumn
  | keyof DecisionWritePlan["docketColumns"]
  | KeysOfUnion<Description["columns"]>
  | KeysOfUnion<Description["provenance"]>;
type Policy = {
  [K in RefreshField]: K extends CorrectableDecisionField
    ? "correctable"
    : | "required"
      | "identity"
      | "derived"
      | "document"
      | "provenance"
      | "metadata"
      | "withdrawal";
};

// Covers the actual Drizzle set, including columns present on only one side
// of a guarded write, so a new column needs an answer here before it compiles.
const fields = {
  caseNumber: "required",
  caseNumberType: "required",
  court: "required",
  country: "required",
  language: "required",
  sourceDocumentId: "identity",
  fallbackIdentityKey: "identity",
  fallbackCohortKey: "identity",
  fallbackPublicationHash: "identity",
  fallbackContentHash: "identity",
  fallbackDocumentHash: "identity",
  courtId: "derived",
  citationKey: "derived",
  docketFamilyKey: "derived",
  languageGroupKey: "derived",
  ecli: "correctable",
  sheetNumber: "correctable",
  decisionDate: "correctable",
  decisionType: "correctable",
  sourceUrl: "correctable",
  documentUrl: "correctable",
  metadata: "metadata",
  nssReporterNumber: "derived",
  nssReporterYear: "derived",
  nssReporterIssue: "derived",
  nssKeywordSearchCode: "derived",
  nssRegistryCaseNumber: "derived",
  nssRegistryReferral: "derived",
  nssRegistryReferralDate: "derived",
  nssRegistryAgainstCases: "derived",
  nssRegistryStatus: "derived",
  nssRegistryAnnotation: "derived",
  fulltext: "document",
  sections: "document",
  documentAst: "document",
  extractionWarnings: "document",
  corpusMirrorStatus: "document",
  textS3Key: "document",
  normalizedS3Key: "document",
  astS3Key: "document",
  contentHash: "document",
  fulltextBytes: "document",
  textWithdrawnAt: "withdrawal",
  parserVersion: "provenance",
  citationExtractionVersion: "provenance",
  sourceRaw: "provenance",
  sourceRawS3Key: "provenance",
  sourceRawContentType: "provenance",
  sourceRawPartPresence: "provenance",
  sharedTextRuleEpoch: "provenance",
  sharedTextRuleVersions: "provenance",
  sharedTextRuleEvidence: "provenance",
  sourceHash: "provenance",
  sourceHashVersion: "provenance",
  sourceObservedAt: "provenance",
  sourceObservationHash: "provenance",
  sourceObservationOrder: "provenance",
  updatedAt: "provenance",
} as const satisfies Policy;

const text = {
  abstract: "preserve-on-parse-failure",
  headnote: "preserve-on-parse-failure",
  legalSentence: "preserve-on-parse-failure",
  summary: "preserve-on-parse-failure",
} as const satisfies Record<DecisionTextFieldKey, "preserve-on-parse-failure">;

test("each correctable publisher value has a refresh column", () => {
  expect(
    Object.entries(fields)
      .filter(([, policy]) => policy === "correctable")
      .map(([key]) => key)
      .toSorted(),
  ).toEqual(CORRECTABLE_DECISION_FIELDS.toSorted());
  expect(Object.keys(text).toSorted()).toEqual(
    DECISION_TEXT_FIELD_KEYS.toSorted(),
  );
});
