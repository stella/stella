import { panic, Result } from "better-result";
import { randomUUIDv7 } from "bun";
import { and, eq } from "drizzle-orm";

import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract";
import type { ReaderAnnotationTargetType } from "@stll/api-contract/legal-reader-annotations";
import { PDF_OFFSET_VERSION } from "@stll/api-contract/pdf-page-lines";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { legalReaderAnnotations } from "@/api/db/schema";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { isUnavailableTextMarker } from "@/api/lib/case-law/withdrawn-copies";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";
import { storedAnnotationMatchesRequest } from "@/api/lib/legal-search/reader-annotations/create.logic";
import type { AnnotationReplayIdentity } from "@/api/lib/legal-search/reader-annotations/create.logic";
import { announceAnnotationChange } from "@/api/lib/legal-search/reader-annotations/realtime";
import {
  requireAnnotationColor,
  requireAnnotationStyle,
  requireAnnotationTargetType,
  requireAnnotationVisibility,
} from "@/api/lib/legal-search/reader-annotations/schema";
import type { CreateAnnotationRequest } from "@/api/lib/legal-search/reader-annotations/schema";
import { annotationAuditSubject } from "@/api/lib/legal-search/reader-annotations/target";
import type {
  AnnotationAuthorScope,
  AnnotationPlacement,
} from "@/api/lib/legal-search/reader-annotations/target";

/** What a replayed request is compared with: every row of the stored mark. */
const REPLAY_COLUMNS = {
  blockAnchorId: legalReaderAnnotations.blockAnchorId,
  body: legalReaderAnnotations.body,
  color: legalReaderAnnotations.color,
  endOffset: legalReaderAnnotations.endOffset,
  groupId: legalReaderAnnotations.groupId,
  id: legalReaderAnnotations.id,
  kind: legalReaderAnnotations.kind,
  quote: legalReaderAnnotations.quote,
  pdfOffsetVersion: legalReaderAnnotations.pdfOffsetVersion,
  quotePrefix: legalReaderAnnotations.quotePrefix,
  quoteSuffix: legalReaderAnnotations.quoteSuffix,
  startOffset: legalReaderAnnotations.startOffset,
  style: legalReaderAnnotations.style,
  targetId: legalReaderAnnotations.targetId,
  targetType: legalReaderAnnotations.targetType,
  visibility: legalReaderAnnotations.visibility,
} as const;

const REQUEST_ID_USED_MESSAGE = "Annotation request ID was already used";

type AnnotationRequestCaller = {
  body: Pick<CreateAnnotationRequest, "requestId">;
  scopedDb: ScopedDb;
  session: { activeOrganizationId: SafeId<"organization"> };
  user: { id: SafeId<"user"> };
};

/** A request ID is that of a new mark, or of one the caller made with it. */
const requireOwnRequestId = async ({
  body: { requestId },
  scopedDb,
  session,
  user,
}: AnnotationRequestCaller): Promise<Result<void, HandlerError>> => {
  if (requestId === undefined) {
    return Result.ok(undefined);
  }
  const [stored] = await scopedDb(
    async (tx) =>
      await tx
        .select({
          organizationId: legalReaderAnnotations.organizationId,
          userId: legalReaderAnnotations.userId,
        })
        .from(legalReaderAnnotations)
        .where(eq(legalReaderAnnotations.id, requestId))
        .limit(1),
  );
  return stored === undefined ||
    (stored.organizationId === session.activeOrganizationId &&
      stored.userId === user.id)
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 409,
          code: "annotation_request_id_used",
          message: REQUEST_ID_USED_MESSAGE,
        }),
      );
};

/** Runs before the receipt is looked up, for every create of a reader mark. */
export const authorizeReaderAnnotationReplay = authorizeOrganizationReplayWith(
  async (caller: AnnotationRequestCaller) => await requireOwnRequestId(caller),
);

const annotationVisibility = ({ visibility }: CreateAnnotationRequest) =>
  requireAnnotationVisibility(visibility ?? "private");

/**
 * The placement a request's target needs, so a matter target is only ever
 * written with the row its matter route read, and a public-law one with none.
 */
const PLACEMENT_BY_TARGET_TYPE = {
  decision: "public-law",
  statute: "public-law",
  "verification-claim": "verification-claim",
  "matter-document": "matter-document",
  "library-edition": "library-edition",
} as const satisfies Record<
  ReaderAnnotationTargetType,
  AnnotationPlacement["type"]
>;

