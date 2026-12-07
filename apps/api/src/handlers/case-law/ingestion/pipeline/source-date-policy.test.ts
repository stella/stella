import { describe, expect, test } from "bun:test";

import { DECISION_LANGUAGE_IDENTITY } from "@stll/case-law-ingestion-core/adapter-manifest";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import { caseLawDecisions } from "@/api/db/schema";
import { createMockDatabase } from "@/api/db/sql-client";
import { huBhgyDatePolicy } from "@/api/handlers/case-law/ingestion/adapters/hu-bhgy-date-policy";
import { observeDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  applySourceDatePolicy,
  sourceDatePolicyNeedsWrite,
} from "@/api/handlers/case-law/ingestion/pipeline/source-date-policy";
import type { DecisionInputProvenance } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { createSafeId } from "@/api/lib/branded-types";
import { DECISION_DATE_OBSERVATION_METADATA_KEY } from "@/api/lib/case-law/decision-date-observation-metadata";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";

const sourceId = createSafeId<"caseLawSource">();
const storedDate = "2020-06-11";
const candidateDate = "2020-06-12";
const observed = (date: string | undefined) =>
  observeDecision({
    sourceId,
    languageIdentity: DECISION_LANGUAGE_IDENTITY.ECLI_OR_DOCKET,
    input: plainTextIngestionResult({
      caseNumber: "K.12345/2020/2",
      sourceDocumentId: "date-policy-example",
      court: "Szegedi Törvényszék",
      country: "HUN",
      language: "hu",
      ...(date === undefined ? {} : { decisionDate: date }),
      fulltext: "Constructed decision text.",
      rawHash: "date-policy-example",
      documentAst: EMPTY_AST,
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      metadata: {
        decisionDateResolution: {
          type: "resolved",
          date,
          writeEvidence: {
            closingClass: "judicial",
            boundDocket: "K.12345/2020/2",
          },
        },
      },
    }),
  }).unwrap();

