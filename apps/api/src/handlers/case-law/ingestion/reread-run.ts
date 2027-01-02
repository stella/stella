import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions as d } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { preserveStoredTextAfterParseFailure } from "@/api/lib/case-law/decision-text";
import {
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawAst,
  readAdmittedCaseLawSections,
  readAdmittedCaseLawStoredRaw,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import { evaluateRereadGate } from "@/api/lib/case-law/reread-gate";
import { stopReread } from "@/api/lib/case-law/reread-ledger";
import { rereadRefusal } from "@/api/lib/case-law/reread-store";
import { lockPendingReplacementTx } from "@/api/lib/db/aggregate-lock";
import { activeCaseLawCorpusUploadExistsSql } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { withRenewingCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { RAW_SOURCE_FAMILY } from "@/api/lib/legal-search/raw-source-family";
import { rawDocumentPayloadKey } from "@/api/lib/legal-search/raw-source-storage";

import { czNsAdapter } from "./adapters/cz-ns";
import { caseLawCanonicalPayload } from "./pipeline/corpus-mirror";
import { processStoredDecision } from "./pipeline/decision";
import { readObservedDecision } from "./pipeline/decision-identity";
import {
  hasPreparedUsableAst,
  planDecisionProjection,
} from "./pipeline/decision-projection";
import {
  payloadMismatch,
  priorTextAgrees,
  readerContextColumns,
  replacementIdentity,
  settleReplacementTx,
} from "./pipeline/decision-reread";
import type { CaseLawCorpusDependencies } from "./pipeline/dependencies";
import { PROCESS_DECISION_STATUS } from "./pipeline/outcomes";
import { sourceContractForAdapter } from "./pipeline/source-contract";
import { allocateSourceObservationOrder } from "./pipeline/source-observation";
import type { ProtectedReplacement } from "./pipeline/types";

export type RereadContext = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  corpus: CaseLawCorpusDependencies;
  raw?: (
    ...args: Parameters<typeof readAdmittedCaseLawStoredRaw>
  ) => ReturnType<StoredRawResultReader>;
  signal?: AbortSignal | undefined;
};
type Address = Pick<
  typeof d.$inferSelect,
  | "textS3Key"
  | "normalizedS3Key"
  | "astS3Key"
  | "sourceRawS3Key"
  | "contentHash"
>;
export async function readPrior(
  {
    sourceId,
    corpus,
    signal,
    // oxlint-disable-next-line checked-stored-payload-read/checked-stored-payload-read -- Compared below with the whole key this decision writes, which also refuses another decision's object.
    raw = readAdmittedCaseLawStoredRaw,
  }: RereadContext,
  decisionId: string,
  {
    sourceRawS3Key: key,
    contentHash,
    textS3Key,
    normalizedS3Key,
    astS3Key,
  }: Address,
) {
  if (!key || !contentHash || !textS3Key || !normalizedS3Key || !astS3Key) {
    return null;
  }
  const owner = caseLawPayloadOwnerFromSelection({
    decisionId,
    generation: contentHash,
  });
  const original = (
    await raw(owner, key, undefined, signal, {
      mode: "replay-strict",
      timeoutMs: 30_000,
    })
  ).unwrap("The stored original could not be read");
  signal?.throwIfAborted();
  if (
    !original ||
    key !==
      rawDocumentPayloadKey(
        {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId,
          documentId: decisionId,
        },
        sha256Hex(original),
      )
  ) {
    return null;
  }
  const read = signal ? { ...corpus.readBytes, signal } : corpus.readBytes;
  const prior = {
    text: await readAdmittedCaseLawText(owner, textS3Key, read),
    sections: await readAdmittedCaseLawSections(owner, normalizedS3Key, read),
    ast: await readAdmittedCaseLawAst(owner, astS3Key, read),
  };
  return corpusContentHash(prior) === contentHash ? { prior, original } : null;
}

function judge(metadata: Record<string, unknown> | null) {
  const value = metadata?.["judge"] ?? null;
  return typeof value === "string" || value === null
    ? value
    : panic("Invalid judge");
}

async function readInput(
  { scopedDb, sourceId }: RereadContext,
  decisionId: SafeId<"caseLawDecision">,
) {
  const [stored] = await scopedDb(
    async (tx) =>
      await tx
        .select({
          reason: rereadRefusal,
          identity: replacementIdentity,
          reader: readerContextColumns,
          mirror: d.corpusMirrorStatus,
          hash: d.sourceHash,
          uploading: activeCaseLawCorpusUploadExistsSql(d.id),
        })
        .from(d)
        .where(and(eq(d.id, decisionId), eq(d.sourceId, sourceId)))
        .limit(1),
  );
  if (!stored) {
    return "not_in_source";
  }
  const { identity: row } = stored;
  if (stored.reason) {
    return stored.reason;
  }
  if (stored.mirror !== "settled" || stored.uploading) {
    return "mirror_busy";
  }
  const { sourceRawS3Key, textS3Key, normalizedS3Key, astS3Key } = row;
  if (!sourceRawS3Key || !textS3Key || !normalizedS3Key || !astS3Key) {
    return "missing_old_corpus_keys";
  }
  if (
    stored.reader.parsedOriginal !== null &&
    stored.reader.parsedOriginal !== sourceRawS3Key
  ) {
    return "separate_parsed_original";
  }
  return { stored, sourceRawS3Key };
}
export async function prepareReread(
  ctx: RereadContext,
  decisionId: SafeId<"caseLawDecision">,
  sealedInput?: string,
) {
  const { sourceId } = ctx;
  const available = await readInput(ctx, decisionId);
  if (typeof available === "string") {
    return available;
  }
  const { stored, sourceRawS3Key } = available;
  const {
    identity: row,
    reader: { sourceUrl, documentUrl, contentType },
  } = stored;
  const bytes = await readPrior(ctx, decisionId, row);
  if (
    !bytes ||
    !hasPreparedUsableAst(bytes.prior.ast) ||
    sha256Hex(bytes.original) !== stored.hash
  ) {
    return "missing_object";
  }
  const { original, prior } = bytes;
  if (!priorTextAgrees(prior)) {
    return "prior_text_disagrees";
  }
  const inputDigest = sha256Hex(JSON.stringify([stored, sha256Hex(original)]));
  if (sealedInput !== undefined && sealedInput !== inputDigest) {
    return "input_changed";
  }
  const failure = (reason: string) => (sealedInput ? "output_changed" : reason);
  const replay = czNsAdapter.reparseStoredRaw ?? panic("Missing reader");
  const parsed = await replay({
    ...row,
    raw: original,
    metadata: row.metadata ?? {},
    sourceUrl,
    documentUrl,
    contentType,
  });
  if (parsed.type !== "parsed") {
    return failure("reader_rejected");
  }
  const input = parsed.result;
  const source = czNsAdapter.key;
  const { languageIdentity, metadataUrlSchema } =
    sourceContractForAdapter(source);
  const observed = readObservedDecision({ input, metadataUrlSchema });
  if (observed.isErr()) {
    return failure("invalid_identity");
  }
  const projection = planDecisionProjection({
    result: observed.value.observed,
    sourceId,
    languageIdentity,
    metadataUrlSchema,
  });
  if (projection.isErr()) {
    return failure("invalid_projection");
  }
  const {
    preparedResult: doc,
    preparedMetadata,
    docketColumns,
  } = projection.value;
  const payload = caseLawCanonicalPayload(doc);
  if (payload.isErr() || !hasPreparedUsableAst(payload.value.ast)) {
    return failure("invalid_payload");
  }
  const metadata = preserveStoredTextAfterParseFailure({
    incomingMetadata: preparedMetadata,
    storedMetadata: row.metadata,
    textFields: doc.textFields,
  });
  const gate = evaluateRereadGate({
    source,
    rawKey: sourceRawS3Key,
    rawBytes: original,
    oldRow: {
      ...row,
      judge: judge(row.metadata),
      blocks: bytes.prior.ast.blocks,
    },
    newDoc: {
      metadata,
      judge: judge(metadata),
      blocks: payload.value.ast.blocks,
      textFields: doc.textFields,
      contentHash: corpusContentHash(payload.value),
      caseNumber: docketColumns.caseNumber,
      caseNumberType: docketColumns.caseNumberType,
      court: doc.court,
      courtId: doc.courtId ?? null,
      country: doc.country,
      language: doc.language,
      sheetNumber: doc.sheetNumber ?? null,
      ecli: doc.ecli ?? null,
      decisionDate: doc.decisionDate ?? null,
      decisionType: doc.decisionType ?? null,
      sourceDocumentId: doc.sourceDocumentId ?? null,
    },
  });
  if (gate.type === "allow") {
    const cause = payloadMismatch(payload.value, gate);
    if (cause) {
      return failure(`payload_mismatch.${cause}`);
    }
  }
  // Seal the explanation with the hash. Reports must survive later edits,
  // parser upgrades and expiry of the displaced document.
  const diffClasses = gate.type === "allow" ? gate.diffClasses : [];
  const outputDigest = JSON.stringify({
    digest: sha256Hex(JSON.stringify(gate.preconditions.newDoc)),
    diffClasses,
  });
  return {
    sourceId,
    decisionId,
    sourceRawS3Key,
    input,
    original,
    prior,
    gate,
    inputDigest,
    outputDigest,
    diffClasses,
    readerContext: JSON.stringify(stored.reader),
  };
}

export async function applyReread(
  ctx: RereadContext,
  item: ProtectedReplacement["item"] & {
    decisionId: SafeId<"caseLawDecision">;
    inputDigest: string;
    outputDigest: string;
  },
) {
  const { sourceId, scopedDb, corpus } = ctx;
  const { decisionId } = item;
  const plan = await prepareReread(ctx, decisionId, item.inputDigest);
  if (
    typeof plan === "string" ||
    plan.outputDigest !== item.outputDigest ||
    plan.gate.type !== "allow"
  ) {
    await scopedDb(async (tx) => {
      if (
        !(await lockPendingReplacementTx(tx, { item, decisionId, sourceId }))
      ) {
        return;
      }
      if (
        typeof plan !== "string" &&
        plan.outputDigest === item.outputDigest &&
        plan.gate.type === "unchanged"
      ) {
        await settleReplacementTx(tx, item, { state: "unchanged" });
      } else if (plan === "output_changed" || typeof plan !== "string") {
        await stopReread(tx, item.runId, "output_changed");
      } else {
        await settleReplacementTx(tx, item, { state: "moved" });
      }
    });
    return "finished";
  }
  const attempt = await withRenewingCaseLawSourceIngestionLease(
    { scopedDb, sourceId, signal: undefined, waitForTimer: undefined },
    async ({ lease, signal }) => {
      const observationOrder = await allocateSourceObservationOrder({
        scopedDb,
        sourceId,
        leaseToken: lease.leaseToken,
      });
      const result = await processStoredDecision({
        ...plan,
        item: { ...item, readerContext: plan.readerContext },
        mode: "reread",
        corpus,
        signal,
        scopedDb: lease.fencedDb,
        observationOrder,
        observedAt: new Date(),
      });
      return (
        result.isOk() &&
        result.value.status !== PROCESS_DECISION_STATUS.RETRYABLE
      );
    },
  );
  if (attempt === null) {
    return "busy";
  }
  return attempt.type === "finished" && attempt.value ? "finished" : "error";
}
