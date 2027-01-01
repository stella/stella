import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { decisionAiUse } from "@stll/api-contract/case-law-body-source";
import type { DecisionBodySource } from "@stll/api-contract/case-law-body-source";
import type { DecisionJudgeRole } from "@stll/api-contract/case-law-judges";
import {
  PUBLISHER_METADATA_CONFLICTS_KEY,
  publisherMetadataConflictsSchema,
} from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import { caseLawSourceLanguagesOf } from "@stll/api-contract/case-law-source-languages";
import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import {
  DECISION_BODY_UNAVAILABLE_REASON,
  decisionBodyAvailability,
} from "@stll/api-contract/case-law-text-field";
import {
  readDecisionTextMetadata,
  readWholeDecisionHeadnote,
} from "@stll/case-law-ingestion-core/decision-text";
import { DECISION_JUDGE_ROLE_RANK } from "@stll/case-law-ingestion-core/judges-consts";
import { classifyFailure } from "@stll/errors";
import { rejectionCause } from "@stll/errors/rejection-cause";
import { shownDecisionIdentifiers } from "@stll/legal-ast/decision-identifier";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import {
  hasReadableAst,
  omitDerivablePlainText,
} from "@stll/legal-ast/document-ast";
import { emptyAstSchema } from "@stll/legal-ast/document-types";
import type { EmptyAst } from "@stll/legal-ast/document-types";
import { documentWindowQuerySchema } from "@stll/legal-ast/document-window";
import { projectionDigest as digestAst } from "@stll/legal-ast/projection-digest";
import { sha256Hex } from "@stll/sha256/bun";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisionMassime,
  caseLawJudges,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { corpusStorageMode } from "@/api/env-base";
import {
  isCaseFileCursor,
  listCaseFileDocuments,
} from "@/api/handlers/case-law/decisions/case-file";
import {
  listIncomingDecisionCitations,
  listOutgoingDecisionCitations,
} from "@/api/handlers/case-law/decisions/citations";
import {
  type SelectedBodyText,
  withProvisionQuotations,
} from "@/api/handlers/case-law/decisions/provision-quotations";
import { DECISION_NOT_FOUND } from "@/api/handlers/case-law/decisions/public-subject";
import { readServedDecisionAst } from "@/api/handlers/case-law/decisions/served-ast";
import { readServedDecisionText } from "@/api/handlers/case-law/decisions/served-text";
import {
  checkDecisionTextCompletion,
  decisionTextCompletionReasons,
  readDecisionTextCompletion,
  readDecisionTextCompletionSafely,
} from "@/api/handlers/case-law/decisions/text-completion";
import { judgePortraitPath } from "@/api/handlers/case-law/judges/portrait";
import { status } from "@/api/http/status";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  courtPresentation,
  readCourtRegistry,
} from "@/api/lib/case-law/court-presentation";
import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";
import { readCachedDecisionAst } from "@/api/lib/case-law/decision-ast-cache";
import {
  collectionAstBesideHostFields,
  preserveHostTopMatter,
  resolveDecisionBodyPayload,
  selectedDecisionBodyPayload,
  withDecisionBodyFulltext,
  withResolvedDecisionBody,
} from "@/api/lib/case-law/decision-body-payload";
import { servedCitationCount } from "@/api/lib/case-law/decision-citation-tracking";
import { publicDateObservationMetadata } from "@/api/lib/case-law/decision-date-observation-metadata";
import { decisionIdentifierProjection } from "@/api/lib/case-law/decision-identifiers";
import { decisionReadTiming } from "@/api/lib/case-law/decision-read-timing";
import {
  readDecisionReviewsWithin,
  requireDecisionReviews,
} from "@/api/lib/case-law/decision-reviews";
import { readCachedDecisionRowAst } from "@/api/lib/case-law/decision-row-ast-cache";
import { readDecisionSectionIndex } from "@/api/lib/case-law/decision-section-cache";
import {
  decisionTextAvailabilitySelection,
  decisionTextShown,
  shownDecisionMetadata,
} from "@/api/lib/case-law/decision-text-availability";
import type { DecisionTextAvailabilityColumns } from "@/api/lib/case-law/decision-text-availability";
import { decisionPayloadKey } from "@/api/lib/case-law/decision-versioned-payload";
import { decisionWorkOf, ownTextScope } from "@/api/lib/case-law/decision-work";
import { listPublicDecisionLanguageAlternates } from "@/api/lib/case-law/language-alternates";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { loadPublicCourtWeightsWithin } from "@/api/lib/case-law/public-case-law-config";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import type { RedistributableDecisionSubject } from "@/api/lib/case-law/public-subject";
import { publisherHeadnoteOf } from "@/api/lib/case-law/publisher-summary";
import {
  decisionSourceAttribution,
  decisionSourceAttributionUrl,
} from "@/api/lib/case-law/source-attribution";
import {
  corpusCarriesDocument,
  publicRowHoldsDocumentFor,
} from "@/api/lib/case-law/stored-payload";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { pgTimestampCursorValue } from "@/api/lib/db-pagination";
import { withExecutorSavepoint } from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import type { CorpusPayloadUnavailableError } from "@/api/lib/errors/tagged-errors";
import { allowsDerivedAi } from "@/api/lib/legal-search/corpus-source";
import {
  classifyCorpusReadFailure,
  readCorpusPayloadOrFallback,
} from "@/api/lib/legal-search/corpus-storage";
import {
  corpusTombstoneReaderForTx,
  prefetchCorpusTombstones,
} from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import {
  getPublicReadSignal,
  getPublicReadStatementTimeoutMs,
  runWithPublicReadScope,
} from "@/api/lib/legal-search/public-read-timeout-context";
import { LIMITS } from "@/api/lib/limits";
import { requestBoundedTimeoutMs } from "@/api/lib/load/request-latency-budget";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { getActiveRequest } from "@/api/lib/observability/request-context";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";
import { isObjectStoreServerError } from "@/api/lib/s3";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

import {
  canonicalCollectionBodyContextOf,
  readCollectionBody,
  readCollectionPublications,
} from "./collection-body";
import { readDecisionCourtSentences } from "./court-sentences";

const corpusReadEnabled = (): boolean => corpusStorageMode() !== "off";

export const decisionTextPresenceQuery = (
  tx: CaseLawPublicReadTransaction,
  decisionId: SafeId<"caseLawDecision">,
) =>
  tx
    .select({
      written: sql<boolean>`${publishedCaseLawDecisions.fulltext} IS NOT NULL`,
    })
    .from(publishedCaseLawDecisions)
    .where(eq(publishedCaseLawDecisions.id, decisionId))
    .limit(1);

export const readDecisionTextColumnWritten = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawDecisionTextPresence,
  async (
    tx: CaseLawPublicReadTransaction,
    decisionId: SafeId<"caseLawDecision">,
  ): Promise<boolean | null> => {
    const [row] = await decisionTextPresenceQuery(tx, decisionId);
    return row?.written ?? null;
  },
);

export const readDecisionQuerySchema = v.object({
  window: documentWindowQuerySchema,
  caseFileCursor: v.optional(
    v.pipe(
      paginationCursorSchema(),
      v.check(isCaseFileCursor, "Invalid cursor"),
    ),
  ),
  citationsCursor: v.optional(
    v.pipe(
      paginationCursorSchema(),
      v.check(
        (cursor) => decodeDecisionCitationCursor(cursor) !== null,
        "Invalid cursor",
      ),
    ),
  ),
});

export type ProvisionDemand = "reader" | "mcp-metadata";
type ReadDecisionOptions = {
  provisionDemand?: ProvisionDemand | undefined;
  astProjection?: "wire" | "internal";
  caseFileCursor?: string | null | undefined;
  citationsCursor?: string | null | undefined;
  /**
   * The court registry the chip beside the court's name is drawn from. The
   * default reads the public corpus's registry on the subject's own
   * transaction; a harness supplies a registry of its own.
   */
  readCourtWeights?: (() => Promise<CourtWeightMap>) | undefined;
  /**
   * Gated upstream, and the only database handle this read gets: its rows
   * come from the transaction that approved it.
   */
  subject: RedistributableDecisionSubject;
};

const CITATION_STREAM_CURSOR_STATUS = {
  CONTINUE: "continue",
  EXHAUSTED: "exhausted",
  START: "start",
} as const;

type CitationStreamCursor =
  | { status: typeof CITATION_STREAM_CURSOR_STATUS.START }
  | { status: typeof CITATION_STREAM_CURSOR_STATUS.EXHAUSTED }
  | {
      after: string;
      status: typeof CITATION_STREAM_CURSOR_STATUS.CONTINUE;
    };

type DecisionCitationCursorState = {
  from: CitationStreamCursor;
  to: CitationStreamCursor;
};

type CitationStreamNextCursor = Exclude<
  CitationStreamCursor,
  { status: typeof CITATION_STREAM_CURSOR_STATUS.START }
>;

type DecisionCitationNextCursorState = {
  from: CitationStreamNextCursor;
  to: CitationStreamNextCursor;
};

