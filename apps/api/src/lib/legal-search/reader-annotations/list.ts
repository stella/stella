import { panic, Result } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { READER_ANNOTATION_MAX_SPANS } from "@stll/api-contract/legal-reader-annotations";
import type { ReaderAnnotationTargetType } from "@stll/api-contract/legal-reader-annotations";
import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { member, user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import { legalReaderAnnotations, librarySections } from "@/api/db/schema";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import {
  paginationCursorSchema,
  paginationLimitSchema,
  uuidSchema,
} from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { pageLengthKeepingMarksWhole } from "@/api/lib/legal-search/reader-annotations/page.logic";
import {
  annotationTargetTypeSchema,
  requireAnnotationTargetType,
} from "@/api/lib/legal-search/reader-annotations/schema";
import type {
  AnnotationAuthorScope,
  LibrarySectionRef,
  VerificationClaimRef,
} from "@/api/lib/legal-search/reader-annotations/target";
import {
  libraryAnnotationSections,
  libraryMarkOrigin,
  type LibraryMarkPlacement,
  placeInheritedLibraryMarks,
} from "@/api/lib/library/annotation-continuity";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedLegalReaderAnnotationId } from "@/api/lib/safe-id-boundaries";

export const listAnnotationsQuerySchema = v.object({
  targetType: annotationTargetTypeSchema,
  targetId: uuidSchema,
  cursor: v.optional(paginationCursorSchema()),
  limit: v.optional(
    numberFromString(
      paginationLimitSchema(LIMITS.readerAnnotationsPageSizeMax),
    ),
  ),
});

const PLACED = { status: "placed" } as const satisfies LibraryMarkPlacement;

const annotationCursor = createTimestampIdCursorCodec({
  column: legalReaderAnnotations.createdAt,
  brandId: brandPersistedLegalReaderAnnotationId,
});

/**
 * The columns of the mark itself that the reader receives. The author's name
 * and picture come from the membership join and the cursor from the codec, so
 * they are added at the query; this is the table's own share, and the guards
 * below are what force a new column on the table to be decided about.
 */
const ANNOTATION_PROJECTION = {
  id: legalReaderAnnotations.id,
  groupId: legalReaderAnnotations.groupId,
  kind: legalReaderAnnotations.kind,
  visibility: legalReaderAnnotations.visibility,
  color: legalReaderAnnotations.color,
  style: legalReaderAnnotations.style,
  blockAnchorId: legalReaderAnnotations.blockAnchorId,
  startOffset: legalReaderAnnotations.startOffset,
  endOffset: legalReaderAnnotations.endOffset,
  quote: legalReaderAnnotations.quote,
  quotePrefix: legalReaderAnnotations.quotePrefix,
  quoteSuffix: legalReaderAnnotations.quoteSuffix,
  body: legalReaderAnnotations.body,
  createdAt: legalReaderAnnotations.createdAt,
  updatedAt: legalReaderAnnotations.updatedAt,
} as const;

type AnnotationRow = typeof legalReaderAnnotations.$inferSelect;

const UNPROJECTED_ANNOTATION_COLUMNS = [
  // The caller's own organization: the predicate and the row policy both
  // pin it, so the reader learns nothing from it coming back.
  "organizationId",
  // Sent as `authorId`, beside the name the membership join resolves.
  "userId",
  // The document the caller named in the query; echoing it repeats the ask.
  "targetId",
  "targetType",
  // A claim comment's matter, run and claim: the caller named the claim.
  "workspaceId",
  "verificationRunId",
  "verificationClaimId",
  // A matter document's mark is listed by the document's own route
  // (`matter-document-list.ts`), never here.
  "entityId",
  "pageTextSha256",
  "pdfOffsetVersion",
  // A library section's marks are queried through the section route, which
  // already names the edition, revision, and section.
  "libraryRevisionId",
  "librarySectionId",
] as const satisfies readonly (keyof AnnotationRow)[];

type MissingProjectedAnnotationColumn = UnprojectedColumns<
  AnnotationRow,
  typeof ANNOTATION_PROJECTION,
  (typeof UNPROJECTED_ANNOTATION_COLUMNS)[number]
