import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { mapWithConcurrency } from "@stll/concurrency";
import { ConcurrentModificationError } from "@stll/errors/concurrent-modification-error";
import { decodeUtf8 } from "@stll/mojibake/declared-charset";
import { isUuid } from "@stll/uuid-codec";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawIsirAttachmentRawScans as scans,
  caseLawSources,
} from "@/api/db/schema";
import { CZ_ISIR_DOCUMENT_REFERENCE } from "@/api/handlers/case-law/ingestion/adapters/cz-isir-feed";
import {
  isExactStoredAction,
  paragraphsSchema,
  RAW_PART,
} from "@/api/handlers/case-law/ingestion/adapters/cz-isir-raw-action";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  type AdmittedPayloadReaders,
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { recordIsirAttachmentRawTx } from "@/api/lib/legal-search/cz-isir-attachment-raw-store";
import type { IsirAttachmentRawKey } from "@/api/lib/legal-search/cz-isir-attachment-raw-store";
import { isKeyedIsirStrikeOff } from "@/api/lib/legal-search/cz-isir-proceeding-store";
import { heldDecisionAttachmentForAdapter } from "@/api/lib/legal-search/held-decision-attachment";
import {
  isRawDocumentPayloadKey,
  legacyCaseLawRawPrefix,
  RAW_SOURCE_ERASURE_SETTLE_MS,
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { headS3ObjectWithSignal, listS3ObjectPage } from "@/api/lib/s3";
import type { S3ListedObject } from "@/api/lib/s3";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

const RAW_PAGE_SIZE = 16;
const PAGE_TIMEOUT_MS = 60_000;
const RAW_ENVELOPE_MAX_BYTES = 64 * 1024 * 1024;
const documentsPrefix = (hostSourceId: SafeId<"caseLawSource">) =>
  `${legacyCaseLawRawPrefix(hostSourceId)}documents/`;

const ownerOf = (hostSourceId: SafeId<"caseLawSource">, rawKey: string) => {
  const prefix = documentsPrefix(hostSourceId);
  if (!rawKey.startsWith(prefix)) {
    return null;
  }
  const id = rawKey.slice(prefix.length).split("/").at(0);
  return id !== undefined &&
    isUuid(id) &&
    isRawDocumentPayloadKey(rawKey, {
      family: RAW_SOURCE_FAMILY.CASE_LAW,
      sourceId: hostSourceId,
      documentId: id,
    })
    ? brandPersistedCaseLawDecisionId(id)
    : null;
};

const readProceeding = (payload: string) => {
  const parts = decodeSourceRawEnvelope(payload);
  if (
    parts === null ||
    encodeSourceRawEnvelope(parts) !== payload ||
    Object.keys(parts).some(
      (part) => part !== RAW_PART.ACTION && part !== RAW_PART.TEXT,
    )
  ) {
    return null;
  }
  const rawAction = parts[RAW_PART.ACTION];
  if (rawAction === undefined) {
    return null;
  }
  const parsedJson = (value: string): unknown =>
    Result.try((): unknown => JSON.parse(value)).unwrapOr(null);
  const action = parsedJson(rawAction);
  const rawText = parts[RAW_PART.TEXT];
  if (
    (rawText !== undefined && !v.is(paragraphsSchema, parsedJson(rawText))) ||
    !isExactStoredAction(action) ||
    action.documentId === null ||
    action.documentReference !== CZ_ISIR_DOCUMENT_REFERENCE.DOCUMENT
  ) {
    return null;
  }
  const proceeding = {
    courtCode: action.courtCode,
    fileMark: action.fileMark,
    actionId: action.id,
  };
  return isKeyedIsirStrikeOff(proceeding)
    ? { ...proceeding, documentId: action.documentId }
    : null;
};

type RawScanIo = {
  head: typeof headS3ObjectWithSignal;
  list: typeof listS3ObjectPage;
  read?: AdmittedPayloadReaders["readStoredRawFromS3"];
};

const rawScanIo: RawScanIo = {
  head: headS3ObjectWithSignal,
  list: listS3ObjectPage,
};

type ReadHistoricalKey = {
  object: S3ListedObject;
  sourceId: SafeId<"caseLawSource">;
  hostSourceId: SafeId<"caseLawSource">;
  io: RawScanIo;
  signal: AbortSignal;
};

const readHistoricalKey = async ({
  object: { key, lastModified },
  sourceId,
  hostSourceId,
  io,
  signal,
}: ReadHistoricalKey): Promise<IsirAttachmentRawKey | "over-budget" | null> => {
  const hostDecisionId = ownerOf(hostSourceId, key);
  if (hostDecisionId === null) {
    return null;
  }
  const head = await io.head(key, signal);
  if (head?.contentType !== SOURCE_RAW_ENVELOPE_CONTENT_TYPE) {
    return null;
  }
  if (
    head.contentLength === null ||
    head.contentLength > RAW_ENVELOPE_MAX_BYTES
  ) {
    return "over-budget";
  }
  // Recovery also inspects orphan uploads; the exact listed object is its authority.
  const read = await readAdmittedCaseLawPayload(
    caseLawPayloadOwnerFromSelection({
      decisionId: hostDecisionId,
      generation: lastModified.toISOString(),
    }),
    async ({ readStoredRawFromS3 }) =>
      await (io.read ?? readStoredRawFromS3)(
        key,
        RAW_ENVELOPE_MAX_BYTES,
        signal,
      ),
  );
  if (Result.isError(read)) {
    if (read.error.permanent) {
      return "over-budget";
    }
    return await Promise.reject(read.error);
  }
  const bytes = read.value;
  if (bytes === null) {
    return null;
  }
  const payload = decodeUtf8(bytes);
  const owner = {
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId: hostSourceId,
    documentId: hostDecisionId,
  } as const;
  if (
    key !== rawSourcePayloadKey({ owner, data: bytes }) ||
    key !== rawSourcePayloadKey({ owner, data: payload })
  ) {
    return null;
  }
  const action = readProceeding(payload);
  return action === null
    ? null
    : {
        rawKey: key,
        sourceId,
        hostDecisionId,
        sourceDocumentId: action.documentId,
        courtCode: action.courtCode,
        fileMark: action.fileMark,
      };
};

const readScan = async (
  scopedDb: ScopedDb,
  hostSourceId: SafeId<"caseLawSource">,
) =>
  await scopedDb(async (tx) => {
    const declaration =
      heldDecisionAttachmentForAdapter(ADAPTER_KEYS.CZ_ISIR) ??
      panic("ISIR raw ownership requires the attachment declaration");
    const hosts = await tx
      .select({ id: caseLawSources.id })
      .from(caseLawSources)
      .where(
        and(
          eq(caseLawSources.id, hostSourceId),
          inArray(caseLawSources.adapterKey, declaration.hostAdapterKeys),
        ),
      );
    const sources = await tx
      .select({ id: caseLawSources.id })
      .from(caseLawSources)
      .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.CZ_ISIR));
    const state = (
      await tx.select().from(scans).where(eq(scans.hostSourceId, hostSourceId))
    ).at(0);
    return {
      eligible: hosts.length > 0,
      isirSourceId: sources.at(0)?.id,
      state,
    };
  });

