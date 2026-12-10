import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import { BULK_TRANSFORM_CONTRACT_VERSION } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import type { PlannedBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import { planBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import type { SafeId } from "@/api/lib/branded-types";

/** Plan one CourtListener record, mapped as the online import maps it. */
export const planCourtListenerBulkDecision = async ({
  sourceId,
  record,
}: {
  sourceId: SafeId<"caseLawSource">;
  record: unknown;
}): Promise<PlannedBulkDecision> => {
  const mapped = courtListenerImport.mapRecord(record);
  if (mapped.isErr()) {
    return {
      type: "quarantined",
      record: {
        contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
        sourceKey: courtListenerImport.key,
        // The cluster id the refusal read, so the quarantine names its record.
        sourceDocumentId: mapped.error.clusterId,
        stage: "map",
        reason: mapped.error._tag,
        message: mapped.error.message,
        raw: null,
      },
    };
  }
  return await planBulkDecision({
    adapterKey: courtListenerImport.key,
    sourceId,
    result: mapped.value,
  });
};
