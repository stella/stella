import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisionIdentifiers, caseLawDecisions } from "@/api/db/schema";
import { parseDatabaseCitationSourceKey } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  findIdentityRowTx,
  persistedSourceDocumentIdOf,
  readObservedDecision,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  planDecisionPayload,
  reusedCitationScopeEnvelopeOf,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import { planDecisionProjection } from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import { insertedIdentifierRows } from "@/api/handlers/case-law/ingestion/pipeline/decision-row";
import { describeDecisionRow } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-update";
import { caseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import { readSourceContract } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import type { SafeId } from "@/api/lib/branded-types";
import { rowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import { storedCorpusWrite } from "@/api/lib/legal-search/corpus-storage";

/**
 * Store, on a row a test inserted by hand, what a write of `result` stores
 * beside the columns the test chose: its identifier rows, the columns and
 * metadata the writer's own projection describes, and the extraction
 * warnings its payload projection records. Never a copy of either, so
 * a fixture that stands for an ingested row stays one as the writer changes.
 * The row's parser stamp, source hash and payload stay as the test set them.
 */
export const storeIngestedProjection = async ({
  id,
  result,
  scopedDb,
  sourceId,
}: {
  id: SafeId<"caseLawDecision">;
  result: IngestionResult;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
}): Promise<void> => {
  const { adapterKey, languageIdentity } = await readSourceContract(
    sourceId,
    scopedDb,
  );
  const observation = readObservedDecision({ input: result });
  if (Result.isError(observation)) {
    panic("A fixture's observation must be one the writer accepts", {
      cause: observation.error,
    });
  }
  const { observed, persistedDecisionDate, storageIdentity } =
    observation.value;
  const projected = planDecisionProjection({
    languageIdentity,
    result: observed,
    sourceId,
    sourceKey: parseDatabaseCitationSourceKey(
      adapterKey,
      "case-law-ingested-row",
      id,
    ),
  });
  if (Result.isError(projected)) {
    panic("A fixture's observation must be one the writer plans", {
      cause: projected.error,
    });
  }
  const projection = projected.value;
  const { existing, holdsDocument } = await scopedDb(async (tx) => {
    const [held] = await tx
      .select({ holdsDocument: rowHoldsDocumentFor(caseLawDecisions) })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
      .limit(1);
    const stored = await findIdentityRowTx(tx, { matchedBy: "id", id });
    return {
      existing:
        stored.type === "found"
          ? stored.row
          : panic("Insert the fixture's row first"),
      holdsDocument: held?.holdsDocument === true,
    };
  });
  const shape = classifyObservation({ result: observed, existing });
  const described = describeDecisionRow({
    write: {
      result: projection.preparedResult,
      persistedSourceDocumentId: persistedSourceDocumentIdOf({
        observed,
        existing,
        adoptedByEcli: false,
      }).persistedSourceDocumentId,
      persistedDecisionDate,
      storageIdentity,
      shape,
      plan: {
        docketColumns: projection.docketColumns,
        languageGroupKey: projection.languageGroupKey,
        pendingMirrorPayload: null,
        preparedMetadata: projection.preparedMetadata,
        reusedCitationScopeEnvelope: reusedCitationScopeEnvelopeOf({
          existing,
          incomingCarriesDocument: shape.incomingCarriesDocument,
        }),
      },
    },
    existing,
    replacedState: { metadata: existing.metadata, holdsDocument },
  });
  const payload = planDecisionPayload({
    result: projection.preparedResult,
    existing,
    decisionId: id,
    corpus: caseLawCorpusDependencies(),
    preserveStoredDocument: !shape.incomingCarriesDocument && holdsDocument,
    pendingMirrorPayload: null,
    confirmedWrite: storedCorpusWrite(existing),
    sourceId,
  });
  if (payload.isErr()) {
    panic("A fixture's payload must be one the writer plans", {
      cause: payload.error,
    });
  }
  const { extractionWarnings } = payload.value;
  await scopedDb(async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({
        ...described.columns,
        ...(extractionWarnings === undefined ? {} : { extractionWarnings }),
        docketFamilyKey: described.docketFamilyKey,
        ...(described.writtenMetadata === undefined
          ? {}
          : { metadata: described.writtenMetadata }),
      })
      .where(eq(caseLawDecisions.id, id));
    await tx
      .insert(caseLawDecisionIdentifiers)
      .values(insertedIdentifierRows(id, projection.identifierRows));
  });
};