type HistoricalMatch = {
  ownership: IsirAttachmentRawKey;
  settleAfter: Date;
};

type PersistScan = {
  scopedDb: ScopedDb;
  hostSourceId: SafeId<"caseLawSource">;
  previousRevision: bigint | null;
  startAfter: string | null;
  nextKey: string | null;
  matches: readonly HistoricalMatch[];
  unresolved: number;
};

const persistScan = async ({
  scopedDb,
  hostSourceId,
  previousRevision,
  startAfter,
  nextKey,
  matches,
  unresolved,
}: PersistScan): Promise<void> =>
  await scopedDb(async (tx) => {
    const checkpoint = {
      afterKey: nextKey ?? startAfter,
      completedAt: nextKey === null ? sql`now()` : null,
    };
    const accepted = await tx
      .insert(scans)
      .values({ hostSourceId, ...checkpoint, unresolved })
      .onConflictDoUpdate({
        target: scans.hostSourceId,
        set: {
          ...checkpoint,
          unresolved,
          revision: sql`${scans.revision} + 1`,
        },
        // A restart can reach the same cursor while an older read is in flight.
        setWhere: sql`${scans.revision} = ${previousRevision}::bigint`,
      })
      .returning({ id: scans.hostSourceId });
    if (accepted.length === 0) {
      await Promise.reject(
        new ConcurrentModificationError({
          message: "The ISIR raw scan cursor changed",
        }),
      );
      return;
    }
    await mapWithConcurrency({
      items: matches,
      limit: 1,
      operation: async ({ ownership, settleAfter }) =>
        await recordIsirAttachmentRawTx(tx, ownership, settleAfter),
    });
    await recordSystemAudit(tx, "system:case-law-isir-attachment-raw", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { ownedKeys: 0, sweptKeys: 0, scannedPages: 1 },
    });
  });