>;
type UnexpectedProjectedAnnotationColumn = UnbackedProjectionKeys<
  AnnotationRow,
  typeof ANNOTATION_PROJECTION,
  (typeof UNPROJECTED_ANNOTATION_COLUMNS)[number]
>;

true satisfies MissingProjectedAnnotationColumn extends never ? true : never;
true satisfies UnexpectedProjectedAnnotationColumn extends never ? true : never;

/**
 * Every annotation on one document the caller may see: their own, and what
 * colleagues shared. Row-level security draws that line; the query only
 * names the document. The author is read through the organization's
 * membership, so a name is only ever shown for a colleague. Oldest first,
 * so the margin reads in the order the notes were made.
 */
type ReadAnnotationPageProps = Omit<
  AnnotationAuthorScope,
  "recordAuditEvent"
> & {
  query: Omit<
    v.InferOutput<typeof listAnnotationsQuerySchema>,
    "targetType"
  > & {
    /** A matter document's marks span the document's versions, so they are
     *  listed by `listMatterDocumentAnnotations` instead. */
    targetType: Exclude<ReaderAnnotationTargetType, "matter-document">;
  };
  /**
   * The claim a `verification-claim` listing reads, from the matter route's
   * authorized context; absent for every other target.
   */
  verificationClaim?: VerificationClaimRef;
  /**
   * The library section a `library-edition` listing reads, from the library
   * route's authorized context; absent for every other target.
   */
  librarySection?: LibrarySectionRef;
};

const readAnnotationPage = async function* ({
  librarySection,
  organizationId,
  query,
  safeDb,
  readCopies = readWithdrawnCopyProjection,
  userId,
  verificationClaim,
}: ReadAnnotationPageProps) {
  const targetType = requireAnnotationTargetType(query.targetType);
  if (
    (targetType === "verification-claim") !==
      (verificationClaim !== undefined) ||
    (verificationClaim !== undefined &&
      verificationClaim.claimId !== query.targetId)
  ) {
    return panic("A claim listing must name the claim its matter route read");
  }
  if (
    (targetType === "library-edition") !== (librarySection !== undefined) ||
    (librarySection !== undefined &&
      librarySection.editionId !== query.targetId)
  ) {
    return panic(
      "A library listing must name the edition its library route read",
    );
  }
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.readerAnnotationsPageSizeDefault,
  );
  const conditions = [
    eq(legalReaderAnnotations.organizationId, organizationId),
    eq(legalReaderAnnotations.targetType, targetType),
    eq(legalReaderAnnotations.targetId, query.targetId),
  ];
  if (verificationClaim !== undefined) {
    conditions.push(
      eq(legalReaderAnnotations.workspaceId, verificationClaim.workspaceId),
      eq(legalReaderAnnotations.verificationRunId, verificationClaim.runId),
    );
  }
  if (query.cursor) {
    const cursor = annotationCursor.decode(query.cursor);
    if (!cursor) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          message: "Invalid cursor",
        }),
      );
    }
    const cursorCondition = annotationCursor.keysetAfter({
      cursor,
      direction: "ascending",
      idColumn: legalReaderAnnotations.id,
    });
    if (cursorCondition) {
      conditions.push(cursorCondition);
    }
  }

  const { page: annotationPage, blocks } = yield* Result.await(
    safeDb(async (tx) => {
      const rows = await tx
        .select({
          ...ANNOTATION_PROJECTION,
          origin: librarySection
            ? libraryMarkOrigin(tx, organizationId, librarySection)
            : sql<"same_reading">`'same_reading'`,
          authorId: legalReaderAnnotations.userId,
          authorName: user.name,
          authorImage: user.image,
          mine: sql<boolean>`${legalReaderAnnotations.userId} = ${userId}`,
          createdAtCursor: annotationCursor.cursorValue.as("created_at_cursor"),
        })
        .from(legalReaderAnnotations)
        .innerJoin(
          member,
          and(
            eq(member.userId, legalReaderAnnotations.userId),
            eq(member.organizationId, organizationId),
          ),
        )
        .innerJoin(user, eq(user.id, member.userId))
        .where(
          allOf([
            ...conditions,
            librarySection
              ? libraryAnnotationSections(tx, organizationId, librarySection)
              : undefined,
          ]),
        )
        .orderBy(
          asc(legalReaderAnnotations.createdAt),
          asc(legalReaderAnnotations.id),
        )
        // Room to finish the last mark on the page: a mark's rows are
        // contiguous in this order and number at most the span cap.
        .limit(limit + READER_ANNOTATION_MAX_SPANS);
      const page = createCursorPage({
        rows,
        limit: pageLengthKeepingMarksWhole(rows, limit),
        cursorForItem: (item) =>
          annotationCursor.encode(item.createdAtCursor, item.id),
      });

      if (
        !librarySection ||
        !page.items.some(({ origin }) => origin !== "same_reading")
      ) {
        return { page, blocks: null };
      }
      const [section] = await tx
        .select({ blocks: librarySections.blocks })
        .from(librarySections)
        .where(
          and(
            eq(librarySections.organizationId, organizationId),
            eq(librarySections.editionId, librarySection.editionId),
            eq(librarySections.revisionId, librarySection.revisionId),
            eq(librarySections.id, librarySection.sectionId),
          ),
        )
        .limit(1);
      return { page, blocks: section?.blocks };
    }),
  );

  if (blocks === undefined) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: LIBRARY_SECTION_NOT_FOUND_CODE,
        message: "Library section not found",
      }),
    );
  }
  const items = blocks
    ? placeInheritedLibraryMarks(annotationPage.items, blocks)
    : annotationPage.items.map((item) => ({ ...item, placement: PLACED }));

  const projection = yield* Result.await(
    Result.tryPromise(async () =>
      readCopies({
        values: [],
        decisionIds: targetType === "decision" ? [query.targetId] : [],
      }),
    ),
  );
  return Result.ok({
    ...annotationPage,
    limit,
    wordsUnavailable: targetType === "decision" && projection.statusUnread,
    items: items.map(
      ({ createdAtCursor: _, origin: _origin, placement, ...item }) => ({
        annotation: projection.annotation(
          item,
          targetType === "decision" ? query.targetId : null,
        ),
        placement,
      }),
    ),
  });
};

