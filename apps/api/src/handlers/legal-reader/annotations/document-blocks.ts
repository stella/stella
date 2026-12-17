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
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";

import {
  caseLawSources,
  legislationDocuments,
  legislationSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { corpusStorageMode } from "@/api/env-base";
import { decisionAnnotationTextPieces } from "@/api/handlers/legal-reader/annotations/decision-text-pieces";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readDecisionAnalysisAst } from "@/api/lib/case-law/decision-analysis";
import { readDecisionAnchorRedirects } from "@/api/lib/case-law/decision-anchor-redirects";
import { publishedDecisionIs } from "@/api/lib/case-law/decision-id-read";
import {
  decisionTextAvailabilitySelection,
  decisionTextShown,
} from "@/api/lib/case-law/decision-text-availability";
import { decisionPayloadKey } from "@/api/lib/case-law/decision-versioned-payload";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import {
  decisionIdOf,
  openedThroughOf,
  savedAddressesOfDecision,
  withRedistributableSubject,
} from "@/api/lib/case-law/public-subject";
import type {
  SavedDecisionAddress,
  SavedDecisionAddresses,
} from "@/api/lib/case-law/saved-decision-addresses";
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
  | { type: "pieces"; pieces: readonly ReaderTextPiece[] }
  | { type: "unreadable" };

type AnnotationTargetAccess =
  | { status: "not_found" }
  | { status: "withheld" }
  | {
      status: "available";
      /**
       * The document the gate opened, whose blocks marks are placed on: for
       * an absorbed decision's id, the decision it went into.
       */
      targetId: string;
      /**
       * The absorbed row whose address opened the decision, and how its
       * anchors read there; null at the document's own address. A mark made
       * through it is stored under it (`storedMarkAddress`).
       */
      openedThrough: SavedDecisionAddress | null;
      /**
       * For a decision, the ids whose marks show on it (its own and the rows
       * absorbed into it), read in the gate's snapshot; null for a statute.
       */
      savedAddresses: SavedDecisionAddresses | null;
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

const resolveDecision = async (
  decisionId: string,
  caseLawDb: CaseLawPublicReadDb,
): Promise<AnnotationTargetAccess> => {
  const gated = await withRedistributableSubject(
    caseLawDb,
    "search",
    { kind: "id", id: brandPersistedCaseLawDecisionId(decisionId) },
    async ({ id, resolution, tx }) => {
      const [decisionRow] = await tx
        .select({
          astS3Key: publishedCaseLawDecisions.astS3Key,
          caseNumberType: publishedCaseLawDecisions.caseNumberType,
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
          source: {
            id: caseLawSources.id,
            descriptor: caseLawSources.descriptor,
          },
        })
        .from(publishedCaseLawDecisions)
        .leftJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(publishedDecisionIs(id))
        .limit(1);
      return decisionRow === undefined
        ? undefined
        : {
            row: decisionRow,
            savedAddresses: await savedAddressesOfDecision(tx, id),
            // The absorbed row the address named, and how an anchor into it
            // reads in the decision.
            openedThrough: openedThroughOf({ resolution }),
          };
    },
  );
  if (gated === null || gated === undefined) {
    return { status: "not_found" };
  }
  const { row, savedAddresses, openedThrough } = gated;
  const heldAnchorPrefix = openedThrough?.anchorPrefix ?? "";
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
  // The read route serves the plain text only where the AST has nothing to
  // show, and the reader then draws its paragraphs.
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
    targetId: row.id,
    openedThrough,
    savedAddresses,
    readBlocks: async () => {
      // No usable AST is a decision the reader shows as flat text: no blocks.
      // A mark lands only on text the reader shows, never on a hidden block.
      const ast = await readAst();
      const blocks = visibleDecisionBlocks(ast, row.caseNumberType);
      return blocks.length === 0
        ? { type: "no-blocks" }
        : { type: "blocks", blocks };
    },
    readTextPieces: async () => {
      const ast = await readAst();
      const fulltext = hasUsableAst(ast) ? null : await readFulltext();
      if (!hasUsableAst(ast) && fulltext === null) {
        return { type: "unreadable" };
      }
      return {
        type: "pieces",
        pieces: decisionAnnotationTextPieces({
          ast,
          caseNumberType: row.caseNumberType,
          fulltext,
          metadata: row.metadata,
        }),
      };
    },
    resolveHeldAnchors: async (anchors, currentAnchors) => {
      // The address named the absorbed row, so an anchor in the row's own
      // numbering names its block under the row's prefix here, as the
      // reader opens that address (`anchorAfterResolution`). Whatever is
      // still unknown may have moved.
      const prefixed = new Map(
        heldAnchorPrefix === ""
          ? []
          : anchors.flatMap((anchor) =>
              currentAnchors.has(`${heldAnchorPrefix}${anchor}`)
                ? [[anchor, `${heldAnchorPrefix}${anchor}`] as const]
                : [],
            ),
      );
      const moved = await resolveMovedDecisionAnchors({
        caseLawDb,
        decisionId: row.id,
        anchors: anchors.filter((anchor) => !prefixed.has(anchor)),
        currentAnchors,
      });
      return new Map([...moved, ...prefixed]);
    },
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
        decisionId: decisionIdOf(id),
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
): Promise<AnnotationTargetAccess> => {
  const [version] = await legislationPublicReadDb(
    async (tx) =>
      await tx
        .select({
          descriptor: legislationSources.descriptor,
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
      legislationDb: legislationPublicReadDb,
      step: "readerAnnotations.statuteBlocks",
      purpose: "derived-ai",
    });
  return {
    status: "available",
    targetId: documentId,
    openedThrough: null,
    savedAddresses: null,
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
          };
        case "no-blocks":
          return { type: "pieces", pieces: [] };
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
  /** The public case-law reader; tests pass their own. */
  { caseLawDb = caseLawPublicReadDb }: { caseLawDb?: CaseLawPublicReadDb } = {},
): Promise<AnnotationTargetAccess> => {
  switch (targetType) {
    case "decision":
      return await resolveDecision(targetId, caseLawDb);
    case "statute":
      return await resolveStatute(targetId);
    default:
      targetType satisfies never;
      return panic(`Unhandled annotation target type: ${String(targetType)}`);
  }
};