type ScanHistoricalIsirAttachmentRaw = {
  scopedDb: ScopedDb;
  hostSourceId: SafeId<"caseLawSource">;
  signal: AbortSignal;
  mode: "plan" | "apply" | "restart";
  io?: RawScanIo;
};

/** One checkpointed object page. It can find an upload that never gained a row. */
export const scanHistoricalIsirAttachmentRaw = async ({
  scopedDb,
  hostSourceId,
  signal,
  mode,
  io = rawScanIo,
}: ScanHistoricalIsirAttachmentRaw) => {
  const { eligible, isirSourceId, state } = await readScan(
    scopedDb,
    hostSourceId,
  );
  if (!eligible || isirSourceId === undefined) {
    return { type: "ineligible" } as const;
  }
  const completed = state !== undefined && state.completedAt !== null;
  if (mode === "restart" && !completed) {
    return { type: "restart-unavailable" } as const;
  }
  if (mode !== "restart" && completed) {
    return {
      type: "complete",
      inspected: 0,
      owned: 0,
      unresolved: state.unresolved,
    } as const;
  }
  const pageSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(PAGE_TIMEOUT_MS),
  ]);
  const startAfter = mode === "restart" ? null : (state?.afterKey ?? null);
  const page = await io.list({
    prefix: documentsPrefix(hostSourceId),
    startAfter,
    maxKeys: RAW_PAGE_SIZE,
    signal: pageSignal,
  });
  const nextKey = page.truncated ? page.objects.at(-1)?.key : null;
  if (nextKey === undefined || (nextKey !== null && nextKey === startAfter)) {
    return { type: "stalled" } as const;
  }
  const matches: HistoricalMatch[] = [];
  let unresolved = mode === "restart" ? 0 : (state?.unresolved ?? 0);
  await mapWithConcurrency({
    items: page.objects,
    limit: 1,
    operation: async (object) => {
      const owned = await readHistoricalKey({
        object,
        hostSourceId,
        sourceId: isirSourceId,
        io,
        signal: pageSignal,
      });
      if (owned === "over-budget") {
        unresolved += 1;
      } else if (owned !== null) {
        matches.push({
          ownership: owned,
          settleAfter: new Date(
            object.lastModified.getTime() + RAW_SOURCE_ERASURE_SETTLE_MS,
          ),
        });
      }
    },
  });
  if (mode !== "plan") {
    await persistScan({
      scopedDb,
      hostSourceId,
      previousRevision: state?.revision ?? null,
      startAfter,
      nextKey,
      matches,
      unresolved,
    });
  }
  return {
    type: nextKey === null ? "complete" : "more",
    inspected: page.objects.length,
    owned: matches.length,
    unresolved,
  } as const;
};
