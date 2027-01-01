import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import type {
  IngestionResult,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { ProcessSupplementOptions } from "@/api/handlers/case-law/ingestion/pipeline/supplement-types";
import { withdrawalEndFor } from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { ErasureWithdrawalEnd } from "@/api/handlers/case-law/ingestion/supplement-erasure";
import type { SafeId } from "@/api/lib/branded-types";
import { checkedPayloadReader } from "@/api/lib/case-law/checked-payload-reader";
import {
  bindAdmittedCaseLawEnvelopeObjects,
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { CANNOT_REBUILD_REASON } from "@/api/lib/legal-search/withdrawal-hold-state";
import type { CannotRebuildReason } from "@/api/lib/legal-search/withdrawal-hold-state";

type RebuildStoredJudgmentOptions = {
  judgmentId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
  reparseStoredRaw: ProcessSupplementOptions["reparseStoredRaw"];
  readStoredRaw?: ProcessSupplementOptions["readStoredRaw"];
  /**
   * The erasure's end of the withdrawal it wrote on this judgment: only
   * with it is a withdrawn judgment rebuilt (`OwnWithdrawalEnd`).
   */
  endsWithdrawal?: ErasureWithdrawalEnd | undefined;
};

type RebuiltJudgment =
  | { type: "rebuilt"; result: IngestionResult; sourceRawS3Key: string }
  /** Not now: the row changed, or is withdrawn under another instant. */
  | { type: "unreadable"; detail: string }
  /** Never from what is stored: a retry would read the same answer. */
  | { type: "cannot-rebuild"; reason: CannotRebuildReason; detail: string }
  /** Object storage did not answer; nothing is known about the payload. */
  | { type: "read-failed"; error: StoredRawReadError };

const rejectedPayload = (detail: string): RebuiltJudgment => ({
  type: "cannot-rebuild",
  reason: CANNOT_REBUILD_REASON.STORED_PAYLOAD_REJECTED,
  detail,
});

/**
 * The judgment's own observation, rebuilt from the payload stored with it,
 * as a replay rebuilds it. The payload travels with the result so the write
 * keeps the row's raw pointer on the same content-addressed object.
 */
export const rebuildStoredJudgment = async ({
  judgmentId,
  scopedDb,
  reparseStoredRaw,
  readStoredRaw,
  endsWithdrawal,
}: RebuildStoredJudgmentOptions): Promise<RebuiltJudgment> => {
  const row = (
    await scopedDb((tx) =>
      tx
        .select({
          caseNumber: caseLawDecisions.caseNumber,
          sourceDocumentId: caseLawDecisions.sourceDocumentId,
          language: caseLawDecisions.language,
          court: caseLawDecisions.court,
          ecli: caseLawDecisions.ecli,
          decisionDate: caseLawDecisions.decisionDate,
          decisionType: caseLawDecisions.decisionType,
          sourceUrl: caseLawDecisions.sourceUrl,
          documentUrl: caseLawDecisions.documentUrl,
          metadata: caseLawDecisions.metadata,
          sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
          sourceRawContentType: caseLawDecisions.sourceRawContentType,
          redactedAt: caseLawDecisions.redactedAt,
          withdrawn: timestampCasToken(caseLawDecisions.textWithdrawnAt),
          updateToken: timestampCasToken(caseLawDecisions.updatedAt),
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, judgmentId))
        .limit(1),
    )
  ).at(0);
  if (row === undefined) {
    return { type: "unreadable", detail: "the judgment row is gone" };
  }
  // A withdrawn judgment is rebuilt only by the owner of its withdrawal,
  // for the withdrawal it wrote; the write's guard repeats this.
  const end = withdrawalEndFor(endsWithdrawal, judgmentId);
  const ownsWithdrawal = end.type !== "none" && end.since === row.withdrawn;
  if (row.redactedAt !== null || (row.withdrawn !== null && !ownsWithdrawal)) {
    return {
      type: "unreadable",
      detail:
        row.redactedAt === null
          ? "the judgment's text is withdrawn"
          : "the judgment is redacted",
    };
  }
  if (row.sourceRawS3Key === null) {
    return {
      type: "cannot-rebuild",
      reason: CANNOT_REBUILD_REASON.NO_STORED_PAYLOAD,
      detail: "the judgment has no stored payload",
    };
  }
  const { sourceRawS3Key } = row;
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: judgmentId,
    generation: row.updateToken,
    redactedAt: row.redactedAt,
    textWithdrawnAt: ownsWithdrawal ? null : row.withdrawn,
  });
  const payloads = checkedPayloadReader(
    async (key) =>
      await readAdmittedCaseLawPayload(
        owner,
        async ({ readStoredRawFromS3 }) =>
          readStoredRaw === undefined
            ? await readStoredRawFromS3(key)
            : await readStoredRaw(key, owner),
      ),
  );
  const read = await payloads.read(sourceRawS3Key);
  const damagedRaw = payloads.mismatch();
  if (damagedRaw !== null) {
    return rejectedPayload(damagedRaw);
  }
  if (Result.isError(read)) {
    return read.error.permanent
      ? {
          type: "cannot-rebuild",
          reason: CANNOT_REBUILD_REASON.NO_STORED_PAYLOAD,
          detail: read.error.message,
        }
      : { type: "read-failed", error: read.error };
  }
  const raw = read.value;
  if (raw === null) {
    return {
      type: "cannot-rebuild",
      reason: CANNOT_REBUILD_REASON.NO_STORED_PAYLOAD,
      detail: `no object at ${row.sourceRawS3Key}`,
    };
  }
  const attempted = await Result.tryPromise({
    try: async () =>
      await reparseStoredRaw({
        raw,
        readObject: bindAdmittedCaseLawEnvelopeObjects({
          owner,
          envelope: raw,
          read: payloads.read,
        }),
        contentType: row.sourceRawContentType,
        caseNumber: row.caseNumber,
        sourceDocumentId: row.sourceDocumentId,
        language: row.language,
        court: row.court,
        ecli: row.ecli,
        decisionDate: row.decisionDate,
        decisionType: row.decisionType,
        sourceUrl: row.sourceUrl,
        documentUrl: row.documentUrl,
        metadata: row.metadata ?? {},
      }),
    catch: (cause) => cause,
  });
  // Whatever the adapter made of it: the result lacks a part that is stored.
  const damagedObject = payloads.mismatch();
  if (damagedObject !== null) {
    return rejectedPayload(damagedObject);
  }
  if (Result.isError(attempted)) {
    throw attempted.error;
  }
  const reparsed = attempted.value;
  switch (reparsed.type) {
    case "rejected":
      return rejectedPayload(`${reparsed.rejection}: ${reparsed.detail}`);
    case "supplement":
      return rejectedPayload("the judgment's payload is itself a supplement");
    case "parsed":
      break;
    default: {
      reparsed satisfies never;
      return panic(`Unhandled reparse outcome: ${String(reparsed)}`);
    }
  }
  if ((reparsed.result.sourceDocumentId ?? null) !== row.sourceDocumentId) {
    return rejectedPayload(
      `the payload names ${reparsed.result.sourceDocumentId ?? "no id"}`,
    );
  }
  return {
    type: "rebuilt",
    sourceRawS3Key: row.sourceRawS3Key,
    result: {
      ...reparsed.result,
      sourceRawBytes: raw,
      sourceRawContentType:
        row.sourceRawContentType ?? reparsed.result.sourceRawContentType,
    },
  };
};