/** A document's marks at their stored positions. */
export const listReaderAnnotationsHandler = async function* (
  props: Omit<ReadAnnotationPageProps, "librarySection">,
) {
  const page = yield* readAnnotationPage(props);
  if (page.status === "error") {
    return page;
  }
  const { items, wordsUnavailable, ...rest } = page.value;
  if (wordsUnavailable) {
    return panic("A listing without its marks' words must name them apart");
  }
  return Result.ok({
    ...rest,
    items: items.map(({ annotation }) => annotation),
  });
};

/**
 * The marks the reader draws. While the words of a decision cannot be shown,
 * its marks come apart from `items` and without any words: a mark is placed by
 * its words, so a client that does not know `unavailableItems` shows none of
 * them instead of reporting them as no longer in the text.
 */
export const listReaderMarksHandler = async function* (
  props: Omit<ReadAnnotationPageProps, "librarySection" | "verificationClaim">,
) {
  const page = yield* readAnnotationPage(props);
  if (page.status === "error") {
    return page;
  }
  const { items, wordsUnavailable, ...rest } = page.value;
  const marks = items.map(({ annotation }) => annotation);
  return Result.ok({
    ...rest,
    items: wordsUnavailable ? [] : marks,
    unavailableItems: wordsUnavailable
      ? marks.map(
          ({
            quote: _quote,
            quotePrefix: _prefix,
            quoteSuffix: _suffix,
            ...mark
          }) => mark,
        )
      : [],
  });
};

/**
 * A library section's marks, those made on earlier readings of the book among
 * them. Each says whether it has a place in the text the section has now; one
 * without keeps the position it was stored with, which names nothing here.
 */
export const listLibrarySectionAnnotationsHandler = async function* (
  props: Omit<ReadAnnotationPageProps, "verificationClaim"> & {
    librarySection: LibrarySectionRef;
  },
) {
  const page = yield* readAnnotationPage(props);
  if (page.status === "error") {
    return page;
  }
  const { items, wordsUnavailable: _none, ...rest } = page.value;
  return Result.ok({
    ...rest,
    items: items.map(({ annotation, placement }) => ({
      ...annotation,
      placement,
    })),
  });
};