const decodeCitationStreamCursor = (
  value: unknown,
): CitationStreamNextCursor | null => {
  if (value === null) {
    return { status: CITATION_STREAM_CURSOR_STATUS.EXHAUSTED };
  }
  if (typeof value === "string") {
    return { after: value, status: CITATION_STREAM_CURSOR_STATUS.CONTINUE };
  }
  return null;
};

export const decodeDecisionCitationCursor = (
  cursor: string | null | undefined,
): DecisionCitationCursorState | null => {
  if (cursor === undefined) {
    return {
      from: { status: CITATION_STREAM_CURSOR_STATUS.START },
      to: { status: CITATION_STREAM_CURSOR_STATUS.START },
    };
  }
  if (cursor === null) {
    return {
      from: { status: CITATION_STREAM_CURSOR_STATUS.EXHAUSTED },
      to: { status: CITATION_STREAM_CURSOR_STATUS.EXHAUSTED },
    };
  }

  const parts = decodePaginationCursor(cursor);
  if (parts?.length !== 2) {
    return null;
  }

  const from = decodeCitationStreamCursor(parts.at(0));
  const to = decodeCitationStreamCursor(parts.at(1));
  if (from === null || to === null) {
    return null;
  }
  return { from, to };
};

const encodeCitationStreamCursor = (
  cursor: CitationStreamNextCursor,
): string | null => {
  switch (cursor.status) {
    case CITATION_STREAM_CURSOR_STATUS.CONTINUE:
      return cursor.after;
    case CITATION_STREAM_CURSOR_STATUS.EXHAUSTED:
      return null;
    default: {
      cursor satisfies never;
      return panic(`Unhandled cursor: ${String(cursor)}`);
    }
  }
};

const citationStreamCursorFromNext = (
  cursor: string | null,
): CitationStreamNextCursor =>
  cursor === null
    ? { status: CITATION_STREAM_CURSOR_STATUS.EXHAUSTED }
    : { after: cursor, status: CITATION_STREAM_CURSOR_STATUS.CONTINUE };

const citationPageCursor = (
  cursor: CitationStreamCursor,
): string | undefined =>
  cursor.status === CITATION_STREAM_CURSOR_STATUS.CONTINUE
    ? cursor.after
    : undefined;

export const encodeDecisionCitationCursor = ({
  from,
  to,
}: DecisionCitationNextCursorState): string | null => {
  if (
    from.status === CITATION_STREAM_CURSOR_STATUS.EXHAUSTED &&
    to.status === CITATION_STREAM_CURSOR_STATUS.EXHAUSTED
  ) {
    return null;
  }
  return encodePaginationCursor([
    encodeCitationStreamCursor(from),
    encodeCitationStreamCursor(to),
  ]);
};

/** One judge as a decision names them, ready to render. */
type DecisionJudge = {
  role: DecisionJudgeRole;
  /** The name as the decision prints it, without the academic titles. */
  name: string;
  judgeId: SafeId<"caseLawJudge"> | null;
  portrait: { url: string; attribution: string } | null;
};

/**
 * Rank the roles in reading order. Written from the rank map rather than as a
 * literal `CASE`, so a role added to the union brings its position with it
 * instead of sorting by the spelling of its name.
 */
const JUDGE_ROLE_ORDER = sqlCaseFragment({
  operand: sql`${caseLawDecisionJudges.role}`,
  branches: Object.entries(DECISION_JUDGE_ROLE_RANK).map(
    ([role, rank]) => sql`WHEN ${role} THEN ${rank}`,
  ),
  fallback: sql`${Object.keys(DECISION_JUDGE_ROLE_RANK).length}`,
});

/**
 * The decision's judges, rapporteur first.
 *
 * One left join: an unmatched name is still the decision's own statement and
 * travels with `judgeId: null`, which is what tells the client there is
 * nothing more to show for it.
 */
const listDecisionJudges = async (
  tx: CaseLawPublicReadTransaction,
  decisionId: SafeId<"caseLawDecision">,
): Promise<DecisionJudge[]> => {
  const rows = await tx
    .select({
      role: caseLawDecisionJudges.role,
      name: caseLawDecisionJudges.nameAsPrinted,
      judgeId: caseLawDecisionJudges.judgeId,
      portraitS3Key: caseLawJudges.portraitS3Key,
      portraitAttribution: caseLawJudges.portraitAttribution,
    })
    .from(caseLawDecisionJudges)
    .leftJoin(
      caseLawJudges,
      eq(caseLawJudges.id, caseLawDecisionJudges.judgeId),
    )
    .where(eq(caseLawDecisionJudges.decisionId, decisionId))
    .orderBy(JUDGE_ROLE_ORDER, caseLawDecisionJudges.position)
    .limit(LIMITS.caseLawDecisionJudgesMax);

  return rows.map(
    ({ role, name, judgeId, portraitS3Key, portraitAttribution }) => ({
      role,
      name,
      judgeId,
      portrait:
        judgeId === null ||
        portraitS3Key === null ||
        portraitAttribution === null
          ? null
          : {
              url: judgePortraitPath(judgeId),
              attribution: portraitAttribution,
            },
    }),
  );
};

const emptyCitationPage = () => ({
  items: [],
  limit: LIMITS.caseLawDecisionCitationPageSize,
  nextCursor: null,
});

/** The stored projection read through the transaction that admitted this subject. */
export const decisionRecordQuery = (
  tx: CaseLawPublicReadTransaction,
  decisionId: SafeId<"caseLawDecision">,
) =>
  tx
    .select({
      id: publishedCaseLawDecisions.id,
      sourceId: publishedCaseLawDecisions.sourceId,
      sourceObservedAt: publishedCaseLawDecisions.sourceObservedAt,
      caseNumber: publishedCaseLawDecisions.caseNumber,
      caseNumberType: publishedCaseLawDecisions.caseNumberType,
      slug: publishedCaseLawDecisions.slug,
      ecli: publishedCaseLawDecisions.ecli,
      court: publishedCaseLawDecisions.court,
      courtId: publishedCaseLawDecisions.courtId,
      country: publishedCaseLawDecisions.country,
      language: publishedCaseLawDecisions.language,
      languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
      decisionDate: publishedCaseLawDecisions.decisionDate,
      decisionType: publishedCaseLawDecisions.decisionType,
      extractionWarnings: publishedCaseLawDecisions.extractionWarnings,
      citationCount: publishedCaseLawDecisions.citationCount,
      pgAstPresent: sql<boolean>`${publishedCaseLawDecisions.documentAst} IS NOT NULL`,
      pgSectionsPresent: sql<boolean>`${publishedCaseLawDecisions.sections} IS NOT NULL`,
      sourceUrl: publishedCaseLawDecisions.sourceUrl,
      documentUrl: publishedCaseLawDecisions.documentUrl,
      metadata: publishedCaseLawDecisions.metadata,
      createdAt: publishedCaseLawDecisions.createdAt,
      updatedAt: publishedCaseLawDecisions.updatedAt,
      versionTimestamp: pgTimestampCursorValue(
        publishedCaseLawDecisions.updatedAt,
      ),
      hasDocument: publicRowHoldsDocumentFor(publishedCaseLawDecisions),
      astS3Key: publishedCaseLawDecisions.astS3Key,
      textS3Key: publishedCaseLawDecisions.textS3Key,
      normalizedS3Key: publishedCaseLawDecisions.normalizedS3Key,
      contentHash: publishedCaseLawDecisions.contentHash,
      ...decisionTextAvailabilitySelection(publishedCaseLawDecisions),
      source: {
        id: caseLawSources.id,
        name: caseLawSources.name,
        adapterKey: caseLawSources.adapterKey,
        descriptor: caseLawSources.descriptor,
      },
      identifiers: sql<unknown>`coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'type', identifier.type,
            'value', identifier.value
          ) ORDER BY identifier.type, identifier.value
        )
        FROM ${caseLawDecisionIdentifiers} identifier
        WHERE identifier.decision_id = ${publishedCaseLawDecisions.id}
      ), '[]'::jsonb)`,
    })
    .from(publishedCaseLawDecisions)
    .leftJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(eq(publishedCaseLawDecisions.id, decisionId))
    .limit(1);

const readDecisionRecord = async (subject: RedistributableDecisionSubject) =>
  (await decisionRecordQuery(subject.tx, subject.id)).at(0);

type DecisionPayloadIdentity = Pick<
  NonNullable<Awaited<ReturnType<typeof readDecisionRecord>>>,
  "id" | "versionTimestamp" | "contentHash" | "astS3Key"
>;

/**
 * How a body read reaches the database. A reader that already holds the gated
 * transaction reads through it; one that must hold no connection while the
 * store answers opens a short read for each statement instead.
 */
type DecisionBodyReads = {
  read: <T>(
    run: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) => Promise<T>;
  /** An optional part of the body: its failure must not fail the read. */
  attempt: <T>(run: () => Promise<T>) => Promise<Result<T, unknown>>;
};

