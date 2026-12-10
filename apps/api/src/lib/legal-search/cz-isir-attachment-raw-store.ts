import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { PublisherProceedingKey } from "@stll/case-law-ingestion-core/ingestion-types";
import { ConcurrentModificationError } from "@stll/errors/concurrent-modification-error";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawIsirAttachmentRaw as ownership,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { rawSweepSettleAfter } from "@/api/lib/legal-search/case-law-raw-sweeps";
import {
  isirProceedingWriteDb,
  requireActiveIsirProceedingTx,
} from "@/api/lib/legal-search/cz-isir-proceeding-store";
import {
  isRawDocumentPayloadKey,
  RAW_SOURCE_FAMILY,
} from "@/api/lib/legal-search/raw-source-storage";
import type { RawSourceWriteWindow } from "@/api/lib/legal-search/raw-source-storage";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

type IsirRawAttachment = PublisherProceedingKey & {
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
  hostDecisionId: SafeId<"caseLawDecision">;
};

export type IsirAttachmentRawKey = IsirRawAttachment & { rawKey: string };

/** Snapshot all candidate hosts and identity reservations in one bounded page read. */
export const readHistoricalIsirAttachmentHosts = async (
  scopedDb: ScopedDb,
  ids: ReadonlySet<SafeId<"caseLawDecision">>,
) => {
  const listedId = sql<SafeId<"caseLawDecision">>`listed.id`;
  const listed = sql`(
    SELECT unnest(ARRAY[${sql.join(
      [...ids].map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]::uuid[]) AS id
  ) AS listed`;
  const hosts =
    ids.size === 0
      ? []
      : await scopedDb(
          async (tx) =>
            await tx
              .select({
                id: listedId,
                decisionId: caseLawDecisions.id,
                sourceId: caseLawDecisions.sourceId,
                redactedAt: caseLawDecisions.redactedAt,
                textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
                generation: timestampCasToken(caseLawDecisions.updatedAt),
                reserved: sql<boolean>`EXISTS (
                  SELECT 1 FROM ${caseLawDecisionSourceIdentities}
                  WHERE ${caseLawDecisionSourceIdentities.decisionId} = ${listedId}
                )`,
              })
              .from(listed)
              .leftJoin(caseLawDecisions, eq(caseLawDecisions.id, listedId)),
        );
  return new Map(hosts.map((host) => [host.id, host]));
};

export const recordIsirAttachmentRawTx = async (
  tx: Transaction,
  key: IsirAttachmentRawKey,
  settleAfter: Date,
): Promise<void> => {
  const sameOwner = and(
    eq(ownership.sourceId, key.sourceId),
    eq(ownership.sourceDocumentId, key.sourceDocumentId),
    eq(ownership.hostDecisionId, key.hostDecisionId),
    eq(ownership.fileMark, key.fileMark),
    sql`${ownership.courtCode} IS NOT DISTINCT FROM ${key.courtCode}`,
  );
  const update = replayWrite(ownership, {
    settleAfter: sql`GREATEST(${ownership.settleAfter}, excluded.settle_after)`,
    nextAttemptAt: sql`GREATEST(${ownership.nextAttemptAt}, excluded.next_attempt_at)`,
  });
  const claimed = await tx
    .insert(ownership)
    .values({ ...key, settleAfter, nextAttemptAt: settleAfter })
    .onConflictDoUpdate({
      target: ownership.rawKey,
      set: update.set,
      setWhere:
        and(sameOwner, update.setWhere) ??
        panic("ISIR raw ownership upsert requires its replay predicate"),
    })
    .returning({ key: ownership.rawKey });
  if (claimed.length === 0) {
    const alreadyOwned = await tx
      .select({ key: ownership.rawKey })
      .from(ownership)
      .where(and(eq(ownership.rawKey, key.rawKey), sameOwner));
    if (alreadyOwned.length === 0) {
      await Promise.reject(
        new ConcurrentModificationError({
          message: "An ISIR attachment object already has different ownership",
        }),
      );
    }
  }
  await recordSystemAudit(tx, "system:case-law-isir-attachment-raw", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { ownedKeys: claimed.length, sweptKeys: 0, scannedPages: 0 },
  });
};

/** Admission commits before PUT. A strike waits for admission, never for S3. */
export const isirAttachmentRawWindow = (
  scopedDb: ScopedDb,
  window: RawSourceWriteWindow,
  {
    hostSourceId,
    ...attachment
  }: IsirRawAttachment & {
    hostSourceId: SafeId<"caseLawSource">;
  },
): RawSourceWriteWindow => {
  const { admission } = window;
  const writeDb = isirProceedingWriteDb(
    scopedDb,
    attachment.sourceId,
    attachment,
  );
  return {
    ...window,
    admission: {
      ...admission,
      onCreated: (key) => admission?.onCreated(key),
      beforeUpload: async (rawKey) => {
        // ISIR retains a text envelope. Shared file digests cannot establish
        // which attachment supplied the bytes.
        if (
          !isRawDocumentPayloadKey(rawKey, {
            family: RAW_SOURCE_FAMILY.CASE_LAW,
            sourceId: hostSourceId,
            documentId: attachment.hostDecisionId,
          })
        ) {
          await Promise.reject(
            new ConcurrentModificationError({
              message: "Expected an immutable ISIR attachment payload key",
            }),
          );
          return;
        }
        await admission?.beforeUpload(rawKey);
        await writeDb(async (tx) => {
          await requireActiveIsirProceedingTx(
            tx,
            attachment.sourceId,
            attachment,
          );
          await recordIsirAttachmentRawTx(
            tx,
            { ...attachment, rawKey },
            rawSweepSettleAfter(),
          );
        });
      },
    },
  };
};