/** The id the placement read, which the request's `targetId` must name. */
const placedTargetId = (placement: AnnotationPlacement): string | null => {
  switch (placement.type) {
    case "public-law": {
      return null;
    }
    case "verification-claim": {
      return placement.claimId;
    }
    case "matter-document": {
      return placement.fieldId;
    }
    case "library-edition": {
      return placement.editionId;
    }
    default: {
      placement satisfies never;
      return panic(`Unhandled annotation placement: ${String(placement)}`);
    }
  }
};

/** The placement columns one row of the mark carries, on the given block. */
const placementColumns = (
  placement: AnnotationPlacement,
  blockAnchorId: string,
) => {
  switch (placement.type) {
    case "public-law": {
      return {
        workspaceId: null,
        verificationRunId: null,
        verificationClaimId: null,
        entityId: null,
        pageTextSha256: null,
        libraryRevisionId: null,
        librarySectionId: null,
      };
    }
    case "verification-claim": {
      return {
        workspaceId: placement.workspaceId,
        verificationRunId: placement.runId,
        verificationClaimId: placement.claimId,
        entityId: null,
        pageTextSha256: null,
        libraryRevisionId: null,
        librarySectionId: null,
      };
    }
    case "matter-document": {
      return {
        workspaceId: placement.workspaceId,
        verificationRunId: null,
        verificationClaimId: null,
        entityId: placement.entityId,
        pdfOffsetVersion: placement.pdfOffsetVersion,
        pageTextSha256:
          placement.pageTextSha256ByAnchorId.get(blockAnchorId) ??
          panic("A placed document span has no page digest"),
        libraryRevisionId: null,
        librarySectionId: null,
      };
    }
    case "library-edition": {
      return {
        workspaceId: null,
        verificationRunId: null,
        verificationClaimId: null,
        entityId: null,
        pageTextSha256: null,
        libraryRevisionId: placement.revisionId,
        librarySectionId: placement.sectionId,
      };
    }
    default: {
      placement satisfies never;
      return panic(`Unhandled annotation placement: ${String(placement)}`);
    }
  }
};

const requireStorableSpans = ({
  spans,
  targetType,
}: CreateAnnotationRequest): Result<void, HandlerError<400 | 422>> => {
  if (spans.some((span) => span.endOffset <= span.startOffset)) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: API_VALIDATION_ERROR_CODE,
        message: "An annotation must cover at least one character",
      }),
    );
  }
  // Undoing a removal sends back the quote the list showed. Stored, a stand-in
  // would replace the words for good.
  if (
    targetType === "decision" &&
    spans.some(({ quote, quotePrefix, quoteSuffix }) =>
      [quote, quotePrefix, quoteSuffix].some(isUnavailableTextMarker),
    )
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: API_VALIDATION_ERROR_CODE,
        message:
          "The quoted text was not available when this mark was read. Reload the decision and mark the passage again.",
      }),
    );
  }
  return Result.ok(undefined);
};

/**
 * Leaves a highlight or a comment on a passage of a decision, a statute or
 * matter content. A passage over several paragraphs (or pages) becomes one
 * row per paragraph under one group, so it reads, changes and disappears as
 * one mark. Private unless the reader says otherwise; the author and
 * organization come from the session, never from the request.
 */
type CreateReaderAnnotationProps = AnnotationAuthorScope & {
  body: CreateAnnotationRequest;
  /** What a request replayed under the same `requestId` must match. */
  replayIdentity: AnnotationReplayIdentity;
  /** Where the mark lands: the matter row a matter target's route read. */
  placement: AnnotationPlacement;
};