const bodyReadsWithin = (
  tx: CaseLawPublicReadTransaction,
): DecisionBodyReads => ({
  read: async (run) => await run(tx),
  // A savepoint keeps a failed optional statement from aborting the read
  // transaction the remaining reads share.
  attempt: async (run) =>
    await withExecutorSavepoint(tx, async () => ({
      type: "commit",
      value: await run(),
    })),
});

// The presence bit and payload come from the same gated snapshot, or from
// short reads the caller's completion check binds to one revision.
const readRowSections = async (
  reads: DecisionBodyReads,
  decision: Pick<
    ResolveDecisionBodyOptions["decision"],
    "id" | "pgSectionsPresent"
  >,
) => {
  if (!decision.pgSectionsPresent) {
    return null;
  }
  const [row] = await reads.read(
    async (tx) =>
      await tx
        .select({ sections: publishedCaseLawDecisions.sections })
        .from(publishedCaseLawDecisions)
        .where(eq(publishedCaseLawDecisions.id, decision.id))
        .limit(1),
  );
  return row?.sections ?? null;
};

/** Lazy payload readers share the live row version and its caller's reads. */
const decisionPayloadReaders = (
  reads: DecisionBodyReads,
  decision: ResolveDecisionBodyOptions["decision"],
) => ({
  readAst: async () =>
    await readCachedDecisionRowAst({
      documentId: decision.id,
      key: decisionPayloadKey(decision),
      read: async () => {
        const [row] = await reads.read(
          async (tx) =>
            await tx
              .select({ documentAst: publishedCaseLawDecisions.documentAst })
              .from(publishedCaseLawDecisions)
              .where(eq(publishedCaseLawDecisions.id, decision.id))
              .limit(1),
        );
        return row?.documentAst ?? null;
      },
    }),
  readSections: async (ast: DocumentAst) =>
    await readDecisionSectionIndex({
      key: decisionPayloadKey(decision),
      ast,
      readSections: async () => await readRowSections(reads, decision),
    }),
});

type ReadOwnReviewsOptions = Omit<
  Parameters<typeof readDecisionReviewsWithin>[0],
  "decisionIds"
> & { decisionId: SafeId<"caseLawDecision"> };

/** The procedural reviews of the decision being read, and of it alone. */
const readOwnReviews = async ({ decisionId, ...read }: ReadOwnReviewsOptions) =>
  requireDecisionReviews(
    await readDecisionReviewsWithin({ ...read, decisionIds: [decisionId] }),
    decisionId,
  );

type ResolveDecisionBodyOptions = {
  reads: DecisionBodyReads;
  /** Read by the caller, who may have to compare it once the body is there. */
  collectionSelection: Awaited<ReturnType<typeof readCollectionPublications>>;
  decision: NonNullable<Awaited<ReturnType<typeof readDecisionRecord>>>;
  decisionId: SafeId<"caseLawDecision">;
  astProjection: "wire" | "internal";
  textFields: ReadDecisionTextFields;
  readTombstones: CorpusTombstoneReader;
};

type ReadHostSectionsOptions = Pick<
  ResolveDecisionBodyOptions,
  "reads" | "decision" | "decisionId" | "readTombstones"
>;

const readHostSections = async ({
  reads,
  decision,
  decisionId,
  readTombstones,
}: ReadHostSectionsOptions) =>
  await containPayloadUnavailable(async () => {
    const { normalizedS3Key } = decision;
    if (
      corpusReadEnabled() &&
      normalizedS3Key !== null &&
      decision.contentHash !== null
    ) {
      return await readCorpusPayloadOrFallback({
        documentId: decisionId,
        key: normalizedS3Key,
        step: "readDecision.corpusSections",
        read: async () =>
          await readAdmittedCaseLawPayload(
            caseLawPayloadOwnerFromRow({
              decisionId,
              generation: decision.versionTimestamp,
              redactedAt: decision.redactedAt,
              textWithdrawnAt: decision.textWithdrawnAt,
            }),
            async ({ readCorpusSections }) =>
              await readCorpusSections(normalizedS3Key, { readTombstones }),
          ),
        fallback: async () => {
          const rowSections = await readRowSections(reads, decision);
          return rowSections !== null && rowSections.length > 0
            ? rowSections
            : null;
        },
      });
    }
    return await readRowSections(reads, decision);
  }, decisionId);

/** The canonical publisher's stored AST, text and normalized sections resolve once. */
const readHostDecisionBody = async ({
  reads,
  decision,
  decisionId,
  astProjection,
  textFields,
  readTombstones,
}: Omit<ResolveDecisionBodyOptions, "collectionSelection">) => {
  const payloadReaders = decisionPayloadReaders(reads, decision);
  const astRead = await resolveAst({
    decision,
    pgAst: null,
    readPgAst: payloadReaders.readAst,
    readTombstones,
  });
  const storedAst = astRead.payload;
  const hostAstIsUsable = hasReadableAst(storedAst);
  const readerAst = hostAstIsUsable ? storedAst : null;
  const sections =
    hostAstIsUsable && astProjection === "wire" && decision.pgSectionsPresent
      ? await payloadReaders.readSections(storedAst)
      : null;
  // Preserve the established selection path: a usable AST suppresses text
  // I/O until the complete baseline document has been selected.
  const textRead = hostAstIsUsable
    ? { payload: null, unavailable: false }
    : await resolveFulltext({
        availability: decision,
        generation: decision.versionTimestamp,
        textS3Key: decision.textS3Key,
        contentHash: decision.contentHash,
        decisionId,
        reads,
        readTombstones,
      });
  const fulltext = textRead.payload;
  let corpusPayloadUnavailable = astRead.unavailable || textRead.unavailable;
  const body = await resolveDecisionBodyPayload({
    ast: readerAst,
    textFields,
    unavailable: corpusPayloadUnavailable,
    readFulltext: () => textRead,
  });

  let hostSectionsPresent = false;
  if (!hostAstIsUsable && !fulltext && decisionTextShown(decision)) {
    const hostSections = await readHostSections({
      reads,
      decision,
      decisionId,
      readTombstones,
    });
    corpusPayloadUnavailable =
      corpusPayloadUnavailable || hostSections.unavailable;
    hostSectionsPresent = (hostSections.payload?.length ?? 0) > 0;
  }
  return {
    hostTextAttempted: !hostAstIsUsable,
    documentAst: storedAst,
    sections,
    fulltext,
    corpusPayloadUnavailable,
    hostSectionsPresent,
    readerAst,
    body,
    // Stored sections alone do not make a read readable: such a row stays
    // pending, so the ingestion queue still fetches its document.
    hasLegacyReadableDocument: hostAstIsUsable || Boolean(fulltext),
    projectionDigest: astRead.projectionDigest,
    documentAstSource: astRead.source,
  };
};

/** One selection owner for API, MCP and human readers; host payloads win. */
const resolveDecisionBodyBaseline = async ({
  reads,
  collectionSelection,
  decision,
  decisionId,
  astProjection,
  textFields,
  readTombstones,
}: ResolveDecisionBodyOptions) => {
  const collectionContext = canonicalCollectionBodyContextOf({
    selection: collectionSelection,
    source: decision.source,
    sourceUrl: decision.sourceUrl,
    sourceObservedAt: decision.sourceObservedAt,
  });
  const host = await readHostDecisionBody({
    reads,
    decision,
    decisionId,
    astProjection,
    textFields,
    readTombstones,
  });
  let { documentAst, readerAst, sections, fulltext, corpusPayloadUnavailable } =
    host;
  let selectedBody = host.body;
  let hasLegacyReadableDocument = host.hasLegacyReadableDocument;
  let bodySource: DecisionBodySource = { textSource: "host" };
  let collectionDigest: string | null = null;
  // Stored sections still count as a host body when choosing between the
  // host and a collection.
  const canonicalHasBody =
    host.hasLegacyReadableDocument || host.hostSectionsPresent;
  if (collectionContext.status === "collection" && canonicalHasBody) {
    bodySource = collectionContext.bodySource;
  }
  const needsComposition =
    collectionContext.status === "unavailable" ||
    (collectionContext.status === "collection" &&
      collectionContext.preferredBody === "collection");
  let collectionAttempted = false;
  let selectedFromHost = true;
  const canReadCollection =
    !corpusPayloadUnavailable && decisionTextShown(decision);
  const sectionHost =
    collectionContext.status === "collection" &&
    collectionContext.selfExtent === "section";
  if (canReadCollection && (needsComposition || !canonicalHasBody)) {
    if (sectionHost) {
      documentAst = null;
      readerAst = null;
      fulltext = null;
      sections = null;
      hasLegacyReadableDocument = false;
    }

    collectionAttempted = true;
    const collection = await readCollectionBody({
      decisionId,
      selection: collectionSelection,
      identity: {
        caseNumber: decision.caseNumber,
        ecli: decision.ecli ?? undefined,
        court: decision.court,
        decisionDate: decision.decisionDate ?? undefined,
        decisionType: decision.decisionType ?? undefined,
      },
    });
    switch (collection.status) {
      case "absent":
      case "empty":
        break;
      case "unavailable":
        corpusPayloadUnavailable = true;
        break;
      case "present": {
        bodySource = collection.bodySource;
        fulltext = collection.fulltext;
        const usableAst = hasReadableAst(collection.documentAst)
          ? collectionAstBesideHostFields(collection.documentAst, textFields)
          : null;
        const collectionBody = await resolveDecisionBodyPayload({
          ast: usableAst,
          textFields,
          readFulltext: () => ({
            payload: collection.fulltext,
            unavailable: false,
          }),
        });
        selectedBody = collectionBody;
        hasLegacyReadableDocument =
          hasReadableAst(collection.documentAst) ||
          Boolean(collection.fulltext);
        selectedFromHost = false;
        readerAst = selectedBody.ast;
        documentAst = readerAst ?? collection.documentAst;
        sections = null;
        collectionDigest =
          readerAst === null
            ? sha256Hex(collection.fulltext)
            : await digestAst(readerAst);
        break;
      }
      default:
        collection satisfies never;
        panic("Unhandled collection body read");
    }
  }
  if (
    collectionContext.status === "unavailable" &&
    bodySource.textSource === "host"
  ) {
    documentAst = null;
    readerAst = null;
    fulltext = null;
    sections = null;
    corpusPayloadUnavailable = true;
    hasLegacyReadableDocument = false;
  }

  const bodyPayload = await selectedDecisionBodyPayload({
    selected: selectedBody,
    cleared: readerAst === null && documentAst === null && fulltext === null,
    unavailable: corpusPayloadUnavailable,
    textFields,
  });
  return {
    hostTextAttempted: host.hostTextAttempted,
    supplement: { collectionAttempted, selectedFromHost },
    bodyPayload,
    documentAst:
      readerAst !== null && astProjection === "wire"
        ? omitDerivablePlainText(readerAst)
        : documentAst,
    sections,
    fulltext,
    bodySource,
    hasReadableDocument: bodyPayload.projection.content.type !== "absent",
    hasLegacyReadableDocument,
    preserveLegacyCollectionState:
      collectionAttempted && sectionHost && corpusPayloadUnavailable,
    corpusPayloadUnavailable,
    projectionDigest: collectionDigest ?? host.projectionDigest,
    documentAstSource: host.documentAstSource,
  };
};

