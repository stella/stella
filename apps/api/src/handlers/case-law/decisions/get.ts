import { panic, Result } from "better-result";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import type { DecisionBodySource } from "@stll/api-contract/case-law-body-source";
import type { DecisionJudgeRole } from "@stll/api-contract/case-law-judges";
import { caseLawSourceLanguagesOf } from "@stll/api-contract/case-law-source-languages";
import {
  readDecisionTextMetadata,
  readWholeDecisionHeadnote,
} from "@stll/case-law-ingestion-core/decision-text";
import { DECISION_JUDGE_ROLE_RANK } from "@stll/case-law-ingestion-core/judges-consts";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import {
  hasUsableAst,
  omitDerivablePlainText,
} from "@stll/legal-ast/document-ast";
import type { EmptyAst } from "@stll/legal-ast/document-types";
import { projectionDigest as digestAst } from "@stll/legal-ast/projection-digest";
import { sha256Hex } from "@stll/sha256/bun";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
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
import { DECISION_NOT_FOUND } from "@/api/handlers/case-law/decisions/public-subject";
import { readServedDecisionAst } from "@/api/handlers/case-law/decisions/served-ast";
import { readServedDecisionText } from "@/api/handlers/case-law/decisions/served-text";
import { decisionTextCompletionReasons } from "@/api/handlers/case-law/decisions/text-completion";
import { judgePortraitPath } from "@/api/handlers/case-law/judges/portrait";
import { status } from "@/api/http/status";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  courtPresentation,
  readCourtRegistry,
} from "@/api/lib/case-law/court-presentation";
import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";
import { readCachedDecisionAst } from "@/api/lib/case-law/decision-ast-cache";
import { decisionIdentifierProjection } from "@/api/lib/case-law/decision-identifiers";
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
import { decisionWorkOf } from "@/api/lib/case-law/decision-work";
import { listPublicDecisionLanguageAlternates } from "@/api/lib/case-law/language-alternates";
import { loadPublicCourtWeightsWithin } from "@/api/lib/case-law/public-case-law-config";
import type { RedistributableDecisionSubject } from "@/api/lib/case-law/public-subject";
import { publisherHeadnoteOf } from "@/api/lib/case-law/publisher-summary";
import { decisionSourceAttributionUrl } from "@/api/lib/case-law/source-attribution";
import {
  corpusCarriesDocument,
  publicRowHoldsDocumentFor,
} from "@/api/lib/case-law/stored-payload";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { pgTimestampCursorValue } from "@/api/lib/db-pagination";
import { allowsDerivedAi } from "@/api/lib/legal-search/corpus-source";
import {
  classifyCorpusReadFailure,
  readCorpusPayloadOrFallback,
  readCorpusSections,
  readCorpusText,
} from "@/api/lib/legal-search/corpus-storage";
import {
  corpusTombstoneReaderForTx,
  prefetchCorpusTombstones,
} from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

import {
  canonicalCollectionBodyContextOf,
  readCollectionBody,
  readCollectionPublications,
} from "./collection-body";

const corpusReadEnabled = (): boolean => corpusStorageMode !== "off";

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

type ReadDecisionOptions = {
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

/** Lazy payload readers share the live row version and its admitted transaction. */
const decisionPayloadReaders = (
  tx: CaseLawPublicReadTransaction,
  decision: DecisionPayloadIdentity,
) => ({
  readAst: async () =>
    await readCachedDecisionRowAst({
      documentId: decision.id,
      key: decisionPayloadKey(decision),
      read: async () => {
        const [row] = await tx
          .select({ documentAst: publishedCaseLawDecisions.documentAst })
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, decision.id))
          .limit(1);
        return row?.documentAst ?? null;
      },
    }),
  readSections: async (ast: DocumentAst) =>
    await readDecisionSectionIndex({
      key: decisionPayloadKey(decision),
      ast,
      readSections: async () => {
        const [row] = await tx
          .select({ sections: publishedCaseLawDecisions.sections })
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, decision.id))
          .limit(1);
        return row?.sections ?? null;
      },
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
  tx: CaseLawPublicReadTransaction;
  decision: NonNullable<Awaited<ReturnType<typeof readDecisionRecord>>>;
  decisionId: SafeId<"caseLawDecision">;
  astProjection: "wire" | "internal";
  readTombstones: CorpusTombstoneReader;
};

type ReadHostSectionsOptions = Pick<
  ResolveDecisionBodyOptions,
  "tx" | "decision" | "decisionId" | "readTombstones"
>;