export const createReaderAnnotationHandler = async function* ({
  body,
  organizationId,
  placement,
  recordAuditEvent,
  replayIdentity,
  safeDb,
  userId,
}: CreateReaderAnnotationProps) {
  const targetType = requireAnnotationTargetType(body.targetType);
  const placedId = placedTargetId(placement);
  if (
    PLACEMENT_BY_TARGET_TYPE[targetType] !== placement.type ||
    (placedId !== null && placedId !== body.targetId)
  ) {
    return panic("A matter mark must name the row its matter route read");
  }
  yield* requireStorableSpans(body);

  const targetId = body.targetId;
  const groupId =
    body.spans.length > 1 ? (body.requestId ?? randomUUIDv7()) : null;
  const visibility = annotationVisibility(body);
  const annotationIds = body.spans.map((_, index) =>
    index === 0 && body.requestId !== undefined
      ? body.requestId
      : createSafeId<"legalReaderAnnotation">(),
  );
  const mutation = yield* Result.await(
    safeDb(async (tx) => {
      const firstAnnotationId =
        annotationIds.at(0) ??
        panic("A validated annotation request has no spans");
      await withAggregateLock({
        aggregate: "readerAnnotation",
        id: { id: firstAnnotationId, organizationId, userId },
        tx,
      });
      const values = body.spans.map((span, index) => ({
        id:
          annotationIds.at(index) ??
          panic("An annotation span is missing its generated ID"),
        organizationId,
        userId,
        targetType,
        targetId,
        ...placementColumns(placement, span.blockAnchorId),
        groupId,
        kind: body.kind,
        visibility,
        color:
          body.kind === "highlight" ? requireAnnotationColor(body.color) : null,
        style:
          body.kind === "highlight" ? requireAnnotationStyle(body.style) : null,
        // A comment's words belong to the passage once, on its first
        // paragraph; the other rows only mark where it continues.
        body: body.kind === "comment" && index === 0 ? body.body : null,
        blockAnchorId: span.blockAnchorId,
        startOffset: span.startOffset,
        endOffset: span.endOffset,
        quote: span.quote,
        quotePrefix: span.quotePrefix,
        quoteSuffix: span.quoteSuffix,
      }));
      const firstValue = values.at(0);
      if (firstValue === undefined) {
        return panic("A validated annotation request has no spans");
      }

      let mutatedRows: { id: typeof firstValue.id }[];
      if (body.requestId === undefined) {
        mutatedRows = await tx
          .insert(legalReaderAnnotations)
          .values(values)
          .returning({ id: legalReaderAnnotations.id });
      } else {
        const insertedFirst = await tx
          .insert(legalReaderAnnotations)
          .values(firstValue)
          .onConflictDoNothing({ target: legalReaderAnnotations.id })
          .returning({ id: legalReaderAnnotations.id });
        if (insertedFirst.length === 0) {
          const firstExisting = await tx
            .select({
              groupId: legalReaderAnnotations.groupId,
            })
            .from(legalReaderAnnotations)
            .where(
              and(
                eq(legalReaderAnnotations.organizationId, organizationId),
                eq(legalReaderAnnotations.userId, userId),
                eq(legalReaderAnnotations.id, body.requestId),
              ),
            )
            .limit(1);
          const existingGroupId = firstExisting.at(0)?.groupId;
          if (existingGroupId === undefined) {
            return { status: "conflict" } as const;
          }
          const existingRows = await tx
            .select(REPLAY_COLUMNS)
            .from(legalReaderAnnotations)
            .where(
              and(
                eq(legalReaderAnnotations.organizationId, organizationId),
                eq(legalReaderAnnotations.userId, userId),
                existingGroupId === null
                  ? eq(legalReaderAnnotations.id, body.requestId)
                  : eq(legalReaderAnnotations.groupId, existingGroupId),
              ),
            );
          if (
            (placement.type === "matter-document" &&
              existingRows.some(
                (row) =>
                  (row.pdfOffsetVersion ?? PDF_OFFSET_VERSION) !==
                  placement.pdfOffsetVersion,
              )) ||
            !storedAnnotationMatchesRequest({
              body,
              identity: replayIdentity,
              rows: existingRows,
            })
          ) {
            return { status: "conflict" } as const;
          }
          return {
            groupId: existingGroupId,
            rows: existingRows.map((row) => ({ id: row.id })),
            status: "replayed",
          } as const;
        }
        const remainingValues = values.slice(1);
        const insertedRemaining =
          remainingValues.length === 0
            ? []
            : await tx
                .insert(legalReaderAnnotations)
                .values(remainingValues)
                .returning({ id: legalReaderAnnotations.id });
        mutatedRows = [...insertedFirst, ...insertedRemaining];
      }
      const first = mutatedRows.at(0);
      if (first !== undefined) {
        announceAnnotationChange({
          visibilities: [visibility],
          workspaceId: firstValue.workspaceId,
        });
        const subject = annotationAuditSubject({
          annotationId: first.id,
          ...placementColumns(placement, firstValue.blockAnchorId),
          targetId,
          targetType,
        });
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: subject.resourceType,
          resourceId: subject.resourceId,
          ...(subject.workspaceId === undefined
            ? {}
            : { workspaceId: subject.workspaceId }),
          metadata: {
            ...subject.metadata,
            targetId,
            targetType,
            kind: body.kind,
            spanCount: body.spans.length,
            visibility,
          },
        });
      }
      return { groupId, rows: mutatedRows, status: "created" } as const;
    }),
  );

  if (mutation.status === "conflict") {
    return Result.err(
      new HandlerError({ status: 409, message: REQUEST_ID_USED_MESSAGE }),
    );
  }

  const first =
    mutation.rows.at(0) ?? panic("An annotation mutation returned no rows");

  return Result.ok({
    groupId: mutation.groupId,
    id: first.id,
    ids: mutation.rows.map((row) => row.id),
  });
};