type BaselineDecisionBody = Awaited<
  ReturnType<typeof resolveDecisionBodyBaseline>
>;

/** Optional collection content is considered only after the old reader body is empty. */
const supplementCollectionBody = async (
  baseline: Omit<BaselineDecisionBody, "supplement">,
  options: ResolveDecisionBodyOptions,
) => {
  const {
    decision,
    decisionId,
    textFields,
    astProjection,
    collectionSelection,
  } = options;
  const collection = await readCollectionBody({
    decisionId,
    selection: collectionSelection,
    identity: {
      caseNumber: decision.caseNumber,
      ecli: decision.ecli ?? undefined,
      court: decision.court,
      decisionDate: decision.decisionDate ?? undefined,
      decisionType: decision.decisionType ?? undefined,
    },
  });
  if (collection.status !== "present") {
    return {
      ...baseline,
      bodyPayload: {
        ...baseline.bodyPayload,
        unavailable:
          baseline.bodyPayload.unavailable ||
          collection.status === "unavailable",
      },
    };
  }
  const fallback = await resolveDecisionBodyPayload({
    ast: hasReadableAst(collection.documentAst) ? collection.documentAst : null,
    textFields,
    readFulltext: () => ({ payload: collection.fulltext, unavailable: false }),
  });
  if (fallback.projection.content.type === "absent") {
    return baseline;
  }
  const bodyPayload = preserveHostTopMatter(
    baseline.bodyPayload,
    fallback,
    textFields,
  );
  if (bodyPayload.projection.supplementDiagnostic !== null) {
    return { ...baseline, bodyPayload };
  }
  if (bodyPayload.projection.content.type === "absent") {
    return baseline;
  }
  const { ast } = bodyPayload;
  return {
    ...baseline,
    bodyPayload,
    documentAst:
      ast !== null && astProjection === "wire"
        ? omitDerivablePlainText(ast)
        : ast,
    sections: null,
    fulltext: collection.fulltext,
    bodySource: collection.bodySource,
    hasReadableDocument: true,
    projectionDigest:
      ast === null ? sha256Hex(collection.fulltext) : await digestAst(ast),
  };
};

const supplementEmptyDecisionBody = async (
  selected: Omit<BaselineDecisionBody, "supplement">,
  options: ResolveDecisionBodyOptions,
  supplement: BaselineDecisionBody["supplement"],
) => {
  const { decision, decisionId, reads, readTombstones } = options;
  const hostTextRead = await resolveFulltext({
    availability: decision,
    generation: decision.versionTimestamp,
    textS3Key: decision.textS3Key,
    contentHash: decision.contentHash,
    decisionId,
    reads,
    readTombstones,
    timeoutMs: requestBoundedTimeoutMs(2000),
  });
  const baseline = { ...selected, hostTextAttempted: true };
  const bodyPayload = withDecisionBodyFulltext(
    baseline.bodyPayload,
    hostTextRead,
  );
  // Withheld additions retain every baseline field, including availability.
  if (bodyPayload.projection.supplementDiagnostic !== null) {
    return { ...baseline, bodyPayload };
  }
  // An optional read cannot change old selection, legacy flags or metadata.
  if (bodyPayload.unavailable) {
    return { ...baseline, bodyPayload };
  }
  if (bodyPayload.projection.content.type !== "absent") {
    return {
      ...baseline,
      bodyPayload,
      fulltext: bodyPayload.fulltext,
      hasReadableDocument: true,
    };
  }
  if (supplement.collectionAttempted) {
    return baseline;
  }
  return await supplementCollectionBody(baseline, options);
};

/** Select exactly as before; additions can only fill an empty selected body. */
const resolveDecisionBody = async (
  input: Omit<ResolveDecisionBodyOptions, "readTombstones">,
) => {
  const { decision, reads } = input;
  // Read both addresses once, through the reader's own database reads.
  const readTombstones = await prefetchCorpusTombstones(
    [decision.astS3Key, decision.textS3Key].filter(
      (key): key is string => key !== null,
    ),
    async (locations) =>
      await reads.read(
        async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
      ),
  );
  const options = { ...input, readTombstones };
  const { supplement, ...baseline } =
    await resolveDecisionBodyBaseline(options);
  if (
    baseline.bodyPayload.projection.content.type !== "absent" ||
    baseline.bodyPayload.projection.supplementDiagnostic !== null ||
    !supplement.selectedFromHost ||
    !hasReadableAst(baseline.bodyPayload.ast) ||
    baseline.corpusPayloadUnavailable ||
    !decisionTextShown(options.decision)
  ) {
    return baseline;
  }
  const attempt = await reads.attempt(
    async () =>
      await supplementEmptyDecisionBody(baseline, options, supplement),
  );
  if (Result.isOk(attempt)) {
    return attempt.value;
  }
  getPublicReadSignal()?.throwIfAborted();
  reportDecisionPayloadReadFailure(
    attempt.error,
    options.decisionId,
    "supplement",
  );
  return {
    ...baseline,
    hostTextAttempted: true,
    bodyPayload: { ...baseline.bodyPayload, unavailable: true },
  };
};

type ReaderDocumentStateOptions = {
  tx: CaseLawPublicReadTransaction;
  decision: NonNullable<Awaited<ReturnType<typeof readDecisionRecord>>>;
  decisionId: SafeId<"caseLawDecision">;
  body: Awaited<ReturnType<typeof resolveDecisionBody>>;
};

const deriveBodyDocumentState = async ({
  tx,
  decision,
  decisionId,
  body: {
    documentAst,
    fulltext,
    hasReadableDocument,
    hasLegacyReadableDocument,
    preserveLegacyCollectionState,
    corpusPayloadUnavailable,
    bodyPayload,
  },
}: ReaderDocumentStateOptions) => {
  // Nothing readable resolved, and there is a document to fetch. Which
  // of the two that is decides everything downstream: a decision nobody
  // has fetched yet is worth fetching for this reader
  // (`get-deferred-document.ts` turns `documentPending` into that
  // fetch), while one the source had nothing for is terminal, and
  // re-entering the fetch path on every view would cost a claim that can
  // never succeed. Kept as derived booleans rather than a call so this
  // module stays a read.
  const normalizesEmptyAst = v.is(emptyAstSchema, documentAst);
  let textColumnWritten: Promise<boolean | null> | undefined;
  const legacyDocumentState = await resolveReadDocumentStates({
    textShown: decisionTextShown(decision),
    hasReadableDocument,
    hasLegacyReadableDocument,
    readerPayloadUnavailable: bodyPayload.unavailable,
    preserveLegacyReader:
      preserveLegacyCollectionState ||
      bodyPayload.projection.supplementDiagnostic !== null ||
      (hasLegacyReadableDocument &&
        bodyPayload.projection.content.type !== "absent" &&
        (bodyPayload.ast === null ||
          bodyPayload.projection.content.type === "ast")),
    corpusPayloadUnavailable,
    documentUrl: decision.documentUrl,
    corpusServed:
      corpusReadEnabled() &&
      decision.textS3Key !== null &&
      decision.contentHash !== null,
    contentHash: decision.contentHash,
    pgAstPresent: decision.pgAstPresent,
    resolvedFulltext: fulltext,
    readTextColumnWritten: async () =>
      (textColumnWritten ??= readDecisionTextColumnWritten(tx, decisionId)),
  });

  // An empty structure says nothing of the text stored beside it, which may be
  // there and only unreadable right now.
  const missingText =
    decisionTextShown(decision) &&
    (corpusPayloadUnavailable || bodyPayload.unavailable)
      ? DECISION_BODY_UNAVAILABLE_REASON.readFailed
      : DECISION_BODY_UNAVAILABLE_REASON.unavailable;
  const documentState = normalizesEmptyAst
    ? {
        ...legacyDocumentState,
        ...decisionBodyAvailability(hasReadableDocument ? null : missingText),
      }
    : legacyDocumentState;
  return { documentState, normalizesEmptyAst };
};

