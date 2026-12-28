/**
 * One decision stored without a publisher id, and the publisher documents
 * that may each claim it by the address it was stored under.
 */
import { panic } from "better-result";
import { asc, eq } from "drizzle-orm";

import { directoryCourtIdentities } from "@stll/api-contract/court-identity";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  DECISION_IDENTITY_OUTCOME,
  observeDecision,
  resolveDecisionIdentityTx,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";

const COURT =
  directoryCourtIdentities("CZE").find(({ name }) => name === "Nejvyšší soud")
    ?.name ?? panic("The court directory must name the Supreme Court");
const STORED_URL = "https://publisher.test/stored-address";

const observation = (sourceDocumentId: string | undefined) =>
  plainTextIngestionResult({
    caseNumber: "30 Cdo 100/2024",
    sourceDocumentId,
    court: COURT,
    country: "CZE",
    language: "cs",
    decisionDate: "2024-05-14",
    fulltext: "Rozsudek",
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: `hash-${sourceDocumentId ?? "stored"}`,
    documentAst: EMPTY_AST,
    ...(sourceDocumentId === undefined
      ? { sourceUrl: STORED_URL }
      : {
          sourceUrl: `https://publisher.test/${sourceDocumentId}`,
          legacySourceUrls: [STORED_URL],
        }),
  });

/** A source holding the one decision stored without a publisher id. */
export const seedLegacyDecision = async (scopedDb: ScopedDb) => {
  const sourceId = createSafeId<"caseLawSource">();
  await scopedDb(
    async (tx) =>
      await tx.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: `legacy-docket-${sourceId}`,
        name: "Legacy docket fixture",
        enabled: false,
      }),
  );
  (
    await processDecision({
      input: observation(undefined),
      observationOrder: 1n,
      sourceId,
      scopedDb,
      observedAt: new Date("2026-07-31T12:00:00.000Z"),
      corpus: {
        mode: "off",
        transfer: {
          layout: "packs",
          writeObjects: refuseObjectWrites,
          putPacks: () => panic("An inline decision must not transfer packs"),
        },
      },
    })
  ).unwrap();
  const row =
    (await readDecisions(scopedDb, sourceId)).at(0) ??
    panic("The fixture must store its decision");
  return { sourceId, decisionId: row.id };
};

export const readDecisions = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
) =>
  await scopedDb(
    async (tx) =>
      await tx
        .select({
          id: caseLawDecisions.id,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
        .orderBy(asc(caseLawDecisions.id))
        .limit(10),
  );

/** The decision one publisher document is resolved to. */
export const resolveDocument = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  sourceDocumentId: string,
) => {
  const observed = observeDecision({
    input: observation(sourceDocumentId),
    sourceId,
  }).unwrap();
  const resolution = await resolveDecisionIdentityTx(tx, {
    ...observed,
    sourceId,
    statedEcliIdentity: sourceContractForAdapter("cz-ns").statedEcliIdentity,
    proposedDecisionId: createSafeId<"caseLawDecision">(),
  });
  return resolution.type === DECISION_IDENTITY_OUTCOME.RESOLVED
    ? { decisionId: resolution.decisionId, existing: resolution.existing?.id }
    : panic(`Unexpected resolution: ${resolution.type}`);
};
