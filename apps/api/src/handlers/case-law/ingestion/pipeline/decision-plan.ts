// parser-output-unchanged: The linked Italian headnotes are planned after parsing and do not alter existing decision outputs.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
import { panic, Result } from "better-result";
import type { InferOk } from "better-result";
import { and, eq, isNull } from "drizzle-orm";

import type { DecisionLanguageIdentity } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  CITATION_SCOPE_METADATA_KEY,
  validatedCitationScopes,
} from "@stll/case-law-parsers/citation-scopes";
import { replacedBlockAnchorsOf } from "@stll/legal-ast/anchor-redirects";
import type { ReplacedBlockAnchor } from "@stll/legal-ast/anchor-redirects";
import { CitationDocument } from "@stll/legal-ast/document-ast";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import type {
  CitationSourceKey,
  DecisionCitationExtraction,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  publisherCitationGap,
  publisherListRecall,
} from "@/api/handlers/case-law/ingestion/citation-recall";
import {
  caseLawCanonicalPayload,
  hasStoredDocument,
  loadPendingMirrorPayload,
  planCorpusWrite,
} from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import type {
  CorpusWritePayload,
  CorpusWritePlan,
} from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { planDecisionDerivations } from "@/api/handlers/case-law/ingestion/pipeline/decision-derivations";
import type { ExistingDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { planDecisionMassime } from "@/api/handlers/case-law/ingestion/pipeline/decision-massime";
import {
  hasPreparedUsableAst,
  type PendingMirrorPayload,
  planDecisionProjection,
  storedDocumentQuality,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { readStoredCorpusCopy } from "@/api/handlers/case-law/ingestion/pipeline/stored-corpus-copy";
import {
  RECONCILE_CONTENTION,
  withdrawalEndFor,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { OwnWithdrawalEnd } from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { RuleCache } from "@/api/handlers/case-law/polarity/rule-engine";
import type { SafeId } from "@/api/lib/branded-types";
import { decisionTextReadableSql } from "@/api/lib/case-law/decision-text-availability";
import {
  caseLawPayloadOwnerFromSelection,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { corpusCarriesDocument } from "@/api/lib/case-law/stored-payload";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  corpusMirrorColumns,
  corpusPayloadDisposition,
  planCorpusDocumentWrite,
  storedCorpusWrite,
  TRIMMED_CORPUS_PAYLOAD_COLUMNS,
} from "@/api/lib/legal-search/corpus-storage";
import type { WriteCorpusResult } from "@/api/lib/legal-search/corpus-storage";
import {
  corpusTombstoneReaderForTx,
  packedAddresses,
} from "@/api/lib/legal-search/corpus-tombstones";
import { payloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";
import { logger } from "@/api/lib/observability/logger";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";
import { sortDeep } from "@/api/lib/sort-deep";

const storedScopeRow = async (
  decisionId: SafeId<"caseLawDecision">,
  scopedDb: ScopedDb,
) => {
  const [row] = await scopedDb((tx) =>
    tx
      .select({
        documentAst: caseLawDecisions.documentAst,
        astS3Key: caseLawDecisions.astS3Key,
        metadata: caseLawDecisions.metadata,
        updateToken: timestampCasToken(caseLawDecisions.updatedAt),
        shown: decisionTextReadableSql(caseLawDecisions).mapWith(Boolean),
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.id, decisionId),
          isNull(caseLawDecisions.redactedAt),
        ),
      )
      .limit(1),
  );
  return row;
};

type StoredScopeStateOptions = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  decisionId: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
  corpus: CaseLawCorpusDependencies;
};

/**
 * A row with the document it stores. Readers refusing the stored copy is an
 * answer, not a failure: reading it again would give the same one, so a write
 * that failed on it could never reach the row. The same holds for a withdrawn
 * row, whose document is not read here at all.
 */
export const storedScopeState = async ({
  decisionId,
  scopedDb,
  corpus,
  signal,
  s3Policy,
}: StoredScopeStateOptions) => {
  const row = await storedScopeRow(decisionId, scopedDb);
  if (row === undefined) {
    return { type: "read" as const, row, ast: undefined };
  }
  if (!row.shown) {
    return { type: "withdrawn" as const, row };
  }
  const { astS3Key } = row;
  const packed = packedAddresses(astS3Key ? [astS3Key] : []);
  const refused =
    packed.length === 0
      ? new Set<string>()
      : await scopedDb(
          async (tx) => await corpusTombstoneReaderForTx(tx)(packed),
        );
  if (refused.size > 0) {
    return { type: "refused" as const, row };
  }
  const ast = await readAdmittedCaseLawPayload(
    caseLawPayloadOwnerFromSelection({
      decisionId,
      generation: row.updateToken,
    }),
    async ({ readCorpusAst }) =>
      astS3Key
        ? await readCorpusAst(astS3Key, {
            report: { documentId: decisionId },
            ...corpus.readBytes,
            ...(signal === undefined ? {} : { signal }),
            ...(s3Policy === undefined ? {} : { s3Policy }),
            // Asked just above, so this read does not ask a second time.
            readTombstones: async () => await Promise.resolve(refused),
          })
        : row.documentAst,
  );
  return { type: "read" as const, row, ast };
};

type ReadReplacedBlockAnchorsOptions = Pick<
  StoredScopeStateOptions,
  "scopedDb" | "corpus"
> & {
  signal: AbortSignal | undefined;
  s3Policy: S3CredentialRefreshOptions | undefined;
  existing: ExistingDecision | undefined;
  corpusPayload: CorpusWritePayload;
  incomingCarriesDocument: boolean;
  storedPayloadUnchanged: boolean;
};

/**
 * The anchors and words of the document this write replaces, read before the
 * transaction (a canonical row's document is in object storage), so the write
 * can record where each anchor the new document drops went. Null when the
 * write replaces no stored document. Empty when it drops no anchor anybody can
 * name: the same document is stored again, or readers refuse the stored one,
 * which must not keep its replacement from being stored.
 */
const readReplacedBlockAnchors = async ({
  existing,
  corpusPayload,
  incomingCarriesDocument,
  storedPayloadUnchanged,
  scopedDb,
  corpus,
  signal,
  s3Policy,
}: ReadReplacedBlockAnchorsOptions): Promise<ReplacedBlockAnchor[] | null> => {
  if (
    existing === undefined ||
    !incomingCarriesDocument ||
    storedPayloadUnchanged
  ) {
    return null;
  }
  if (existing.contentHash === corpusContentHash(corpusPayload)) {
    return [];
  }
  const stored = await storedScopeState({
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
    decisionId: existing.id,
    scopedDb,
    corpus,
  });
  if (stored.type === "refused") {
    return [];
  }
  return stored.type === "read" &&
    stored.ast !== undefined &&
    hasPreparedUsableAst(stored.ast)
    ? replacedBlockAnchorsOf(new CitationDocument(stored.ast))
    : null;
};

type VerifyStoredCitationScopesOptions = Omit<
  StoredScopeStateOptions,
  "decisionId"
> & {
  existing: ExistingDecision | undefined;
  pendingMirrorPayload: PendingMirrorPayload | null;
  reusedCitationScopeEnvelope: unknown;
};

const verifyStoredCitationScopes = async ({
  existing,
  pendingMirrorPayload,
  reusedCitationScopeEnvelope,
  scopedDb,
  corpus,
  signal,
  s3Policy,
}: VerifyStoredCitationScopesOptions) => {
  // Opinion scopes address the structure being discarded; the row CAS below
  // still protects a concurrently replaced envelope.
  if (pendingMirrorPayload?.astStatus === "text-only") {
    return Result.ok(false);
  }
  if (existing === undefined || reusedCitationScopeEnvelope === undefined) {
    return Result.ok(false);
  }
  const snapshot = await storedScopeState({
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
    decisionId: existing.id,
    scopedDb,
    corpus,
  });
  if (
    JSON.stringify(
      sortDeep(snapshot.row?.metadata?.[CITATION_SCOPE_METADATA_KEY] ?? null),
    ) !== JSON.stringify(sortDeep(reusedCitationScopeEnvelope))
  ) {
    return Result.ok(true);
  }
  if (pendingMirrorPayload === null && snapshot.type !== "read") {
    // Nobody is served the document the envelope describes, so there is
    // nothing to check it against. The row write keeps the envelope while the
    // row still stores that document, and drops it once the row is emptied.
    return Result.ok(false);
  }
  const storedAst = snapshot.type === "read" ? snapshot.ast : undefined;
  const ast = pendingMirrorPayload?.ast ?? storedAst;
  const verified = validatedCitationScopes(snapshot.row?.metadata ?? {}, ast);
  if (Result.isError(verified)) {
    const latest = await storedScopeRow(existing.id, scopedDb);
    if (
      JSON.stringify(sortDeep(latest)) !==
      JSON.stringify(sortDeep(snapshot.row))
    ) {
      return Result.ok(true);
    }
    return Result.err(verified.error);
  }
  return Result.ok(false);
};

type ReportCitationRecallOptions = {
  adapterKey: CitationSourceKey;
  result: IngestionResult;
  citations: readonly DecisionCitationExtraction["citations"][number][];
  incomingCarriesDocument: boolean;
  preserveStoredDocument: boolean;
};

/**
 * Where the publisher supplies its own cited-decisions list, it is the
 * one ground truth extraction can be measured against without measuring
 * it against itself. Computed here, emitted only after the row write
 * commits (a replayed decision must not re-count) — and emitted for
 * zero-gap decisions too, or aggregated events could not produce a
 * recall denominator.
 * Measured only when the incoming payload carries a document: an empty
 * payload has nothing for extraction to find, so every publisher
 * citation would read as missed — on document-preserving refreshes and
 * equally when a concurrent backfill wins the row between the read and
 * the transaction. Emitted here rather than after the write because an
 * ambiguous timeout can commit the row yet throw, and the replay
 * dedup-skips before re-measuring; the source hash is the identity a
 * consumer deduplicates retries on.
 */
const reportCitationRecall = ({
  adapterKey,
  result,
  citations,
  incomingCarriesDocument,
  preserveStoredDocument,
}: ReportCitationRecallOptions): void => {
  if (
    incomingCarriesDocument &&
    !preserveStoredDocument &&
    result.publisherCitedCases &&
    result.publisherCitedCases.length > 0
  ) {
    const recall = publisherCitationGap({
      caseNumber: result.caseNumber,
      extracted: citations.map((c) => c.citationText),
      publisherCited: result.publisherCitedCases,
    });
    const listRecall = publisherListRecall(recall);
    const level = recall.missed.length > 0 ? "warn" : "info";
    logger[level]("case_law.ingestion.citation_recall", {
      source: adapterKey,
      jurisdiction: result.country,
      caseNumber: result.caseNumber,
      language: result.language,
      url: result.sourceUrl ?? "",
      sourceHash: result.rawHash,
      publisherCitedCount: recall.publisherCitedCount,
      missedCount: recall.missed.length,
      // Absent when nothing on the list is comparable, so a metric that
      // averages it per source never reads an empty list as a perfect one.
      ...(listRecall === null ? {} : { recall: listRecall }),
      missed: recall.missed.slice(0, 10).join("; "),
    });
  }
};

/**
 * The payload a write stores and the row columns that record it, the
 * extraction warnings among them: the one owner of that projection. The
 * write stores it and reports its quality; replay compares it.
 */
export const planDecisionPayload = ({
  sourceId,
  ...options
}: PlanCorpusPayloadOptions & { sourceId: SafeId<"caseLawSource"> }) => {
  const planned = planCorpusPayload(options);
  if (planned.isErr()) {
    return planned;
  }
  const quality = storedDocumentQuality({
    result: options.result,
    payload: planned.value.corpusPayload,
    sourceId,
    preserveStoredDocument: options.preserveStoredDocument,
    pendingMirrorPayload: options.pendingMirrorPayload,
  });
  const { warnings } = quality;
  return Result.ok({
    ...planned.value,
    /** Recorded among the payload columns whenever the write states any. */
    extractionWarnings: warnings,
    payloadColumns:
      warnings === undefined
        ? planned.value.payloadColumns
        : { ...planned.value.payloadColumns, extractionWarnings: warnings },
    reportQuality: quality.report,
  });
};

type PlanCorpusPayloadOptions = {
  result: IngestionResult;
  existing: ExistingDecision | undefined;
  decisionId: SafeId<"caseLawDecision">;
  corpus: CaseLawCorpusDependencies;
  preserveStoredDocument: boolean;
  pendingMirrorPayload: PendingMirrorPayload | null;
  /** The write whose objects the row says are stored, unless they are refused. */
  confirmedWrite: WriteCorpusResult | null;
};

/**
 * The payload plan of a write, and the stored copy it may keep. Only a plan
 * that would keep the copy asks whether readers serve it: most writes store a
 * new document, and their plan is the same whatever the answer.
 */
const planConfirmedPayload = async ({
  scopedDb,
  endsWithdrawal,
  ...options
}: Omit<Parameters<typeof planDecisionPayload>[0], "confirmedWrite"> &
  Pick<PlanDecisionWriteOptions, "endsWithdrawal" | "scopedDb">) => {
  const { existing } = options;
  const storedWrite =
    existing === undefined ? null : storedCorpusWrite(existing);
  const planned = planDecisionPayload({
    ...options,
    confirmedWrite: storedWrite,
  });
  if (planned.isErr()) {
    return planned;
  }
  if (existing === undefined || !planned.value.storedPayloadUnchanged) {
    return Result.ok({ ...planned.value, confirmedWrite: null });
  }
  const copy = await readStoredCorpusCopy({
    existing,
    withdrawalEnd: withdrawalEndFor(endsWithdrawal, existing.id),
    scopedDb,
  });
  if (copy.type === "confirmed") {
    return Result.ok({ ...planned.value, confirmedWrite: copy.written });
  }
  const storedAgain = planDecisionPayload({ ...options, confirmedWrite: null });
  return storedAgain.isErr()
    ? storedAgain
    : Result.ok({ ...storedAgain.value, confirmedWrite: null });
};

/**
 * The canonical payload this write stores, where it ends up, and the row
 * columns that record it.
 */
const planCorpusPayload = ({
  result,
  existing,
  decisionId,
  corpus,
  preserveStoredDocument,
  pendingMirrorPayload,
  confirmedWrite,
}: PlanCorpusPayloadOptions) => {
  // Corpus objects and every publisher alias now share the UUID reserved by
  // identity resolution before any external write.

  const payload =
    pendingMirrorPayload === null
      ? caseLawCanonicalPayload(result)
      : Result.ok(pendingMirrorPayload);
  if (payload.isErr()) {
    return payload;
  }
  const corpusPayload: CorpusWritePayload = {
    documentId: decisionId,
    jurisdiction: result.country,
    ...payload.value,
  };
  const mirrorCarriesDocument = payloadCarriesDocument(corpusPayload);

  // A payload with no document has nothing to put in the corpus: its
  // mirror write stores nothing and settles the row with no pointers.
  // Writing that settled state directly is the same row, without taking it
  // through pending and back on every refresh of a document-less decision.
  const modePlan: CorpusWritePlan =
    mirrorCarriesDocument || pendingMirrorPayload !== null
      ? planCorpusWrite(corpus.mode)
      : { type: "postgres-only" };

  // The publisher's page can move while the document it carries does not.
  // A settled row that already records this exact payload in the corpus
  // keeps it: writing it back into the row as pending, only for the settle
  // to put the same pointers back, rewrites the whole document for nothing.
  // Asked of the corpus write's own planner, which compares the keys and
  // not the hash alone: a payload whose jurisdiction moved must still land
  // under its new partition. The write is fenced on the recorded hash, so
  // a payload replaced since the read is not taken for this one.
  const storedPayloadUnchanged =
    existing !== undefined &&
    modePlan.type !== "postgres-only" &&
    existing.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED &&
    corpusCarriesDocument(existing.contentHash) &&
    planCorpusDocumentWrite({
      ...corpusPayload,
      stored: confirmedWrite,
    }).type === "skipped-unchanged";

  const corpusPlan: CorpusWritePlan =
    (preserveStoredDocument && pendingMirrorPayload === null) ||
    storedPayloadUnchanged
      ? { type: "preserve-stored" }
      : modePlan;

  // A pending mirror's payload was read out of the row, and the write that
  // replays it is fenced on the observation that stored it, so the row
  // already holds exactly this payload. Writing it back would copy the
  // whole document into a new row version to say the same thing.
  const postgresPayload = (() => {
    if (pendingMirrorPayload === null) {
      return {
        fulltext: corpusPayload.text,
        sections: corpusPayload.sections,
        documentAst: corpusPayload.ast,
      };
    }
    return pendingMirrorPayload.astStatus === "text-only"
      ? { documentAst: pendingMirrorPayload.ast }
      : {};
  })();

  const payloadColumns = (() => {
    switch (corpusPlan.type) {
      case "postgres-only":
        // This refresh supersedes whatever the corpus holds and nothing
        // will follow to rewrite the pointers, so a row carrying keys from
        // an earlier canonical/dual-write period would point at objects
        // that no longer match its columns. Clear them.
        return {
          ...postgresPayload,
          ...corpusMirrorColumns({
            status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
            written: null,
            fulltextBytes: fulltextBytesOf(corpusPayload.text),
          }),
        };
      case "postgres-mirrored":
      case "object-storage":
        // Persist retry intent with the Postgres payload. Clearing every old
        // pointer makes the pending branch structurally unable to serve a
        // stale mirror while an unchanged replay repairs it.
        return {
          ...postgresPayload,
          ...corpusMirrorColumns({
            status: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
          }),
        };
      case "preserve-stored":
        // Every pointer into object storage stays exactly as stored.
        // Leaving the payload out of the update is what preserves it,
        // except where the corpus is confirmed to hold this exact payload
        // and the mode keeps it only there: those columns converge to
        // the trimmed shape the settle would have left.
        return storedPayloadUnchanged &&
          corpusPayloadDisposition({
            mode: corpus.mode,
            written: storedCorpusWrite(existing),
          }) === "trim"
          ? { ...TRIMMED_CORPUS_PAYLOAD_COLUMNS }
          : {};
      default: {
        corpusPlan satisfies never;
        return panic(`Unhandled corpus write plan: ${String(corpusPlan)}`);
      }
    }
  })();

  return Result.ok({
    corpusPayload,
    corpusPlan,
    mirrorCarriesDocument,
    payloadColumns,
    storedPayloadUnchanged,
  });
};

type PlanDecisionWriteOptions = {
  /** The source's registry key; names the source in the recall event. */
  adapterKey: CitationSourceKey;
  /** What the source declares groups its language versions. */
  languageIdentity: DecisionLanguageIdentity;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  metadataUrlSchema?: unknown;
  result: IngestionResult;
  existing: ExistingDecision | undefined;
  decisionId: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  scopedDb: ScopedDb;
  corpus: CaseLawCorpusDependencies;
  incomingCarriesDocument: boolean;
  polarityRules: RuleCache | undefined;
  endsWithdrawal?: OwnWithdrawalEnd | undefined;
};

/** The scope envelope a refresh with no document keeps from the row. */
export const reusedCitationScopeEnvelopeOf = ({
  existing,
  incomingCarriesDocument,
}: Pick<PlanDecisionWriteOptions, "existing" | "incomingCarriesDocument">) =>
  !incomingCarriesDocument && existing?.metadata
    ? existing.metadata[CITATION_SCOPE_METADATA_KEY]
    : undefined;

export const readPreservedPayload = async ({
  existing,
  incomingCarriesDocument,
  scopedDb,
}: Pick<
  PlanDecisionWriteOptions,
  "existing" | "incomingCarriesDocument" | "scopedDb"
>) => {
  const preserveStoredDocument =
    existing !== undefined &&
    !incomingCarriesDocument &&
    (await hasStoredDocument(existing.id, scopedDb));
  const pending =
    existing?.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.PENDING &&
    !incomingCarriesDocument
      ? await loadPendingMirrorPayload(existing.id, scopedDb)
      : Result.ok(null);
  if (pending.isErr()) {
    return pending;
  }
  const pendingMirrorPayload = pending.value;

  return Result.ok({ preserveStoredDocument, pendingMirrorPayload });
};

export { planDecisionDerivations } from "@/api/handlers/case-law/ingestion/pipeline/decision-derivations";

/**
 * Everything the row write needs, computed before its transaction opens:
 * the payload and where it is stored, the identifiers, and the references
 * read out of the document.
 */
export const planDecisionWrite = async ({
  adapterKey,
  metadataUrlSchema,
  result,
  existing,
  decisionId,
  sourceId,
  scopedDb,
  corpus,
  incomingCarriesDocument,
  polarityRules,
  signal,
  s3Policy,
  languageIdentity,
  endsWithdrawal,
}: PlanDecisionWriteOptions) => {
  // A metadata-first source keeps refreshing a decision it has no
  // document for: the list endpoint's fields change, the hash moves, and
  // the adapter returns the same empty AST it returned at first sight.
  // Applying that over a decision whose document has since arrived — by
  // hydration or backfill — would put the empty AST back, and under
  // corpus storage would rewrite the objects empty and move the row's
  // keys onto them, which is precisely the state the repair pass exists
  // to undo. Nothing the refresh carries is a document, so nothing it
  // carries may replace one: the metadata is updated and the payload,
  // its object-storage pointers and the citations drawn from it are left
  // as they are.
  const preserved = await readPreservedPayload({
    existing,
    incomingCarriesDocument,
    scopedDb,
  });
  if (preserved.isErr()) {
    return preserved;
  }
  const { preserveStoredDocument, pendingMirrorPayload } = preserved.value;

  const reusedCitationScopeEnvelope = reusedCitationScopeEnvelopeOf({
    existing,
    incomingCarriesDocument,
  });
  const verified = await verifyStoredCitationScopes({
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
    scopedDb,
    corpus,
    existing,
    pendingMirrorPayload,
    reusedCitationScopeEnvelope,
  });
  if (Result.isError(verified)) {
    return Result.err(verified.error);
  }
  if (verified.value) {
    return Result.ok(RECONCILE_CONTENTION);
  }

  const projected = planDecisionProjection({
    languageIdentity,
    metadataUrlSchema,
    result,
    sourceId,
    sourceKey: adapterKey,
    onCitations: (citations) => {
      reportCitationRecall({
        adapterKey,
        result,
        citations,
        incomingCarriesDocument,
        preserveStoredDocument,
      });
    },
  });
  if (Result.isError(projected)) {
    return Result.err(projected.error);
  }
  const {
    caseNumberType,
    citations,
    docketColumns,
    identifierRows,
    languageGroupKey,
    preparedMetadata,
    preparedResult,
    sections,
  } = projected.value;

  const payloadPlan = await planConfirmedPayload({
    result: preparedResult,
    existing,
    endsWithdrawal,
    decisionId,
    corpus,
    preserveStoredDocument,
    pendingMirrorPayload,
    scopedDb,
    sourceId,
  });
  if (payloadPlan.isErr()) {
    return payloadPlan;
  }
  const {
    confirmedWrite,
    corpusPayload,
    corpusPlan,
    mirrorCarriesDocument,
    payloadColumns,
    reportQuality,
    storedPayloadUnchanged,
  } = payloadPlan.value;
  reportQuality();

  const incomingCitationKey = docketColumns.citationKey;
  // Built here, outside the write transaction: classifying a citation
  // reads the polarity rules, and the write path must not hold a row
  // lock across that read. The citing row is either the one identity
  // resolution found or the one this attempt is about to insert under
  // the id it already reserved.
  const derived = await planDecisionDerivations({
    citations,
    citingDecisionId: existing?.id ?? decisionId,
    polarityRules,
    result,
    scopedDb,
    sections,
  });
  if (derived.isErr()) {
    return Result.err(derived.error);
  }
  return Result.ok({
    ...derived.value,
    massime: planDecisionMassime({
      adapterKey,
      sourceDocumentId: preparedResult.sourceDocumentId,
      metadata: preparedResult.metadata,
      linkedMassime: preparedResult.linkedMassime,
    }),
    caseNumberType,
    docketColumns,
    preparedMetadata,
    preparedResult,
    reusedCitationScopeEnvelope,
    confirmedWrite,
    corpusPayload,
    corpusPlan,
    identifierRows,
    incomingCitationKey,
    languageGroupKey,
    mirrorCarriesDocument,
    payloadColumns,
    pendingMirrorPayload,
    replacedBlockAnchors: await readReplacedBlockAnchors({
      existing,
      corpusPayload,
      incomingCarriesDocument,
      storedPayloadUnchanged,
      scopedDb,
      corpus,
      signal,
      s3Policy,
    }),
    storedPayloadUnchanged,
  });
};

/** What the row write is given to write, as planned before it. */
export type DecisionWritePlan = Exclude<
  InferOk<Awaited<ReturnType<typeof planDecisionWrite>>>,
  typeof RECONCILE_CONTENTION
>;