// Lift structured publisher fields out of the reader's bounded metadata.
const readPublisherFields = (
  shownMetadata: Parameters<typeof readDecisionTextMetadata>[0],
  adapterKey: string,
) => {
  const { metadata: storedMetadata, textFields } =
    readDecisionTextMetadata(shownMetadata);
  const {
    [PUBLISHER_METADATA_CONFLICTS_KEY]: storedConflicts,
    sourceAttribution: storedCredit,
    ...metadata
  } = publicDateObservationMetadata(storedMetadata);
  const attribution = decisionSourceAttribution({
    adapterKey,
    stored: storedCredit,
    listingOnly:
      metadata["listedOnly"] === true ||
      typeof metadata["detailStatus"] === "string",
  });
  const conflicts = v.safeParse(
    publisherMetadataConflictsSchema,
    storedConflicts,
  );
  return {
    metadata,
    textFields,
    ...(attribution.type === "structured" || attribution.type === "legacy"
      ? { sourceAttribution: attribution.credit }
      : {}),
    ...(conflicts.success
      ? { publisherMetadataConflicts: conflicts.output }
      : {}),
  };
};

const selectedBodyText = ({
  body,
  decision,
}: Pick<ReaderDocumentStateOptions, "body" | "decision">): SelectedBodyText => {
  if (!decisionTextShown(decision)) {
    return { type: "unavailable", reason: "withheld" };
  }
  // A failed AST does not invalidate the plaintext selected in its place.
  if (body.fulltext !== null) {
    return { type: "text", text: body.fulltext };
  }
  if (body.hasReadableDocument && body.documentAst && !body.hostTextAttempted) {
    return { type: "unavailable", reason: "ast-only" };
  }
  return { type: "unavailable", reason: "absent" };
};

const readLinkedMassime = async ({
  tx,
  decisionId,
  citationCount,
}: Pick<ReaderDocumentStateOptions, "tx" | "decisionId"> & {
  citationCount: number;
}) => {
  const { payload, massimaId } = caseLawDecisionMassime;
  const attempt = await withExecutorSavepoint(tx, async () => ({
    type: "commit",
    value: await tx
      .select({
        massimaId,
        testo: sql<unknown>`${payload}->'testo'`,
        provisionCitations: sql<unknown>`${payload}->'provisionCitations'`,
      })
      .from(caseLawDecisionMassime)
      .where(
        and(
          eq(caseLawDecisionMassime.decisionId, decisionId),
          sql`jsonb_array_length(${payload}->'provisionCitations')>0`,
        ),
      )
      .orderBy(sql`(${payload}->>'position')::integer`)
      .limit(citationCount),
  }));
  if (attempt.isErr()) {
    reportDecisionPayloadReadFailure(attempt.error, decisionId, "supplement");
  }
  return attempt;
};

// A usable AST normally suppresses fulltext I/O, but its blocks are not
// the coordinate space for publisher offsets. Resolve before either the
// reader or MCP paginates this result, under the same gated transaction.
const readProvisionMetadata = async ({
  tx,
  decision,
  decisionId,
  body,
  selectedText,
  metadata,
  provisionDemand,
}: ReaderDocumentStateOptions & {
  selectedText: SelectedBodyText;
  metadata: Record<string, unknown>;
  provisionDemand: ProvisionDemand | undefined;
}) => {
  if (
    !provisionDemand ||
    (provisionDemand === "mcp-metadata" &&
      (!decision.source || !allowsDerivedAi(decision.source.descriptor)))
  ) {
    return { metadata };
  }
  return await withProvisionQuotations({
    metadata,
    readMassime: async (citationCount) => {
      if (
        body.bodySource.textSource !== "host" ||
        (selectedText.type === "unavailable" &&
          selectedText.reason !== "ast-only")
      ) {
        return [];
      }
      const linked = await readLinkedMassime({ tx, decisionId, citationCount });
      return linked.isOk() ? linked.value : [];
    },
    readFulltext: async (): Promise<SelectedBodyText> => {
      if (body.bodySource.textSource !== "host") {
        return { type: "unavailable", reason: "other-body" };
      }
      if (selectedText.type === "text" || selectedText.reason !== "ast-only") {
        return selectedText;
      }
      const attempt = await withExecutorSavepoint(tx, async () => ({
        type: "commit",
        value: await resolveFulltext({
          availability: decision,
          generation: decision.versionTimestamp,
          textS3Key: decision.textS3Key,
          contentHash: decision.contentHash,
          decisionId,
          reads: bodyReadsWithin(tx),
          readTombstones: corpusTombstoneReaderForTx(tx),
          timeoutMs: requestBoundedTimeoutMs(2000),
        }),
      }));
      if (attempt.isErr()) {
        reportDecisionPayloadReadFailure(
          attempt.error,
          decisionId,
          "supplement",
        );
        return { type: "unavailable", reason: "read-failed" };
      }
      const { payload } = attempt.value;
      return payload === null
        ? { type: "unavailable", reason: "absent" }
        : { type: "text", text: payload };
    },
  });
};

const decisionIdentifierFields = (
  decision: ResolveDecisionBodyOptions["decision"],
) => {
  const shown = shownDecisionIdentifiers(
    decisionIdentifierProjection(decision.identifiers, decision),
    decision,
  );
  return {
    identifiers: shown.identifiers,
    ...(shown.identifiersOmitted === 0
      ? {}
      : {
          identifiersOmitted: shown.identifiersOmitted,
          identifiersOmittedByType: shown.identifiersOmittedByType,
        }),
  };
};

type ReadDecisionCitationPagesOptions = {
  tx: CaseLawPublicReadTransaction;
  cursors: DecisionCitationCursorState;
  work: Parameters<typeof listOutgoingDecisionCitations>[0]["work"];
  countries: RedistributableDecisionSubject["countries"];
};

/** The next page of each citation stream; an exhausted one reads nothing. */
const readDecisionCitationPages = async ({
  tx,
  cursors,
  work,
  countries,
}: ReadDecisionCitationPagesOptions) =>
  await Promise.all([
    cursors.from.status === CITATION_STREAM_CURSOR_STATUS.EXHAUSTED
      ? emptyCitationPage()
      : listOutgoingDecisionCitations({
          tx,
          cursor: citationPageCursor(cursors.from),
          work,
          countries,
        }),
    cursors.to.status === CITATION_STREAM_CURSOR_STATUS.EXHAUSTED
      ? emptyCitationPage()
      : listIncomingDecisionCitations({
          tx,
          cursor: citationPageCursor(cursors.to),
          work,
          countries,
        }),
  ]);

