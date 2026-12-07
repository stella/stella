import { describe, expect, test } from "bun:test";

import {
  ADAPTER_MANIFESTS,
  DECISION_LANGUAGE_IDENTITY,
  IMPORT_SOURCE_MANIFESTS,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

import { readObservedDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { languageIdentityForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import {
  assertDecisionLanguageIdentity,
  assertDocketKeyedSupplementAllowed,
  decisionLanguageGroupKey,
} from "@/api/lib/legal-search/decision-language-identity";

/** The key every decision was grouped by before the policy existed. */
const historicalKey = ({
  caseNumber,
  ecli,
  sourceId,
}: {
  caseNumber: string;
  ecli: string | undefined;
  sourceId: string;
}) => ecli || `${sourceId}:${caseNumber}`;

const refusal = (run: () => unknown): unknown => {
  try {
    run();
    return null;
  } catch (error) {
    return error;
  }
};

describe("decision language identity", () => {
  const cases = [
    { caseNumber: "21 Cdo 1234/2020", ecli: undefined },
    { caseNumber: "21 Cdo 1234/2020", ecli: "" },
    { caseNumber: "C-128/22", ecli: "ECLI:EU:C:2023:1" },
  ];

  test("keeps the historical key wherever a source groups by ECLI or docket", () => {
    for (const fields of cases) {
      expect(
        decisionLanguageGroupKey({
          ...fields,
          languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
          sourceDocumentId: "document-1",
          sourceId: "source-1",
        }),
      ).toBe(historicalKey({ ...fields, sourceId: "source-1" }));
    }
  });

  test("groups a source keyed by document by that document alone", () => {
    for (const fields of cases) {
      expect(
        decisionLanguageGroupKey({
          ...fields,
          languageIdentity: DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT,
          sourceDocumentId: "cluster-1",
          sourceId: "source-1",
        }),
      ).toBe("source-1:document:cluster-1");
    }
  });

  test("Council of Europe renditions share an ECLI and application numbers never group independent decisions", () => {
    const key = (itemId: string, ecli?: string) =>
      decisionLanguageGroupKey({
        languageIdentity:
          ADAPTER_MANIFESTS[ADAPTER_KEYS.COE_ECHR].languageIdentity,
        sourceId: "hudoc",
        caseNumber: "40160/12",
        sourceDocumentId: itemId,
        ecli,
      });
    const grandChamber = "ECLI:CE:ECHR:2018:0405JUD004016012";
    expect(key("001-181821", grandChamber)).toBe(
      key("001-182297", grandChamber),
    );
    expect(key("001-181821")).not.toBe(key("001-182297"));
    expect(key("001-181821", grandChamber)).not.toBe(
      key("001-167114", "ECLI:CE:ECHR:2016:1011JUD004016012"),
    );
  });

  test("decisions of one competition-authority file stay apart, while the other Czech sources keep the docket", () => {
    const czUohs = languageIdentityForAdapter(ADAPTER_KEYS.CZ_UOHS);
    expect(czUohs).toBe(DECISION_LANGUAGE_IDENTITY.SOURCE_DOCUMENT);
    // The first-instance decision and the appeal decision name one file.
    const key = (sourceDocumentId: string) =>
      decisionLanguageGroupKey({
        caseNumber: "ÚOHS-S0245/2000",
        ecli: undefined,
        languageIdentity: czUohs,
        sourceDocumentId,
        sourceId: "uohs",
      });
    expect(key("rozhodnuti/1")).not.toBe(key("rozhodnuti/2"));
    // Supplements find their judgment by docket in the courts' sources.
    expect(languageIdentityForAdapter(ADAPTER_KEYS.CZ_NS)).toBe(
      DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    );
    expect(() =>
      assertDocketKeyedSupplementAllowed(
        languageIdentityForAdapter(ADAPTER_KEYS.CZ_NS),
      ),
    ).not.toThrow();
    expect(
      refusal(() => assertDocketKeyedSupplementAllowed(czUohs)),
    ).toMatchObject({
      field: UNPERSISTABLE_DECISION_FIELDS.SUPPLEMENT,
    });
  });

  test("a seeded source no adapter declares keeps the docket", () => {
    expect(languageIdentityForAdapter("synthetic-cz")).toBe(
      DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    );
  });

  test("refuses a decision of a document-keyed source without its document identity", () => {
    const languageIdentity =
      IMPORT_SOURCE_MANIFESTS["us-courtlistener"].languageIdentity;
    const decision = plainTextIngestionResult({
      caseNumber: "347 U.S. 483",
      court: "Supreme Court of the United States",
      country: "USA",
      language: "en",
      metadata: {},
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      rawHash: "raw-hash",
      documentAst: {},
    });
    expect(() =>
      assertDecisionLanguageIdentity({
        languageIdentity,
        sourceDocumentId: "cluster-1",
      }),
    ).not.toThrow();
    const error = refusal(() =>
      readObservedDecision({ input: decision, languageIdentity }),
    );
    expect(error).toBeInstanceOf(UnpersistableDecisionFieldError);
    expect(error).toMatchObject({
      field: UNPERSISTABLE_DECISION_FIELDS.SOURCE_DOCUMENT_ID,
    });
    // A docket-keyed source still takes a result without one.
    expect(() =>
      assertDecisionLanguageIdentity({
        languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
        sourceDocumentId: undefined,
      }),
    ).not.toThrow();
  });
});