const readHostSections = async ({
  tx,
  decision,
  decisionId,
  readTombstones,
}: ReadHostSectionsOptions) => {
  const readRowSections = async () => {
    const [row] = await tx
      .select({ sections: publishedCaseLawDecisions.sections })
      .from(publishedCaseLawDecisions)
      .where(eq(publishedCaseLawDecisions.id, decisionId))
      .limit(1);
    return row?.sections ?? null;
  };
  return await containPayloadUnavailable(async () => {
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
          await readCorpusSections(normalizedS3Key, { readTombstones }),
        fallback: async () => {
          const rowSections = await readRowSections();
          return rowSections !== null && rowSections.length > 0
            ? rowSections
            : null;
        },
      });
    }
    return await readRowSections();
  }, decisionId);
};

/** The canonical publisher's stored AST, text and normalized sections resolve once. */
const readHostDecisionBody = async ({
  tx,
  decision,
  decisionId,
  astProjection,
  readTombstones,
}: ResolveDecisionBodyOptions) => {
  const payloadReaders = decisionPayloadReaders(tx, decision);
  const astRead = await resolveAst({
    availability: decision,
    astS3Key: decision.astS3Key,
    contentHash: decision.contentHash,
    pgAst: null,
    readPgAst: payloadReaders.readAst,
    decisionId,
    readTombstones,
  });
  const storedAst = astRead.payload;
  const hostAstIsUsable = hasUsableAst(storedAst);
  const sections =
    hostAstIsUsable && astProjection === "wire"
      ? await payloadReaders.readSections(storedAst)
      : null;
  // Block text a reader can rebuild from the `inlines` beside it does
  // not travel: ingestion derives every `plainText` with
  // `projectPlainText`, and `parseDocumentAst` refills them on arrival.
  const documentAst =
    hostAstIsUsable && astProjection === "wire"
      ? omitDerivablePlainText(storedAst)
      : storedAst;

  // Only fetch fulltext if no usable documentAst (fallback).
  let fulltext: string | null = null;
  let corpusPayloadUnavailable = astRead.unavailable;
  if (!hostAstIsUsable) {
    const textRead = await resolveFulltext({
      availability: decision,
      textS3Key: decision.textS3Key,
      contentHash: decision.contentHash,
      decisionId,
      tx,
      readTombstones,
    });
    fulltext = textRead.payload;
    corpusPayloadUnavailable = corpusPayloadUnavailable || textRead.unavailable;
  }

  let hostSectionsPresent = false;
  if (!hostAstIsUsable && !fulltext && decisionTextShown(decision)) {
    const hostSections = await readHostSections({
      tx,
      decision,
      decisionId,
      readTombstones,
    });
    corpusPayloadUnavailable =
      corpusPayloadUnavailable || hostSections.unavailable;
    hostSectionsPresent = (hostSections.payload?.length ?? 0) > 0;
  }
  return {
    documentAst,
    sections,
    fulltext,
    corpusPayloadUnavailable,
    hostSectionsPresent,
    astIsUsable: hostAstIsUsable,
    // Stored sections alone do not make a read readable: such a row stays
    // pending, so the on-demand document fetch still runs for it.
    hasReadableDocument: hostAstIsUsable || Boolean(fulltext),
    projectionDigest: astRead.projectionDigest,
    documentAstSource: astRead.source,
  };
};