export const readDecisionHandler = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawDecisionRead,
  async ({
    astProjection = "wire",
    provisionDemand,
    citationsCursor,
    caseFileCursor,
    readCourtWeights,
    subject,
  }: ReadDecisionOptions) => {
    const { id: decisionId, resolution, tx } = subject;
    // Inside the gated transaction: a cold registry reads on it rather than
    // asking the reader's pool for a second connection.
    const readRegistry =
      readCourtWeights ?? (async () => await loadPublicCourtWeightsWithin(tx));
    const citationCursors = decodeDecisionCitationCursor(citationsCursor);
    if (citationCursors === null) {
      return status(400, { message: "Invalid cursor" });
    }

    const timing = decisionReadTiming();
    const recordStart = performance.now();
    const decision = await readDecisionRecord(subject);
    const relatedStart = performance.now();
    if (timing) {
      timing.recordMs = Math.round(relatedStart - recordStart);
    }

    if (!decision) {
      // The subject existed moments ago; a redaction can race the read.
      return status(404, DECISION_NOT_FOUND);
    }

    const source =
      decision.source ?? panic("Case-law decision has no source relation");
    const shownMetadata = shownDecisionMetadata(decision);
    const { metadata, ...publisherFields } = readPublisherFields(
      shownMetadata,
      source.adapterKey,
    );
    // The resolved row and work membership share the gated snapshot. SQL
    // equality cannot match another version when the group key is null.
    const work =
      decision.languageGroupKey === null
        ? ownTextScope(subject.id)
        : await decisionWorkOf(
            subject,
            citationsCursor === undefined ? "citation-pages" : "membership",
          );

    const [
      courtWeights,
      languageAlternates,
      judges,
      [citationsFromPage, citationsToPage],
      caseFile,
      reviews,
      courtLegalSentences,
    ] = await Promise.all([
      // Bounded and degraded to no badge: a slow registry read must cost the
      // decision its chip, not the reader its decision.
      readCourtRegistry(readRegistry),
      listPublicDecisionLanguageAlternates({
        tx,
        decisionId,
        languageGroupKey: decision.languageGroupKey,
        countries: subject.countries,
      }),
      listDecisionJudges(tx, decisionId),
      readDecisionCitationPages({
        tx,
        cursors: citationCursors,
        work,
        countries: subject.countries,
      }),
      listCaseFileDocuments({ tx, decision, cursor: caseFileCursor }),
      readOwnReviews({ tx, decisionId, countries: subject.countries }),
      decisionTextShown(decision)
        ? readDecisionCourtSentences({
            tx,
            decisionId,
            jurisdiction: decision.country,
          })
        : [],
    ]);

    if (caseFile === false) {
      return status(400, { message: "Invalid cursor" });
    }
    if (!("items" in citationsFromPage)) {
      return citationsFromPage;
    }
    if (!("items" in citationsToPage)) {
      return citationsToPage;
    }
    const citationsNextCursor = encodeDecisionCitationCursor({
      from: citationStreamCursorFromNext(citationsFromPage.nextCursor),
      to: citationStreamCursorFromNext(citationsToPage.nextCursor),
    });

    // Wall time includes work membership and the parallel related reads once.
    const bodyStart = performance.now();
    if (timing) {
      timing.relatedMs = Math.round(bodyStart - relatedStart);
    }
    const resolvedBody = await resolveDecisionBody({
      reads: bodyReadsWithin(tx),
      collectionSelection: await readCollectionPublications({ tx, decisionId }),
      decision,
      decisionId,
      astProjection,
      textFields: publisherFields.textFields,
    });
    const {
      documentAst,
      sections,
      bodyPayload,
      hasLegacyReadableDocument,
      projectionDigest,
      documentAstSource,
    } = resolvedBody;

    const readBody = { tx, decision, decisionId, body: resolvedBody };
    const selectedText = selectedBodyText(readBody);
    const { documentState, normalizesEmptyAst } =
      await deriveBodyDocumentState(readBody);
    if (timing) {
      timing.documentMs = Math.round(performance.now() - bodyStart);
    }

    const presentation = courtPresentation(courtWeights, {
      country: decision.country,
      court: decision.court,
      courtId: decision.courtId,
      ecli: decision.ecli,
    });

    return withResolvedDecisionBody(
      {
        ...decisionTextCompletionReasons({ type: "eligible" }),
        ...documentState,
        hasDocument: decision.hasDocument || hasLegacyReadableDocument,
        id: decision.id,
        // An address that named an absorbed supplement reads its judgment; the
        // resolution says so, so a client can move to the judgment's address.
        resolution,
        caseNumber: decision.caseNumber,
        caseNumberType: decision.caseNumberType,
        slug: decision.slug,
        ecli: decision.ecli,
        ...decisionIdentifierFields(decision),
        court: decision.court,
        courtId: decision.courtId,
        courtAbbreviation: presentation.courtAbbreviation,
        courtTier: presentation.courtTier,
        country: decision.country,
        language: decision.language,
        languageGroupKey: decision.languageGroupKey,
        decisionDate: decision.decisionDate,
        decisionType: decision.decisionType,
        citationCount: servedCitationCount({
          country: decision.country,
          count: decision.citationCount,
        }),
        appealReviews: reviews,
        // EmptyAst is an accepted storage placeholder, not a document envelope.
        documentAst: normalizesEmptyAst ? null : documentAst,
        bodySource: resolvedBody.bodySource,
        extractionWarnings: decision.extractionWarnings,
        sections,
        projectionDigest: decisionTextShown(decision) ? projectionDigest : null,
        documentAstSource: decisionTextShown(decision)
          ? documentAstSource
          : null,
        sourceUrl: decision.sourceUrl,
        // Where this decision's data is freely available, resolved once here:
        // the reader ends every decision with it, and some courts require the
        // line, so no surface may be left to work it out for itself.
        sourceAttributionUrl: decisionSourceAttributionUrl({
          adapterKey: source.adapterKey,
          sourceUrl: decision.sourceUrl,
        }),
        documentUrl: decision.documentUrl,
        ...publisherFields,
        ...(await readProvisionMetadata({
          ...readBody,
          selectedText,
          metadata,
          provisionDemand,
        })),
        // The publisher's list of the work's languages, served as its own field:
        // the metadata projection is node-budgeted, and a multilingual record's
        // manifest is exactly what that budget would cut.
        sourceLanguages: caseLawSourceLanguagesOf(decision.metadata),
        // The whole publisher sentence the list and search cut a preview from.
        // Metadata only, deliberately: the rows read the same sources in SQL
        // and nothing else, so a reader asking for the rest of a cut line gets
        // the rest of that line rather than a better text from the document.
        // The classification never comes back from here — a row draws it as
        // terms, and terms are not cut.
        headnote: readWholeDecisionHeadnote(
          publisherHeadnoteOf({
            documentAst: null,
            metadata: shownMetadata,
          }),
        ),
        // The court's words about the decision from a source of their own, so
        // never among the fields its publisher states.
        ...(courtLegalSentences.length === 0 ? {} : { courtLegalSentences }),
        createdAt: decision.createdAt,
        updatedAt: decision.updatedAt,
        source: {
          id: source.id,
          name: source.name,
          adapterKey: source.adapterKey,
        },
        aiUse: decisionAiUse({
          source: { allowsDerivedAi: allowsDerivedAi(source.descriptor) },
          bodySource: resolvedBody.bodySource,
        }),
        judges,
        citationsFrom: citationsFromPage.items,
        citationsTo: citationsToPage.items,
        citationsNextCursor,
        languageAlternates,
        caseFile,
        fulltext: selectedText.type === "text" ? selectedText.text : null,
      },
      bodyPayload,
    );
  },
);

/**
 * A payload the read tried to resolve, and whether object storage
 * refused it outright.
 *
 * `readCorpusPayloadOrFallback` throws when the object is unreadable and
 * the row has no Postgres copy, which is every trimmed canonical row. It
 * throws so that a corpus outage cannot be served as a decision with no
 * body — but a public read has a third answer for exactly that, and it
 * is not an error: the document is not readable right now. Failing the
 * read instead takes the metadata, the citation graph and the case
 * number down with the body, for a decision the reader could otherwise
 * still recognise and cite.
 */
type CorpusReadOutcome<TPayload> = {
  payload: TPayload | null;
  unavailable: boolean;
};

const corpusStoreUnavailable = failureSink({
  event: "case_law.decision.corpus_store_unavailable",
  expected: [],
});

/** A store that answered with a server error may answer the next read. */
const observeStoreUnavailable = (
  error: CorpusPayloadUnavailableError,
  decisionId: SafeId<"caseLawDecision">,
): void => {
  const failure = classifyFailure(error, "upstream_unavailable");
  const ctx = { decisionId, step: "readDecision.corpusPayloadUnavailable" };
  const request = getActiveRequest();
  if (request === undefined) {
    observeFailure(failure, { sink: corpusStoreUnavailable, ctx });
    return;
  }
  observeFailure(failure, {
    sink: corpusStoreUnavailable,
    ctx,
    request,
    scope: {
      type: "handler",
      handlerId: "decisions.containPayloadUnavailable",
    },
  });
};

/** One reporting owner for failures contained by a public document read. */
const reportDecisionPayloadReadFailure = (
  error: unknown,
  decisionId: SafeId<"caseLawDecision">,
  operation: "corpus" | "supplement",
): void => {
  const context =
    operation === "corpus"
      ? handlerErrorContext("decisions.containPayloadUnavailable.raised", {
          decisionId,
          step: "readDecision.corpusPayloadUnavailable",
        })
      : handlerErrorContext("decisions.optionalBodySupplement", {
          decisionId,
          step: "readDecision.optionalBodySupplement",
        });
  captureError(error, context);
};

/**
 * Contain an unavailable or invalid stored payload. Anything else is a
 * defect in the read and still fails it.
 */
