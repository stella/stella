import * as v from "valibot";

import { resolveUsCourt } from "@stll/api-contract/us-courts";
import { COURTLISTENER_REJECTION_REASON } from "@stll/case-law-parsers/courtlistener/rejection";

import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import {
  BULK_TRANSFORM_CONTRACT_VERSION,
  type BulkCourt,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import type { PlannedBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import { planBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import type { SafeId } from "@/api/lib/branded-types";

const courtOf = (record: unknown): BulkCourt => {
  const docket = v.safeParse(
    v.object({ docket: v.object({ court_id: v.string() }) }),
    record,
  );
  if (!docket.success) {
    return { type: "unknown", cause: "missing-docket" };
  }
  const id = docket.output.docket.court_id;
  const join = v.safeParse(
    v.object({ court: v.optional(v.object({ id: v.string() })) }),
    record,
  );
  if (!join.success) {
    return { type: "unknown", cause: "malformed-join" };
  }
  const { court } = join.output;
  if (court && court.id !== id) {
    return { type: "unknown", cause: "conflicting-join" };
  }
  const result = resolveUsCourt(id);
  return result.type === "rejected" && result.reason === "unknown"
    ? { type: "unknown", cause: "unresolved-court" }
    : { type: "known", id };
};

/** Plan one CourtListener record, mapped as the online import maps it. */
export const planCourtListenerBulkDecision = async ({
  sourceId,
  record,
}: {
  sourceId: SafeId<"caseLawSource">;
  record: unknown;
}): Promise<PlannedBulkDecision> => {
  const refusalRaw = () => ({
    contentType: "application/json",
    member: {
      kind: "raw" as const,
      bytes: new TextEncoder().encode(JSON.stringify(record)),
    },
  });
  const court = courtOf(record);
  const mapped = courtListenerImport.mapRecord(record);
  if (mapped.isErr()) {
    const resolution = court.type === "known" ? resolveUsCourt(court.id) : null;
    const excluded =
      resolution?.type === "rejected" &&
      resolution.reason !== "unknown" &&
      mapped.error.reason === COURTLISTENER_REJECTION_REASON.COURT_REJECTED;
    return {
      type: "quarantined",
      record: {
        contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
        sourceKey: courtListenerImport.key,
        // The cluster id the refusal read, or null where it read none.
        sourceDocumentId: mapped.error.clusterId,
        court,
        stage: "map",
        reason: excluded ? resolution.reason : mapped.error.reason,
        message: mapped.error.message,
        raw: refusalRaw(),
      },
    };
  }
  return await planBulkDecision({
    adapterKey: courtListenerImport.key,
    sourceId,
    court,
    result: mapped.value,
    refusalRaw,
  });
};
