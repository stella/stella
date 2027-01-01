import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  DECISION_ANCHOR_REDIRECT_MAX_ANCHORS,
  DECISION_ANCHOR_RESOLUTION,
  resolveDecisionAnchor,
} from "@stll/api-contract/case-law-anchor-redirects";
import type { ReaderDocumentTargetType } from "@stll/api-contract/legal-reader-annotations";
import {
  readerAnchorPiecesOf,
  visibleDecisionBlocks,
} from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import type { PassageProjection } from "@stll/legal-ast/passage-reading";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";

import {
  caseLawSources,
  legislationDocuments,
  legislationSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { corpusStorageMode } from "@/api/env-base";
import {
  canonicalCollectionBodyContextOf,
  readCollectionPublications,
} from "@/api/handlers/case-law/decisions/collection-body";
import { decisionAnnotationTextPieces } from "@/api/handlers/legal-reader/annotations/decision-text-pieces";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readDecisionAnalysisAst } from "@/api/lib/case-law/decision-analysis";
import { readDecisionAnchorRedirects } from "@/api/lib/case-law/decision-anchor-redirects";
import {
  decisionTextAvailabilitySelection,
  decisionTextShown,
} from "@/api/lib/case-law/decision-text-availability";
import { decisionPayloadKey } from "@/api/lib/case-law/decision-versioned-payload";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import { withRedistributableSubject } from "@/api/lib/case-law/public-subject";
import { pgTimestampCursorValue } from "@/api/lib/db-pagination";
import { readCorpusTombstones } from "@/api/lib/legal-search/corpus-reads";
import { allowsDerivedAi } from "@/api/lib/legal-search/corpus-source";
import { readCorpusPayloadOrFallback } from "@/api/lib/legal-search/corpus-storage";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  readVersionBlocks,
  versionAstColumns,
  type VersionStructure,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import type { LegislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedLegislationDocumentId,
} from "@/api/lib/safe-id-boundaries";

type AnnotationTarget = {
  targetId: string;
  targetType: ReaderDocumentTargetType;
};

/**
 * Whether an agent may read or write marks on a document: the public reader
 * shows it and its source permits derived AI use. A source that forbids AI
 * use keeps both its wording and the marks quoting it away from an agent, as
 * the chat prompt does. The reads ride along so a caller that places a
 * mark does not resolve the document twice: `readBlocks` is the anchored
 * text an agent writes a mark on, `readTextPieces` every run of text the
 * reader draws marks in, where a stored mark is placed.
 * `resolveHeldAnchors` maps a block anchor an earlier version of the
 * document held to the anchor holding its text now, for anchors the current
 * blocks lack and a reparse moved; anything else is left out.
 */
export type AnnotationTextRead =
  | {
      type: "pieces";
      pieces: readonly ReaderTextPiece[];
      /** The blocks behind the pieces, to read a placed passage in. */
      blocks: readonly Block[];
    }
  | { type: "unreadable" };

/** The projection an agent reads each document's text in. */
export const READER_TARGET_PROJECTION = {
  decision: "search",
  statute: "law",
} as const satisfies Record<ReaderDocumentTargetType, PassageProjection>;

/** The act a marked statute version belongs to, for the note on its figures. */
export type AnnotatedStatute = { country: string; sourceUrl: string | null };

type AnnotationTargetAccess =
  | { status: "not_found" }
  | { status: "withheld" }
  | {
      status: "available";
      /** Null for a decision. */
      statute: AnnotatedStatute | null;
      readBlocks: () => Promise<VersionStructure>;
      readTextPieces: () => Promise<AnnotationTextRead>;
      resolveHeldAnchors: (
        anchors: readonly string[],
        currentAnchors: ReadonlySet<string>,
      ) => Promise<ReadonlyMap<string, string>>;
    };

/** A document whose anchors a reparse never moves holds nothing to resolve. */
const NO_HELD_ANCHORS = async (): Promise<ReadonlyMap<string, string>> =>
  await Promise.resolve(new Map());

/** Whose document the read route shows the judgment from, where both exist. */
const bodyOwnerOf = (
  context: ReturnType<typeof canonicalCollectionBodyContextOf>,
): "collection" | "host" => {
  switch (context.status) {
    case "host":
      return "host";
    case "unavailable":
      return "collection";
    case "collection":
      return context.preferredBody === "collection" ? "collection" : "host";
    default:
      context satisfies never;
      return panic("Unhandled collection body context");
  }
};