export const containPayloadUnavailable = async <TPayload>(
  read: () => Promise<TPayload | null>,
  decisionId: SafeId<"caseLawDecision">,
): Promise<CorpusReadOutcome<TPayload>> => {
  const outcome = await Result.tryPromise(read);
  if (Result.isOk(outcome)) {
    return { payload: outcome.value, unavailable: false };
  }
  // A cancelled read says nothing about the payload, and no other copy of it
  // is worth reading: the scope that was cancelled answers for it.
  getPublicReadSignal()?.throwIfAborted();

  const failure = classifyCorpusReadFailure(outcome.error);
  // An invalid stored payload and a member the store does not serve use the
  // same visible read-failed state as an unavailable object; none of them
  // means the source published no text. Corpus storage reports either where
  // the read meets it, so neither is reported here.
  if (failure.kind === "invalid" || failure.kind === "unserved") {
    return { payload: null, unavailable: true };
  }
  if (failure.kind === "other") {
    return panic(
      "Corpus read failed for a reason this read cannot contain",
      failure.raised,
    );
  }

  if (isObjectStoreServerError(rejectionCause(failure.raised.cause))) {
    observeStoreUnavailable(failure.raised, decisionId);
  } else {
    reportDecisionPayloadReadFailure(failure.raised, decisionId, "corpus");
  }
  return { payload: null, unavailable: true };
};

type ResolveAstInput = {
  decision: DecisionPayloadIdentity & DecisionTextAvailabilityColumns;
  pgAst: DocumentAst | EmptyAst | null;
  readTombstones: CorpusTombstoneReader;
  readPgAst: () => Promise<DocumentAst | EmptyAst | null>;
};

const resolveAst = async ({
  decision,
  pgAst,
  readTombstones,
  readPgAst,
}: ResolveAstInput) => {
  const { astS3Key, contentHash, id: decisionId } = decision;
  const read = await containPayloadUnavailable(
    async () =>
      await readServedDecisionAst({
        availability: decision,
        astS3Key,
        contentHash,
        pgAst,
        readPgAst,
        decisionId,
        corpusReadEnabled: corpusReadEnabled(),
        readStore: async () =>
          astS3Key === null
            ? null
            : await readCachedDecisionAst(
                {
                  id: decisionId,
                  versionTimestamp: decision.versionTimestamp,
                  contentHash,
                  astS3Key,
                  redactedAt: decision.redactedAt,
                  textWithdrawnAt: decision.textWithdrawnAt,
                },
                readTombstones,
              ),
      }),
    decisionId,
  );
  return {
    payload: read.payload?.payload ?? null,
    source: read.payload?.source ?? null,
    projectionDigest: read.payload?.projectionDigest ?? null,
    unavailable: read.unavailable,
  };
};

export type ResolveDocumentStateInput = {
  /** Whether the read resolved something a reader can actually read. */
  hasReadableDocument: boolean;
  /**
   * Whether object storage refused a payload this row is served from.
   * A trimmed canonical row has no Postgres copy to fall back to, so
   * there is nothing readable and nothing that says the source had
   * nothing either.
   */
  corpusPayloadUnavailable: boolean;
  documentUrl: string | null;
  /** Whether the payload above came from object storage. */
  corpusServed: boolean;
  contentHash: string | null;
  /**
   * Whether the row's own `document_ast` column still holds anything.
   * A trimmed, corpus-served decision has every payload column nulled.
   */
  pgAstPresent: boolean;
  resolvedFulltext: string | null;
  /**
   * Reads the row's own text column as a boolean — has it ever been
   * fetched — without pulling the document across. Called only where
   * nothing else can tell the two empty states apart.
   */
  readTextColumnWritten: () => Promise<boolean | null>;
};

/**
 * Whether this decision's document is still to come, or is not coming.
 *
 * The row says which: a NULL `fulltext` has never been fetched, an empty
 * one was fetched and the source had nothing. Where the payload came
 * from the Postgres column that distinction is already in hand. Where
 * object storage served it, it is not — a metadata-first ingest writes
 * an empty payload, and an empty payload reads back as an empty string
 * whichever of the two states wrote it — so the column is re-read as a
 * boolean, without the document itself, and only where the content hash
 * says the objects are one of those empty shapes.
 *
 * The states this has to separate, and what each answers:
 *
 * | pg text | pg ast | content hash | resolved | state       |
 * | ------- | ------ | ------------ | -------- | ----------- |
 * | NULL    | any    | none         | nothing  | pending     |
 * | ''      | any    | none         | ''       | unavailable |
 * | text    | any    | none         | document | served      |
 * | NULL    | any    | empty shape  | ''       | pending     |
 * | ''      | any    | empty shape  | ''       | unavailable |
 * | NULL    | NULL   | row-specific | document | served      |
 * | NULL    | NULL   | row-specific | empty    | emptyPayload |
 * | text    | any    | row-specific | document | served      |
 * | NULL    | present| row-specific | ''       | pending     |
 * | any     | any    | any          | refused  | pending     |
 *
 * A row-specific hash never overrides an observed-empty resolved body.
 * That state is separate from evidence that the publisher supplied no text.
 *
 * The sixth row is a trimmed canonical decision: its columns are empty
 * by design and object storage holds the document, so it is neither
 * pending nor unavailable — unless the payload did not arrive, which is
 * the `corpusPayloadUnavailable` case. That one reads as pending: there
 * is genuinely nothing to show, the row is not the terminal
 * "source had nothing" state, and the alternative is failing the read
 * and losing the metadata, citations and case number along with the
 * body. It stays pending rather than unavailable because the outage is
 * the object store's, not the court's, so the next read may well serve
 * the document.
 *
 * The last row is what separates that from a decision whose objects
 * merely mirror an empty payload. A row-specific hash proves only that
 * the objects are this row's, not that they hold anything: an empty
 * DocumentAst envelope carries the decision's own metadata and hashes
 * to a value no constant can name. The trim is what nulls the columns,
 * and it refuses a row whose objects do not hold what the columns hold,
 * so a surviving AST artifact means the corpus copy is verbatim empty
 * rather than served — the same discriminator the queue's pending gate
 * uses.
 */
const resolveReaderDocumentState = async ({
  hasReadableDocument,
  corpusPayloadUnavailable,
  documentUrl,
  corpusServed,
  contentHash,
  pgAstPresent,
  resolvedFulltext,
  readTextColumnWritten,
}: ResolveDocumentStateInput) => {
  if (hasReadableDocument) {
    return decisionBodyAvailability(null);
  }

  // Ahead of every column test, including "nothing to fetch": with the
  // payload refused, the resolved text is null because the read could
  // not get it, not because the row was never fetched, and no column
  // can tell the two apart. Reporting "neither" here would render a
  // decision with no body as a complete one.
  if (corpusPayloadUnavailable) {
    return decisionBodyAvailability(
      DECISION_BODY_UNAVAILABLE_REASON.readFailed,
    );
  }

  if (documentUrl === null) {
    return decisionBodyAvailability(DECISION_BODY_UNAVAILABLE_REASON.absent);
  }

  if (!corpusServed) {
    return decisionBodyAvailability(
      resolvedFulltext === null
        ? DECISION_BODY_UNAVAILABLE_REASON.pending
        : DECISION_BODY_UNAVAILABLE_REASON.unavailable,
    );
  }

  if (corpusCarriesDocument(contentHash) && !pgAstPresent) {
    return decisionBodyAvailability(
      DECISION_BODY_UNAVAILABLE_REASON.emptyPayload,
    );
  }

  const written = await readTextColumnWritten();
  switch (written) {
    case false:
      return decisionBodyAvailability(DECISION_BODY_UNAVAILABLE_REASON.pending);
    case true:
      return decisionBodyAvailability(
        DECISION_BODY_UNAVAILABLE_REASON.unavailable,
      );
    case null:
      return decisionBodyAvailability(DECISION_BODY_UNAVAILABLE_REASON.absent);
    default:
      written satisfies never;
      return panic(`Unhandled text-column presence: ${String(written)}`);
  }
};

/** Preserve legacy flags while deriving the additive reader-body state. */
const resolveReadDocumentStates = async ({
  textShown,
  hasLegacyReadableDocument,
  readerPayloadUnavailable,
  preserveLegacyReader,
  ...input
}: ResolveDocumentStateInput & {
  textShown: boolean;
  hasLegacyReadableDocument: boolean;
  readerPayloadUnavailable: boolean;
  preserveLegacyReader: boolean;
}): Promise<DocumentState & ReturnType<typeof decisionBodyAvailability>> => {
  // First: a decision whose text is not shown has no document to fetch,
  // whichever reader state is kept, so no read starts a publisher fetch.
  if (!textShown) {
    return {
      documentPending: false,
      documentReadFailed: false,
      documentUnavailable: false,
      ...decisionBodyAvailability(DECISION_BODY_UNAVAILABLE_REASON.unavailable),
    };
  }
  if (preserveLegacyReader) {
    return await resolveDocumentState({
      ...input,
      hasReadableDocument: hasLegacyReadableDocument,
    });
  }
  return {
    ...(await resolveDocumentState({
      ...input,
      hasReadableDocument: hasLegacyReadableDocument,
    })),
    ...(await resolveReaderDocumentState({
      ...input,
      corpusPayloadUnavailable:
        input.corpusPayloadUnavailable || readerPayloadUnavailable,
    })),
  };
};

type DocumentState = {
  documentPending: boolean;
  documentReadFailed: boolean;
  documentUnavailable: boolean;
};