describe("source date policy", () => {
  test.each([candidateDate, undefined, "not-a-date"])(
    "an absent declaration preserves the observation and its tri-state date: %s",
    (date) => {
      const original = observed(date);
      const unchanged = applySourceDatePolicy({
        policy: undefined,
        storedDate,
        observation: original,
        provenance: { type: "observation" },
      });
      expect(unchanged).toBe(original);
      expect(unchanged.observed).toBe(original.observed);
      expect(unchanged.persistedDecisionDate).toBe(
        date === "not-a-date" ? null : date,
      );
      // Exercise the real table's date column compiler, including omitted
      // fields. A default declaration cannot change SQL or its parameters.
      const compiler = createMockDatabase();
      const compile = (decisionDate: string | null | undefined) =>
        compiler
          .update(caseLawDecisions)
          .set({
            decisionDate,
            parserVersion: 35,
            updatedAt: new Date("2026-01-01T00:00:00Z"),
          })
          .toSQL();
      expect(compile(unchanged.persistedDecisionDate)).toEqual(
        compile(original.persistedDecisionDate),
      );
    },
  );

  test("the canonical date is kept while the parsed source date remains evidence", () => {
    const original = observed(candidateDate);
    const documentAst = {
      version: 1,
      source: {
        system: "synthetic",
        documentId: "date-policy-example",
        webUrl: "",
        printUrl: "",
      },
      metadata: {
        caseNumber: "K.12345/2020/2",
        ecli: null,
        court: "Szegedi Törvényszék",
        decisionDate: candidateDate,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [],
    } satisfies DocumentAst;
    const kept = applySourceDatePolicy({
      policy: huBhgyDatePolicy,
      storedDate,
      observation: {
        ...original,
        observed: { ...original.observed, documentAst },
      },
      provenance: { type: "observation" },
    });
    expect(kept.persistedDecisionDate).toBeUndefined();
    expect(kept.observed.decisionDate).toBe(storedDate);
    expect(kept.observed.documentAst).toBe(documentAst);
    expect(documentAst.metadata.decisionDate).toBe(candidateDate);
  });

  test("an unusable stated date cannot clear a dated row under the declared policy", () => {
    const original = observed("not-a-date");
    expect(original.persistedDecisionDate).toBeNull();
    const kept = applySourceDatePolicy({
      policy: huBhgyDatePolicy,
      storedDate,
      observation: original,
      provenance: { type: "observation" },
    });
    expect(kept.persistedDecisionDate).toBeUndefined();
    expect(kept.observed.decisionDate).toBe(storedDate);
    expect(
      kept.observed.metadata[DECISION_DATE_OBSERVATION_METADATA_KEY],
    ).toMatchObject({
      type: "stored-date-disagrees",
      candidateDate: null,
    });
  });

  const provenances: DecisionInputProvenance[] = [
    { type: "observation" },
    {
      type: "stored",
      decisionId: createSafeId<"caseLawDecision">(),
      sourceRawS3Key: "case-law/raw/example",
    },
  ];
  test("fresh and retained observations share signal identity for the same candidate and evidence", () => {
    const original = observed(candidateDate);
    const candidates = provenances.map((provenance) =>
      applySourceDatePolicy({
        policy: huBhgyDatePolicy,
        storedDate,
        observation: original,
        provenance,
      }),
    );
    const first = candidates.at(0);
    if (first === undefined) {
      throw new Error("Expected a candidate");
    }
    for (const candidate of candidates) {
      expect(candidate.observed.metadata).toEqual(first.observed.metadata);
      expect(
        candidate.observed.metadata[DECISION_DATE_OBSERVATION_METADATA_KEY],
      ).not.toHaveProperty("observationKind");
      expect(
        sourceDatePolicyNeedsWrite({
          metadataKeys: huBhgyDatePolicy.metadataKeys,
          incomingMetadata: candidate.observed.metadata,
          storedMetadata: first.observed.metadata,
        }),
      ).toBe(false);
    }
  });
  test.each(provenances)(
    "a differing candidate preserves evidence and omits the column: %j",
    (provenance) => {
      const original = observed(candidateDate);
      const kept = applySourceDatePolicy({
        policy: huBhgyDatePolicy,
        storedDate,
        observation: original,
        provenance,
      });
      expect(kept.persistedDecisionDate).toBeUndefined();
      expect(kept.observed.decisionDate).toBe(storedDate);
      expect(kept.observed.metadata["decisionDateResolution"]).toEqual(
        original.observed.metadata["decisionDateResolution"],
      );
      expect(
        kept.observed.metadata[DECISION_DATE_OBSERVATION_METADATA_KEY],
      ).toMatchObject({
        type: "stored-date-disagrees",
        candidateDate,
        closingClass: "judicial",
        boundDocket: "K.12345/2020/2",
      });
      expect(JSON.stringify(kept.observed.metadata["decisionDate"])).toBe(
        JSON.stringify(storedDate),
      );
      expect(
        sourceDatePolicyNeedsWrite({
          metadataKeys: huBhgyDatePolicy.metadataKeys,
          incomingMetadata: kept.observed.metadata,
          storedMetadata: null,
        }),
      ).toBe(true);
      expect(
        sourceDatePolicyNeedsWrite({
          metadataKeys: huBhgyDatePolicy.metadataKeys,
          incomingMetadata: kept.observed.metadata,
          storedMetadata: kept.observed.metadata,
        }),
      ).toBe(false);
      expect(
        sourceDatePolicyNeedsWrite({
          metadataKeys: huBhgyDatePolicy.metadataKeys,
          incomingMetadata: kept.observed.metadata,
          storedMetadata: {
            ...kept.observed.metadata,
            [DECISION_DATE_OBSERVATION_METADATA_KEY]: {
              candidateEvidence:
                original.observed.metadata["decisionDateResolution"],
              boundDocket: "K.12345/2020/2",
              closingClass: "judicial",
              candidateDate,
              type: "stored-date-disagrees",
            },
          },
        }),
      ).toBe(false);
    },
  );

  test.each([
    { prior: null, candidate: candidateDate },
    { prior: storedDate, candidate: storedDate },
    { prior: storedDate, candidate: undefined },
  ])(
    "a missing, equal or abstained date keeps today's write: %j",
    ({ prior, candidate }) => {
      const original = observed(candidate);
      expect(
        applySourceDatePolicy({
          policy: huBhgyDatePolicy,
          storedDate: prior,
          observation: original,
          provenance: { type: "observation" },
        }),
      ).toBe(original);
    },
  );
});