const resolveDecision = async (
  decisionId: string,
  caseLawDb: CaseLawPublicReadDb,
): Promise<AnnotationTargetAccess> => {
  const row = await withRedistributableSubject(
    caseLawDb,
    "search",
    { kind: "id", id: brandPersistedCaseLawDecisionId(decisionId) },
    async ({ id, tx }) => {
      const [decisionRow] = await tx
        .select({
          astS3Key: publishedCaseLawDecisions.astS3Key,
          contentHash: publishedCaseLawDecisions.contentHash,
          textS3Key: publishedCaseLawDecisions.textS3Key,
          documentAst: publishedCaseLawDecisions.documentAst,
          fulltext: publishedCaseLawDecisions.fulltext,
          id: publishedCaseLawDecisions.id,
          metadata: publishedCaseLawDecisions.metadata,
          versionTimestamp: pgTimestampCursorValue(
            publishedCaseLawDecisions.updatedAt,
          ),
          ...decisionTextAvailabilitySelection(publishedCaseLawDecisions),
          sourceObservedAt: publishedCaseLawDecisions.sourceObservedAt,
          sourceUrl: publishedCaseLawDecisions.sourceUrl,
          source: {
            id: caseLawSources.id,
            name: caseLawSources.name,
            adapterKey: caseLawSources.adapterKey,
            descriptor: caseLawSources.descriptor,
          },
        })
        .from(publishedCaseLawDecisions)
        .leftJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(eq(publishedCaseLawDecisions.id, id))
        .limit(1);
      if (decisionRow === undefined) {
        return null;
      }
      const collection = canonicalCollectionBodyContextOf({
        selection: await readCollectionPublications({ tx, decisionId: id }),
        source: decisionRow.source,
        sourceObservedAt: decisionRow.sourceObservedAt,
        sourceUrl: decisionRow.sourceUrl,
      });
      return { ...decisionRow, bodyOwner: bodyOwnerOf(collection) };
    },
  );
  if (row === null) {
    return { status: "not_found" };
  }
  const source =
    row.source ?? panic("Case-law decision has no source relation");
  // A decision whose text is not shown keeps its wording away, as its terms do.
  if (!allowsDerivedAi(source.descriptor) || !decisionTextShown(row)) {
    return { status: "withheld" };
  }
  // Outside the gate's transaction: the payloads live in object storage.
  const readAst = async () =>
    await readDecisionAnalysisAst(row, {
      storageMode: corpusStorageMode(),
      readTombstones: readCorpusTombstones,
    });
  // Read only where the body selection asks for it.
  const readFulltext = async (): Promise<string | null> => {
    const { contentHash, textS3Key } = row;
    if (
      corpusStorageMode() === "off" ||
      textS3Key === null ||
      contentHash === null
    ) {
      return row.fulltext;
    }
    return await readCorpusPayloadOrFallback({
      documentId: row.id,
      key: textS3Key,
      step: "readerAnnotations.decisionText",
      read: async () =>
        await readAdmittedCaseLawText(
          caseLawPayloadOwnerFromRow({
            decisionId: row.id,
            generation: decisionPayloadKey(row),
            redactedAt: row.redactedAt,
            textWithdrawnAt: row.textWithdrawnAt,
          }),
          textS3Key,
        ),
      fallback: () => row.fulltext,
    });
  };
  return {
    status: "available",
    statute: null,
    readBlocks: async () => {
      // No usable AST is a decision the reader shows as flat text: no blocks.
      // A mark lands only on text the reader shows, never on a hidden block.
      const ast = await readAst();
      const blocks = visibleDecisionBlocks(ast);
      return blocks.length === 0
        ? { type: "no-blocks" }
        : { type: "blocks", blocks };
    },
    readTextPieces: async () =>
      await decisionAnnotationTextPieces({
        ast: await readAst(),
        bodyOwner: row.bodyOwner,
        metadata: row.metadata,
        readFulltext,
      }),
    resolveHeldAnchors: async (anchors, currentAnchors) =>
      await resolveMovedDecisionAnchors({
        caseLawDb,
        decisionId: row.id,
        anchors,
        currentAnchors,
      }),
  };
};