export const resolveDocumentState = async ({
  hasReadableDocument,
  corpusPayloadUnavailable,
  documentUrl,
  corpusServed,
  contentHash,
  pgAstPresent,
  resolvedFulltext,
  readTextColumnWritten,
}: ResolveDocumentStateInput): Promise<DocumentState> => {
  const settled = { documentReadFailed: false, documentUnavailable: false };
  if (hasReadableDocument) {
    return { ...settled, documentPending: false };
  }

  // Ahead of every column test, including "nothing to fetch": with the
  // payload refused, the resolved text is null because the read could
  // not get it, not because the row was never fetched, and no column
  // can tell the two apart. Reporting "neither" here would render a
  // decision with no body as a complete one.
  if (corpusPayloadUnavailable) {
    return {
      documentPending: true,
      documentReadFailed: true,
      documentUnavailable: false,
    };
  }

  if (documentUrl === null) {
    return { ...settled, documentPending: false };
  }

  if (!corpusServed) {
    return {
      documentPending: resolvedFulltext === null,
      documentReadFailed: false,
      documentUnavailable: resolvedFulltext === "",
    };
  }

  if (corpusCarriesDocument(contentHash) && !pgAstPresent) {
    return { ...settled, documentPending: false };
  }

  const written = await readTextColumnWritten();

  return {
    documentPending: written === false,
    documentReadFailed: false,
    documentUnavailable: written === true,
  };
};

type ResolveFulltextInput = {
  availability: DecisionTextAvailabilityColumns;
  generation: string;
  textS3Key: string | null;
  contentHash: string | null;
  decisionId: SafeId<"caseLawDecision">;
  reads: DecisionBodyReads;
  readTombstones: CorpusTombstoneReader;
  timeoutMs?: number;
};

const resolveFulltext = async ({
  availability,
  generation,
  textS3Key,
  contentHash,
  decisionId,
  reads,
  readTombstones,
  timeoutMs,
}: ResolveFulltextInput): Promise<CorpusReadOutcome<string>> => {
  const postgresFulltext = async (): Promise<string | null> => {
    const [fallback] = await reads.read(
      async (tx) =>
        await tx
          .select({ fulltext: publishedCaseLawDecisions.fulltext })
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, decisionId))
          .limit(1),
    );
    return fallback?.fulltext ?? null;
  };

  return await containPayloadUnavailable(
    async () =>
      await readServedDecisionText({
        availability,
        textS3Key,
        contentHash,
        decisionId,
        corpusReadEnabled: corpusReadEnabled(),
        readStore: async () =>
          textS3Key === null
            ? null
            : await readAdmittedCaseLawPayload(
                caseLawPayloadOwnerFromRow({
                  decisionId,
                  generation,
                  redactedAt: availability.redactedAt,
                  textWithdrawnAt: availability.textWithdrawnAt,
                }),
                async ({ readCorpusText }) =>
                  await readCorpusText(textS3Key, {
                    readTombstones,
                    ...(timeoutMs === undefined ? {} : { timeoutMs }),
                  }),
              ),
        readRow: postgresFulltext,
      }),
    decisionId,
  );
};

/**
 * Time the store may take for one body, database reads not counted: they have
 * deadlines of their own, and a wait for a connection says nothing about it.
 */
const storeStopwatch = (limitMs: number) => {
  const controller = new AbortController();
  let leftMs = limitMs;
  let databaseReads = 0;
  let clock:
    | { type: "stopped" }
    | { type: "running"; since: number; timer: ReturnType<typeof setTimeout> }
    | { type: "ended" } = { type: "stopped" };
  const expire = () =>
    controller.abort(
      new DOMException("Decision body read timed out", "TimeoutError"),
    );
  const stop = () => {
    if (clock.type !== "running") {
      return;
    }
    clearTimeout(clock.timer);
    leftMs -= performance.now() - clock.since;
    clock = { type: "stopped" };
  };
  const start = () => {
    if (clock.type !== "stopped") {
      return;
    }
    if (leftMs <= 0) {
      expire();
      return;
    }
    clock = {
      type: "running",
      since: performance.now(),
      timer: setTimeout(expire, leftMs),
    };
  };
  return {
    signal: controller.signal,
    start,
    /** A database read that outlives the body starts no clock again. */
    end: () => {
      stop();
      clock = { type: "ended" };
    },
    paused: async <T>(run: () => Promise<T>): Promise<T> => {
      stop();
      databaseReads += 1;
      try {
        return await run();
      } finally {
        databaseReads -= 1;
        if (databaseReads === 0) {
          start();
        }
      }
    },
  };
};

type ReadDetachedBodyOptions = Omit<
  Parameters<typeof resolveDecisionBody>[0],
  "reads" | "astProjection"
> & { caseLawDb: CaseLawPublicReadDb; storeTimeoutMs: number };

/** The page's body, read while no database connection waits for the store. */
const readDetachedBody = async ({
  caseLawDb,
  storeTimeoutMs,
  ...options
}: ReadDetachedBodyOptions) => {
  const stopwatch = storeStopwatch(storeTimeoutMs);
  stopwatch.start();
  const outcome = await runWithPublicReadScope(
    {
      budgetMs: getPublicReadStatementTimeoutMs() ?? storeTimeoutMs,
      signal: stopwatch.signal,
    },
    async () => {
      try {
        return await resolveDecisionBody({
          ...options,
          astProjection: "internal",
          reads: {
            read: async (run) =>
              await stopwatch.paused(async () => await caseLawDb(run)),
            attempt: async (run) =>
              await Result.tryPromise({ try: run, catch: (cause) => cause }),
          },
        });
      } finally {
        stopwatch.end();
      }
    },
  );
  getPublicReadSignal()?.throwIfAborted();
  if (stopwatch.signal.aborted) {
    return { type: "too-slow" } as const;
  }
  return outcome.isErr()
    ? abortTransaction(outcome.error)
    : ({ type: "read", body: outcome.value } as const);
};

type ReadPublicDecisionBodyOptions = {
  caseLawDb: CaseLawPublicReadDb;
  decisionId: SafeId<"caseLawDecision">;
  storeTimeoutMs: number;
};

/**
 * The body a decision's page shows, for a surface that shows only an excerpt.
 * The gate, the choice of text and the completion check are the page's own.
 * `too-slow` says the text may be shown and the store did not answer in time.
 */
export const readPublicDecisionBody = async ({
  caseLawDb,
  decisionId: requestedId,
  storeTimeoutMs,
}: ReadPublicDecisionBodyOptions) => {
  const prepared = await withRedistributableSubject(
    caseLawDb,
    "pages",
    { kind: "id", id: requestedId },
    async (subject) => {
      const decision = await readDecisionRecord(subject);
      const completion = await readDecisionTextCompletion({
        tx: subject.tx,
        decisionId: subject.id,
        countries: subject.countries,
      });
      if (decision === undefined || completion === undefined) {
        return null;
      }
      return {
        decision,
        completion,
        collectionSelection: await readCollectionPublications({
          tx: subject.tx,
          decisionId: decision.id,
        }),
        countries: subject.countries,
      };
    },
  );
  if (prepared === null) {
    return null;
  }
  const { decision, completion, collectionSelection, countries } = prepared;
  const decisionId = decision.id;
  const withheld = { decision, text: { type: "withheld" } } as const;
  if (checkDecisionTextCompletion(completion, completion).type !== "eligible") {
    return withheld;
  }
  const source =
    decision.source ?? panic("Case-law decision has no source relation");
  const { textFields } = readPublisherFields(
    shownDecisionMetadata(decision),
    source.adapterKey,
  );
  const resolved = await readDetachedBody({
    caseLawDb,
    collectionSelection,
    decision,
    decisionId,
    textFields,
    storeTimeoutMs,
  });
  // An excerpt without a body may be a collection's as well.
  const collection =
    resolved.type === "read" && resolved.body.bodySource.textSource === "host"
      ? null
      : collectionSelection;
  const current = await readDecisionTextCompletionSafely(
    async () =>
      await caseLawDb(async (tx) => ({
        completion: await readDecisionTextCompletion({
          tx,
          decisionId,
          countries,
        }),
        // The fingerprint covers the decision's own row, not a collection's.
        collection:
          collection === null
            ? null
            : await readCollectionPublications({ tx, decisionId }),
      })),
  );
  if (
    current.isErr() ||
    checkDecisionTextCompletion(completion, current.value.completion).type !==
      "eligible" ||
    JSON.stringify(current.value.collection) !== JSON.stringify(collection)
  ) {
    return withheld;
  }
  if (resolved.type === "too-slow") {
    return { decision, text: { type: "too-slow" } } as const;
  }
  const { body } = resolved;
  const selected = selectedBodyText({ body, decision });
  return {
    decision,
    text: {
      type: "shown",
      read: withResolvedDecisionBody(
        {
          documentAst: hasReadableAst(body.documentAst)
            ? body.documentAst
            : null,
          fulltext: selected.type === "text" ? selected.text : null,
          textFields,
        },
        body.bodyPayload,
      ),
    },
  } as const;
};
