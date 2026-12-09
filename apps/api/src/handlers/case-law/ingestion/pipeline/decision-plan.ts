// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
import { panic, Result } from "better-result";
import type { InferErr, InferOk } from "better-result";
import { eq } from "drizzle-orm";

import type { ExtractionWarnings } from "@stll/api-contract/case-law-extraction-warnings";
import type { DecisionLanguageIdentity } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  CITATION_SCOPE_METADATA_KEY,
  citationScopeEnvelope,
  CitationScopesRejectedError,
  validatedCitationScopes,
} from "@stll/case-law-parsers/citation-scopes";
import {
  markupResidueIn,
  markupResidueWarnings,
} from "@stll/case-law-parsers/markup-residue";
import {
  TEXT_ENCODING_INCOMPLETE,
  TEXT_MISDECODED,
  textEncodingReport,
} from "@stll/case-law-parsers/text-encoding";
import {
  AST_MARKUP_RESIDUE,
  storedDecisionSignal,
} from "@stll/case-law-parsers/validate-ast";
import { replacedBlockAnchorsOf } from "@stll/legal-ast/anchor-redirects";
import { isDocumentAstInAnyBlockOrder } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
} from "@/api/db/schema";
import { decisionProceduralKeys } from "@/api/handlers/case-law/citation-kind";
import {
  decisionIdentifiersFromMetadata,
  extractDecisionCitations,
  normalizeDecisionIdentifierIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import type {
  DecisionCitationExtraction,
  DecisionCitationRejection,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/handlers/case-law/ingestion/citation-mode";
import {
  publisherCitationGap,
  publisherListRecall,
} from "@/api/handlers/case-law/ingestion/citation-recall";
import {
  annotationOnlyCitationPlan,
  planDecisionCitations,
  withoutSelfCitations,
} from "@/api/handlers/case-law/ingestion/pipeline/citations";
import type { CitationPlan } from "@/api/handlers/case-law/ingestion/pipeline/citations";
import {
  caseLawCanonicalPayload,
  decisionSections,
  hasStoredDocument,
  loadPendingMirrorPayload,
  planCorpusWrite,
} from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import type {
  CorpusWritePayload,
  CorpusWritePlan,
} from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import type { ExistingDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { planDecisionReviews } from "@/api/handlers/case-law/ingestion/pipeline/decision-reviews";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { nssPublisherColumns } from "@/api/handlers/case-law/ingestion/pipeline/nss-publisher-columns";
import { RECONCILE_CONTENTION } from "@/api/handlers/case-law/ingestion/pipeline/types";
import type { RuleCache } from "@/api/handlers/case-law/polarity/rule-engine";
import type { SafeId } from "@/api/lib/branded-types";
import { toPlainTextMetadataObject } from "@/api/lib/case-law/plain-text";
import type { PlainTextError } from "@/api/lib/case-law/plain-text";
import { fitsSearchCandidateRow } from "@/api/lib/case-law/search-candidate-row-bound-sql";
import { corpusCarriesDocument } from "@/api/lib/case-law/stored-payload";
import {
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import { payloadCarriesDocument } from "@/api/lib/legal-search/corpus-content-hash";
import { fulltextBytesOf } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  corpusMirrorColumns,
  corpusPayloadDisposition,
  planCorpusDocumentWrite,
  readCorpusAst,
  storedCorpusWrite,
  TRIMMED_CORPUS_PAYLOAD_COLUMNS,
} from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { decisionLanguageGroupKey } from "@/api/lib/legal-search/decision-language-identity";
import { parsePrimaryReferenceType } from "@/api/lib/legal-search/decision-primary-reference";
import { logger } from "@/api/lib/observability/logger";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";
import { sortDeep } from "@/api/lib/sort-deep";

/** The writer contract without the head-matter order rule, with content. */
const hasPreparedUsableAst = (
  ast: IngestionResult["documentAst"] | null,
): ast is DocumentAst =>
  isDocumentAstInAnyBlockOrder(ast) && ast.blocks.length > 0;

type PendingMirrorPayload = InferOk<
  Awaited<ReturnType<typeof loadPendingMirrorPayload>>
>;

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
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId))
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

const storedScopeState = async ({
  decisionId,
  scopedDb,
  corpus,
  signal,
  s3Policy,
}: StoredScopeStateOptions) => {
  const row = await storedScopeRow(decisionId, scopedDb);
  const ast = row?.astS3Key
    ? await readCorpusAst(row.astS3Key, {
        report: { documentId: decisionId },
        ...corpus.readBytes,
        ...(signal === undefined ? {} : { signal }),
        ...(s3Policy === undefined ? {} : { s3Policy }),
        readTombstones: async (locations) =>
          await scopedDb(
            async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
          ),
      })
    : row?.documentAst;
  return { row, ast };
};

type ReadReplacedBlockAnchorsOptions = Pick<
  StoredScopeStateOptions,
  "scopedDb" | "corpus"
> & {
  signal: AbortSignal | undefined;
  s3Policy: S3CredentialRefreshOptions | undefined;
  existing: ExistingDecision | undefined;
  incomingCarriesDocument: boolean;
  storedPayloadUnchanged: boolean;
};

/**
 * The anchors and words of the document this write replaces, read before the
 * transaction (a canonical row's document is in object storage), so the write
 * can record where each anchor the new document drops went. Null when the
 * write replaces no stored document.
 */
const readReplacedBlockAnchors = async ({
  existing,
  incomingCarriesDocument,
  storedPayloadUnchanged,
  scopedDb,
  corpus,
  signal,
  s3Policy,
}: ReadReplacedBlockAnchorsOptions) => {
  if (
    existing === undefined ||
    !incomingCarriesDocument ||
    storedPayloadUnchanged
  ) {
    return null;
  }
  const { ast } = await storedScopeState({
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
    decisionId: existing.id,
    scopedDb,
    corpus,
  });
  return ast !== undefined && hasPreparedUsableAst(ast)
    ? replacedBlockAnchorsOf(ast)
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
  const ast = pendingMirrorPayload?.ast ?? snapshot.ast;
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

type ReportStoredDocumentQualityOptions = {
  result: Pick<
    IngestionResult,
    "caseNumber" | "language" | "sourceUrl" | "documentUrl"
  >;
  payload: Pick<CorpusWritePayload, "text" | "ast">;
  sourceId: SafeId<"caseLawSource">;
  preserveStoredDocument: boolean;
  pendingMirrorPayload: PendingMirrorPayload | null;
};

/**
 * Report a stored decision with no text, text without structure, or markup
 * that survived into its text.
 *
 * The retention check (`retention/retention-check.ts`) reports the
 * quality of every parsed document against its source's projection,
 * but a source whose parser never runs builds no document for it to
 * check. Emit the same signal here so every stored decision is
 * accounted for, and
 * split the severity the same way: no text is an error, text without
 * structure is a warning. A refresh that preserves the stored document
 * reports nothing: it did not store an empty decision, it left a full
 * one alone, and these errors are what an operator sweeps for.
 */
export const storedDocumentQuality = ({
  result,
  payload: { text: fulltext, ast: documentAst },
  sourceId,
  preserveStoredDocument,
  pendingMirrorPayload,
}: ReportStoredDocumentQualityOptions): {
  warnings: ExtractionWarnings | undefined;
  /** Log what the stored document's quality says; the write calls it. */
  report: () => void;
} => {
  if (preserveStoredDocument || pendingMirrorPayload !== null) {
    return { warnings: undefined, report: () => undefined };
  }
  const reports: (() => void)[] = [];
  const warnings = markupResidueWarnings(fulltext ?? "");
  const astBlocks = hasPreparedUsableAst(documentAst)
    ? documentAst.blocks.length
    : 0;
  const signal = storedDecisionSignal({
    hasFulltext: Boolean(fulltext),
    astBlocks,
  });
  if (signal) {
    warnings.push({
      rule: fulltext ? "ast-missing" : "document-empty",
      count: 1,
      firstOffsets: [],
    });
    const subject = {
      sourceId,
      caseNumber: result.caseNumber,
      language: result.language,
      url: result.sourceUrl ?? result.documentUrl ?? "",
      fulltextLength: fulltext?.length ?? 0,
    };
    reports.push(() => {
      if (signal.level === "error") {
        logger.error(signal.event, subject);
      } else {
        logger.warn(signal.event, subject);
      }
    });
  }

  // Same reasoning for markup that survived into the text: the retention
  // check reports a parsed document's blocks, so this covers the
  // decisions no parser produced — the source's payload stored verbatim
  // as the document. Skipped where a stored document is being preserved,
  // which stores no text of its own.
  const storedResidue =
    astBlocks > 0 || !fulltext ? undefined : markupResidueIn(fulltext);
  if (storedResidue) {
    reports.push(() => {
      logger.error(AST_MARKUP_RESIDUE, {
        sourceId,
        caseNumber: result.caseNumber,
        language: result.language,
        url: result.sourceUrl ?? result.documentUrl ?? "",
        residueRule: storedResidue.rule,
        residueAnchorId: "fulltext",
        residueExcerpt: storedResidue.excerpt,
      });
    });
  }

  // Text read through the wrong character set, by the adapter or upstream.
  // Checked on every stored text, parsed or not: the parser sees the text
  // after decoding and cannot tell either.
  const encoding = !fulltext
    ? undefined
    : textEncodingReport(fulltext, result.language);
  const subject = {
    sourceId,
    caseNumber: result.caseNumber,
    language: result.language,
    url: result.sourceUrl ?? result.documentUrl ?? "",
  };
  if (encoding) {
    warnings.push(...encoding.warnings);
  }
  switch (encoding?.type) {
    case undefined:
      break;
    case "misdecoded": {
      const { fields } = encoding;
      reports.push(() => {
        logger.error(TEXT_MISDECODED, { ...subject, ...fields });
      });
      break;
    }
    case "incomplete": {
      const { fields } = encoding;
      reports.push(() => {
        logger.warn(TEXT_ENCODING_INCOMPLETE, { ...subject, ...fields });
      });
      break;
    }
    default:
      encoding satisfies never;
      panic("Unhandled text encoding report");
  }
  return {
    warnings,
    report: () => {
      for (const report of reports) {
        report();
      }
    },
  };
};

type ReportCitationRecallOptions = {
  adapterKey: string;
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
      stored: storedCorpusWrite(existing),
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
  adapterKey: string;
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

/** Replace an untrusted scope envelope with the one attached to the final AST. */
const preparedCitationMetadata = (
  {
    metadata,
    citationScopes,
  }: Pick<IngestionResult, "metadata" | "citationScopes">,
  documentAst: IngestionResult["documentAst"],
) => {
  const {
    [CITATION_SCOPE_METADATA_KEY]: _untrustedScope,
    ...ordinaryMetadata
  } = metadata;
  return citationScopes && hasPreparedUsableAst(documentAst)
    ? {
        ...ordinaryMetadata,
        [CITATION_SCOPE_METADATA_KEY]: citationScopeEnvelope(
          documentAst,
          citationScopes,
        ),
      }
    : ordinaryMetadata;
};

/**
 * The citations a document makes, read out of its sections the way its
 * country cites, with its AST where it has a usable one. The one owner of
 * the extraction step: a write reads an observation's document through it,
 * and a stored re-derivation the row's stored document.
 */
export const readDocumentCitations = ({
  citationScopes,
  country,
  documentAst,
  language,
  sections,
}: Pick<IngestionResult, "citationScopes" | "country" | "language"> & {
  documentAst: IngestionResult["documentAst"] | null;
  sections: ReturnType<typeof decisionSections>;
}): Result<DecisionCitationExtraction, DecisionCitationRejection> => {
  if (citationScopes && !hasPreparedUsableAst(documentAst)) {
    return Result.err(
      new CitationScopesRejectedError({
        message: "Citation scopes require a document AST",
        defect: "invalid-envelope",
        opinionId: "",
      }),
    );
  }
  return extractDecisionCitations({
    country,
    language,
    sections: sections.map(({ index, text }) => ({
      index,
      text,
    })),
    documentAst: hasPreparedUsableAst(documentAst) ? documentAst : undefined,
    citationScopes,
  });
};

/**
 * The result as a write stores it: its citations read out of its document,
 * that document annotated with them, and its metadata in plain text with
 * the scope envelope of that document. The one owner of this step: replay
 * compares what a write would store through it too.
 */
const prepareDecisionResult = ({
  metadataUrlSchema,
  result,
}: Pick<PlanDecisionWriteOptions, "metadataUrlSchema" | "result">): Result<
  {
    citations: DecisionCitationExtraction["citations"];
    /** The metadata before it is made plain text, as the write keys it. */
    metadata: ReturnType<typeof preparedCitationMetadata>;
    result: IngestionResult;
    /** The observation's sections, as citations were read from them. */
    sections: ReturnType<typeof decisionSections>;
  },
  DecisionCitationRejection | PlainTextError
> => {
  const sections = decisionSections(result);
  const extraction = readDocumentCitations({
    country: result.country,
    language: result.language,
    sections,
    documentAst: result.documentAst,
    citationScopes: result.citationScopes,
  });
  if (Result.isError(extraction)) {
    return Result.err(extraction.error);
  }
  const finalAst = extraction.value.documentAst ?? result.documentAst;
  const metadata = preparedCitationMetadata(result, finalAst);
  const plainMetadata = toPlainTextMetadataObject(metadata, metadataUrlSchema);
  if (plainMetadata.isErr()) {
    return Result.err(plainMetadata.error);
  }
  return Result.ok({
    citations: extraction.value.citations,
    metadata,
    result: { ...result, documentAst: finalAst, metadata: plainMetadata.value },
    sections,
  });
};

/**
 * What a write stores for a decision's own row, decided from the observation
 * alone: the prepared result, its identifiers and the citations it makes,
 * its docket and publisher columns, and its language group. The one owner
 * of this projection: the write plans with it, and replay compares what it
 * would store through it.
 */
export const planDecisionProjection = ({
  languageIdentity,
  metadataUrlSchema,
  result,
  sourceId,
  onCitations,
}: Pick<
  PlanDecisionWriteOptions,
  "languageIdentity" | "metadataUrlSchema" | "result" | "sourceId"
> & {
  /** Told the citations the document makes, as soon as they are read. */
  onCitations?: (citations: DecisionCitationExtraction["citations"]) => void;
}): Result<
  {
    caseNumberType: ReturnType<typeof parsePrimaryReferenceType>;
    citations: DecisionCitationExtraction["citations"];
    docketColumns: ReturnType<typeof decisionDocketColumns> &
      ReturnType<typeof nssPublisherColumns>;
    identifierRows: ReturnType<typeof plannedIdentifiers>["identifierRows"];
    languageGroupKey: ReturnType<typeof decisionLanguageGroupKey>;
    preparedMetadata: ReturnType<typeof preparedCitationMetadata>;
    preparedResult: IngestionResult;
    sections: ReturnType<typeof decisionSections>;
  },
  DecisionCitationRejection | PlainTextError | UnpersistableDecisionFieldError
> => {
  const prepared = prepareDecisionResult({ metadataUrlSchema, result });
  if (Result.isError(prepared)) {
    return Result.err(prepared.error);
  }
  const {
    citations: extractedCitations,
    metadata: preparedMetadata,
    result: preparedResult,
    sections,
  } = prepared.value;
  const caseNumberType = parsePrimaryReferenceType(result.caseNumberType);
  const { decisionIdentifiers, identifierRows } = plannedIdentifiers(
    result,
    caseNumberType,
  );
  const citations = withoutSelfCitations(
    extractedCitations,
    decisionIdentifiers,
  );
  onCitations?.(citations);

  const languageGroupKey = decisionLanguageGroupKey({
    caseNumber: result.caseNumber,
    ecli: result.ecli,
    languageIdentity,
    sourceDocumentId: result.sourceDocumentId,
    sourceId,
  });
  if (
    !fitsSearchCandidateRow({
      court: result.court,
      decisionType: result.decisionType,
      languageGroupKey,
    })
  ) {
    return Result.err(
      new UnpersistableDecisionFieldError({
        message: "Decision search candidate exceeds storage byte limits",
        field: UNPERSISTABLE_DECISION_FIELDS.SEARCH_CANDIDATE_BYTES,
      }),
    );
  }
  return Result.ok({
    caseNumberType,
    citations,
    docketColumns: {
      ...decisionDocketColumns({
        caseNumber: result.caseNumber,
        caseNumberType,
        country: result.country,
      }),
      // Written wherever the docket columns are: the insert and the refresh.
      ...nssPublisherColumns(preparedMetadata),
    },
    identifierRows,
    languageGroupKey,
    preparedMetadata,
    preparedResult,
    sections,
  });
};

/** The decision's identifiers, and the rows that store them. */
/**
 * The identifier rows a decision is written with, each keyed by the function
 * every reader normalizes a reference with.
 */
export const plannedIdentifiers = (
  result: IngestionResult,
  caseNumberType: ReturnType<typeof parsePrimaryReferenceType>,
) => {
  const decisionIdentifiers = decisionIdentifiersFromMetadata({
    caseNumber: result.caseNumber,
    caseNumberType,
    ecli: result.ecli ?? null,
    identifiers: result.identifiers,
    jurisdiction: result.country,
  });
  return {
    decisionIdentifiers,
    identifierRows: decisionIdentifiers.map((identifier) => ({
      type: identifier.type,
      value: identifier.value,
      normalizedValue: normalizeDecisionIdentifierIn(
        result.country,
        identifier,
      ),
    })),
  };
};

/**
 * What a write derives from its projection besides the decision's own row:
 * the references it stores as citation rows, and the appeal reviews it
 * records. The one owner of both derivations: the writer plans with it, and
 * the parser-output proof derives its fixtures with it.
 */
export const planDecisionDerivations = async ({
  citations,
  citingDecisionId,
  polarityRules,
  result,
  scopedDb,
  sections,
}: Pick<PlanDecisionWriteOptions, "polarityRules" | "scopedDb"> & {
  citations: DecisionCitationExtraction["citations"];
  /** The row the citations are stored under. */
  citingDecisionId: SafeId<"caseLawDecision">;
  result: Pick<IngestionResult, "country" | "language" | "metadata">;
  sections: ReturnType<typeof decisionSections>;
}) => {
  let plannedCitations: Result<
    CitationPlan,
    InferErr<Awaited<ReturnType<typeof planDecisionCitations>>>
  >;
  const citationMode = citationModeOf(result.country);
  switch (citationMode) {
    case CITATION_MODE.ANNOTATION_ONLY:
      plannedCitations = Result.ok(annotationOnlyCitationPlan());
      break;
    case CITATION_MODE.GRAPH:
      plannedCitations = await planDecisionCitations({
        citations,
        citingDecisionId,
        citingJurisdiction: result.country,
        language: result.language,
        polarityRules,
        proceduralKeys: decisionProceduralKeys(result.metadata),
        scopedDb,
        sections,
      });
      break;
    default:
      citationMode satisfies never;
      return panic("Unhandled citation mode");
  }
  if (plannedCitations.isErr()) {
    return Result.err(plannedCitations.error);
  }
  return Result.ok({
    citations: plannedCitations.value,
    reviews: planDecisionReviews({
      country: result.country,
      sections,
      metadata: result.metadata,
    }),
  });
};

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

  const payloadPlan = planDecisionPayload({
    result: preparedResult,
    existing,
    decisionId,
    corpus,
    preserveStoredDocument,
    pendingMirrorPayload,
    sourceId,
  });
  if (payloadPlan.isErr()) {
    return payloadPlan;
  }
  const {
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
    caseNumberType,
    docketColumns,
    preparedMetadata,
    preparedResult,
    reusedCitationScopeEnvelope,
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