type ResolveMovedDecisionAnchorsOptions = {
  caseLawDb: CaseLawPublicReadDb;
  decisionId: SafeId<"caseLawDecision">;
  anchors: readonly string[];
  currentAnchors: ReadonlySet<string>;
};

/** Held anchors a reparse moved, to the anchor holding their text now. */
const resolveMovedDecisionAnchors = async ({
  caseLawDb,
  decisionId,
  anchors,
  currentAnchors,
}: ResolveMovedDecisionAnchorsOptions): Promise<
  ReadonlyMap<string, string>
> => {
  const unknown = [
    ...new Set(anchors.filter((anchor) => !currentAnchors.has(anchor))),
  ].slice(0, DECISION_ANCHOR_REDIRECT_MAX_ANCHORS);
  if (unknown.length === 0) {
    return new Map();
  }
  const items = await withRedistributableSubject(
    caseLawDb,
    "search",
    { kind: "id", id: decisionId },
    async ({ id, tx }) =>
      await readDecisionAnchorRedirects(tx, {
        decisionId: id,
        anchors: unknown,
      }),
  );
  const moved = new Map<string, string>();
  // Null: the decision is gone or not public, so it has no redirect to read.
  if (items === null) {
    return moved;
  }
  for (const { anchor, redirect } of items) {
    const resolution = resolveDecisionAnchor({
      anchor,
      currentAnchors,
      redirect,
    });
    if (resolution.type === DECISION_ANCHOR_RESOLUTION.MOVED) {
      moved.set(anchor, resolution.anchorId);
    }
  }
  return moved;
};

const resolveStatute = async (
  documentId: string,
  legislationDb: LegislationPublicReadDb,
): Promise<AnnotationTargetAccess> => {
  const [version] = await legislationDb(
    async (tx) =>
      await tx
        .select({
          country: legislationDocuments.country,
          descriptor: legislationSources.descriptor,
          sourceUrl: legislationDocuments.sourceUrl,
          ...versionAstColumns(),
        })
        .from(legislationDocuments)
        .innerJoin(
          legislationSources,
          eq(legislationSources.id, legislationDocuments.sourceId),
        )
        .where(
          and(
            eq(
              legislationDocuments.id,
              brandPersistedLegislationDocumentId(documentId),
            ),
            publishedLegislationDocumentFor("search"),
          ),
        )
        .limit(1),
  );
  if (version === undefined) {
    return { status: "not_found" };
  }
  if (!allowsDerivedAi(version.descriptor)) {
    return { status: "withheld" };
  }
  const readStatuteBlocks = async () =>
    await readVersionBlocks({
      surface: "search",
      row: version,
      legislationDb,
      step: "readerAnnotations.statuteBlocks",
      purpose: "derived-ai",
    });
  return {
    status: "available",
    statute: { country: version.country, sourceUrl: version.sourceUrl },
    readBlocks: readStatuteBlocks,
    // The statute reader draws marks in its blocks' anchored text alone, so a
    // version without blocks holds no passage; an unreadable one is unknown.
    readTextPieces: async () => {
      const structure = await readStatuteBlocks();
      switch (structure.type) {
        case "blocks":
          return {
            type: "pieces",
            pieces: structure.blocks.flatMap(readerAnchorPiecesOf),
            blocks: structure.blocks,
          };
        case "no-blocks":
          return { type: "pieces", pieces: [], blocks: [] };
        case "unreadable":
          return structure;
        default:
          structure satisfies never;
          return panic("Unhandled version structure");
      }
    },
    // Statute anchors name provisions, which a reparse does not renumber.
    resolveHeldAnchors: NO_HELD_ANCHORS,
  };
};

export const resolveAnnotationTarget = async (
  { targetId, targetType }: AnnotationTarget,
  /** The public readers of both corpora; tests pass their own. */
  {
    caseLawDb = caseLawPublicReadDb,
    legislationDb = legislationPublicReadDb,
  }: {
    caseLawDb?: CaseLawPublicReadDb;
    legislationDb?: LegislationPublicReadDb;
  } = {},
): Promise<AnnotationTargetAccess> => {
  switch (targetType) {
    case "decision":
      return await resolveDecision(targetId, caseLawDb);
    case "statute":
      return await resolveStatute(targetId, legislationDb);
    default:
      targetType satisfies never;
      return panic(`Unhandled annotation target type: ${String(targetType)}`);
  }
};