/** One selection owner for API, MCP and human readers; host payloads win. */
const resolveDecisionBody = async ({
  tx,
  decision,
  decisionId,
  astProjection,
  readTombstones,
}: ResolveDecisionBodyOptions) => {
  const collectionSelection = await readCollectionPublications({
    tx,
    decisionId,
  });
  const collectionContext = canonicalCollectionBodyContextOf({
    selection: collectionSelection,
    source: decision.source,
    sourceUrl: decision.sourceUrl,
    sourceObservedAt: decision.sourceObservedAt,
  });
  const host = await readHostDecisionBody({
    tx,
    decision,
    decisionId,
    astProjection,
    readTombstones,
  });
  let {
    documentAst,
    astIsUsable,
    sections,
    fulltext,
    corpusPayloadUnavailable,
  } = host;
  let bodySource: DecisionBodySource = { textSource: "host" };
  let collectionDigest: string | null = null;
  // Stored sections still count as a host body when choosing between the
  // host and a collection.
  const canonicalHasBody = host.hasReadableDocument || host.hostSectionsPresent;
  if (collectionContext.status === "collection" && canonicalHasBody) {
    bodySource = collectionContext.bodySource;
  }
  const needsComposition =
    collectionContext.status === "unavailable" ||
    (collectionContext.status === "collection" &&
      collectionContext.preferredBody === "collection");
  const canReadCollection =
    !corpusPayloadUnavailable && decisionTextShown(decision);
  if (canReadCollection && (needsComposition || !canonicalHasBody)) {
    if (
      collectionContext.status === "collection" &&
      collectionContext.selfExtent === "section"
    ) {
      documentAst = null;
      astIsUsable = false;
      fulltext = null;
      sections = null;
    }

    const collection = await readCollectionBody({
      tx,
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
        const usableAst = hasUsableAst(collection.documentAst)
          ? collection.documentAst
          : null;
        astIsUsable = usableAst !== null;
        documentAst =
          usableAst !== null && astProjection === "wire"
            ? omitDerivablePlainText(usableAst)
            : collection.documentAst;
        sections = null;
        collectionDigest =
          usableAst === null
            ? sha256Hex(collection.fulltext)
            : await digestAst(usableAst);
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
    astIsUsable = false;
    fulltext = null;
    sections = null;
    corpusPayloadUnavailable = true;
  }

  return {
    documentAst,
    sections,
    fulltext,
    bodySource,
    // Usability is read from the stored ASTs: an empty stored AST is an
    // object without blocks, and the wire projection omits plain text.
    hasReadableDocument: astIsUsable || Boolean(fulltext),
    corpusPayloadUnavailable,
    projectionDigest: collectionDigest ?? host.projectionDigest,
    documentAstSource: host.documentAstSource,
  };
};

export const readDecisionHandler = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawDecisionRead,
  async ({
    astProjection = "wire",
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

    const decision = await readDecisionRecord(subject);

    if (!decision) {
      // The subject existed moments ago; a redaction can race the read.
      return status(404, DECISION_NOT_FOUND);
    }

    const source =
      decision.source ?? panic("Case-law decision has no source relation");
    const shownMetadata = shownDecisionMetadata(decision);
    const { metadata, textFields } = readDecisionTextMetadata(shownMetadata);
    // Both citation streams list the citations of every language version.
    const work = decisionWorkOf(subject);

    const [
      courtWeights,
      languageAlternates,
      judges,
      citationsFromPage,
      citationsToPage,
      caseFile,
      reviews,
    ] = await Promise.all([
      // Bounded and degraded to no badge: a slow registry read must cost the
      // decision its chip, not the reader its decision.
      readCourtRegistry(readRegistry),
      listPublicDecisionLanguageAlternates({
        tx,
        languageGroupKey: decision.languageGroupKey,
        countries: subject.countries,
      }),
      listDecisionJudges(tx, decisionId),
      citationCursors.from.status === CITATION_STREAM_CURSOR_STATUS.EXHAUSTED
        ? emptyCitationPage()
        : listOutgoingDecisionCitations({
            tx,
            cursor: citationPageCursor(citationCursors.from),
            work: await work,
            countries: subject.countries,
          }),
      citationCursors.to.status === CITATION_STREAM_CURSOR_STATUS.EXHAUSTED
        ? emptyCitationPage()
        : listIncomingDecisionCitations({
            tx,
            cursor: citationPageCursor(citationCursors.to),
            work: await work,
            countries: subject.countries,
          }),
      listCaseFileDocuments({ tx, decision, cursor: caseFileCursor }),
      readOwnReviews({ tx, decisionId, countries: subject.countries }),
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

    // Prefer canonical AST from object storage when corpus storage is
    // enabled; fall back to the Postgres column so a read is never harder
    // than today.
    // Both of this decision's addresses, asked about once, inside the
    // transaction the read already holds.
    const readTombstones = await prefetchCorpusTombstones(
      [decision.astS3Key, decision.textS3Key].filter(
        (key): key is string => key !== null,
      ),
      corpusTombstoneReaderForTx(tx),
    );
    const {
      documentAst,
      sections,
      fulltext,
      bodySource,
      hasReadableDocument,
      corpusPayloadUnavailable,
      projectionDigest,
      documentAstSource,
    } = await resolveDecisionBody({
      tx,
      decision,
      decisionId,
      astProjection,
      readTombstones,
    });

    // Nothing readable resolved, and there is a document to fetch. Which
    // of the two that is decides everything downstream: a decision nobody
    // has fetched yet is worth fetching for this reader
    // (`get-deferred-document.ts` turns `documentPending` into that
    // fetch), while one the source had nothing for is terminal, and
    // re-entering the fetch path on every view would cost a claim that can
    // never succeed. Kept as derived booleans rather than a call so this
    // module stays a read.
    const { documentPending, documentReadFailed, documentUnavailable } =
      decisionTextShown(decision)
        ? await resolveDocumentState({
            hasReadableDocument,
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
              await readDecisionTextColumnWritten(tx, decisionId),
          })
        : {
            documentPending: false,
            documentReadFailed: false,
            documentUnavailable: false,
          };

    const presentation = courtPresentation(courtWeights, {
      country: decision.country,
      court: decision.court,
      courtId: decision.courtId,
      ecli: decision.ecli,
    });

    return {
      ...decisionTextCompletionReasons({ type: "eligible" }),
      documentPending,
      hasDocument: decision.hasDocument || hasReadableDocument,
      documentReadFailed,
      documentUnavailable,
      id: decision.id,
      // An address that named an absorbed supplement reads its judgment; the
      // resolution says so, so a client can move to the judgment's address.
      resolution,
      caseNumber: decision.caseNumber,
      caseNumberType: decision.caseNumberType,
      slug: decision.slug,
      ecli: decision.ecli,
      identifiers: decisionIdentifierProjection(decision.identifiers, decision),
      court: decision.court,
      courtId: decision.courtId,
      courtAbbreviation: presentation.courtAbbreviation,
      courtTier: presentation.courtTier,
      country: decision.country,
      language: decision.language,
      languageGroupKey: decision.languageGroupKey,
      decisionDate: decision.decisionDate,
      decisionType: decision.decisionType,
      citationCount: decision.citationCount,
      appealReviews: reviews,
      documentAst,
      bodySource,
      extractionWarnings: decision.extractionWarnings,
      sections,
      projectionDigest: decisionTextShown(decision) ? projectionDigest : null,
      documentAstSource: decisionTextShown(decision) ? documentAstSource : null,
      sourceUrl: decision.sourceUrl,
      // Where this decision's data is freely available, resolved once here:
      // the reader ends every decision with it, and some courts require the
      // line, so no surface may be left to work it out for itself.
      sourceAttributionUrl: decisionSourceAttributionUrl({
        adapterKey: source.adapterKey,
        sourceUrl: decision.sourceUrl,
      }),
      documentUrl: decision.documentUrl,
      metadata,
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
        publisherHeadnoteOf({ documentAst: null, metadata: shownMetadata }),
      ),
      textFields,
      createdAt: decision.createdAt,
      updatedAt: decision.updatedAt,
      source: {
        id: source.id,
        name: source.name,
        adapterKey: source.adapterKey,
        // Derived licence bit (never the raw descriptor): AI consumers
        // must not feed the full text to a model when this is false.
        allowsDerivedAi: allowsDerivedAi(source.descriptor),
      },
      judges,
      citationsFrom: citationsFromPage.items,
      citationsTo: citationsToPage.items,
      citationsNextCursor,
      languageAlternates,
      caseFile,
      fulltext,
    };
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

  captureError(
    failure.raised,
    handlerErrorContext("decisions.containPayloadUnavailable.raised", {
      decisionId,
      step: "readDecision.corpusPayloadUnavailable",
    }),
  );
  return { payload: null, unavailable: true };
};

type ResolveAstInput = {
  availability: DecisionTextAvailabilityColumns;
  astS3Key: string | null;
  contentHash: string | null;
  pgAst: DocumentAst | EmptyAst | null;
  decisionId: SafeId<"caseLawDecision">;
  readTombstones: CorpusTombstoneReader;
  readPgAst: () => Promise<DocumentAst | EmptyAst | null>;
};

const resolveAst = async ({
  availability,
  astS3Key,
  contentHash,
  pgAst,
  decisionId,
  readTombstones,
  readPgAst,
}: ResolveAstInput) => {
  const read = await containPayloadUnavailable(
    async () =>
      await readServedDecisionAst({
        availability,
        astS3Key,
        contentHash,
        pgAst,
        readPgAst,
        decisionId,
        corpusReadEnabled: corpusReadEnabled(),
        readStore: async () =>
          astS3Key === null
            ? null
            : await readCachedDecisionAst(astS3Key, readTombstones, decisionId),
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

type DocumentState = {
  documentPending: boolean;
  documentUnavailable: boolean;
  /**
   * Whether the pending state above is an object-storage failure rather
   * than a document nobody has fetched yet. The reader sees the same
   * thing either way, but the read-through must not: the publisher fetch
   * cannot repair a row whose payload is already stored, and its store
   * refuses a row that carries a corpus document, so treating an outage
   * as unfetched work costs an outbound download per affected decision
   * and holds the read for the fetch budget while it does.
   */
  documentReadFailed: boolean;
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
 * | text    | any    | row-specific | document | served      |
 * | NULL    | present| row-specific | ''       | pending     |
 * | any     | any    | any          | refused  | pending     |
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
  textS3Key: string | null;
  contentHash: string | null;
  decisionId: SafeId<"caseLawDecision">;
  tx: CaseLawPublicReadTransaction;
  readTombstones: CorpusTombstoneReader;
};

const resolveFulltext = async ({
  availability,
  textS3Key,
  contentHash,
  decisionId,
  tx,
  readTombstones,
}: ResolveFulltextInput): Promise<CorpusReadOutcome<string>> => {
  const postgresFulltext = async (): Promise<string | null> => {
    const [fallback] = await tx
      .select({ fulltext: publishedCaseLawDecisions.fulltext })
      .from(publishedCaseLawDecisions)
      .where(eq(publishedCaseLawDecisions.id, decisionId))
      .limit(1);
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
            : await readCorpusText(textS3Key, { readTombstones }),
        readRow: postgresFulltext,
      }),
    decisionId,
  );
};
