import { panic } from "better-result";

import type {
  ReaderAnnotationTargetType,
  ReaderDocumentTargetType,
} from "@stll/api-contract/legal-reader-annotations";
import type { PdfOffsetVersion } from "@stll/api-contract/pdf-page-lines";

import type { SafeDb } from "@/api/db/safe-db-types";
import { legalReaderAnnotations } from "@/api/db/schema";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type {
  AuditRecorder,
  UnnamedOperationAuditResourceType,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { requireAnnotationTargetType } from "@/api/lib/legal-search/reader-annotations/schema";

/**
 * Who a mark belongs to, from the session and never from the request: the
 * HTTP routes and the agent tools pass the same scope to the same handlers.
 */
export type AnnotationAuthorScope = {
  readCopies?: typeof readWithdrawnCopyProjection | undefined;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  userId: SafeId<"user">;
};

/**
 * The claim a verification comment sits on, from the matter route's
 * authorized context and the claim row it read, never from a request alone.
 */
export type VerificationClaimRef = {
  claimId: SafeId<"legalListClaim">;
  runId: SafeId<"legalListVerificationRun">;
  workspaceId: SafeId<"workspace">;
};

/**
 * The file a matter document's mark sits on: the file field of one version of
 * the document, from the document route's authorized context and the field
 * row it read, never from a request alone.
 */
export type MatterDocumentRef = {
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  workspaceId: SafeId<"workspace">;
};

/**
 * One library section shard of a parsed edition, already verified to belong to
 * the caller's organization by the library route.
 */
export type LibrarySectionRef = {
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  sectionId: SafeId<"librarySection">;
};

/**
 * Where a new mark lands beyond what its request names: nothing more on a
 * public-law document; on matter content, the row its matter route read
 * under the caller's scope, and for a document the digest of each marked
 * page's text, by the page's block anchor; on a library edition, the verified
 * edition, revision, and section shard.
 */
export type AnnotationPlacement =
  | { type: "public-law" }
  | ({ type: "verification-claim" } & VerificationClaimRef)
  | ({
      type: "matter-document";
      pdfOffsetVersion: PdfOffsetVersion;
      pageTextSha256ByAnchorId: ReadonlyMap<string, string>;
    } & MatterDocumentRef)
  | ({ type: "library-edition" } & LibrarySectionRef);

export const PUBLIC_LAW_ANNOTATION_PLACEMENT = {
  type: "public-law",
} as const satisfies AnnotationPlacement;

/**
 * Which marks an operation by annotation id may reach. The public-law routes
 * and the agent tools reach only document marks; a claim's comment is
 * changed through its matter's route, which carries the matter and the
 * verification feature gate, a matter document's mark through the document's
 * route, and a library edition's mark through the library edition's route.
 */
export type AnnotationReach =
  | { type: "document" }
  | { type: "verification-claim"; workspaceId: SafeId<"workspace"> }
  | {
      type: "matter-document";
      entityId: SafeId<"entity">;
      workspaceId: SafeId<"workspace">;
    }
  | {
      type: "library-edition";
      editionId: SafeId<"libraryEdition">;
    };

export const DOCUMENT_ANNOTATION_REACH = {
  type: "document",
} as const satisfies AnnotationReach;

/**
 * The trail names the thing a reader acted on, which is a note on a decision
 * or a note on a statute; the storage they share is not what an auditor reads
 * the log by. Total over the corpora, so a third one cannot be filed under a
 * name that predates it.
 */
const AUDIT_RESOURCE_TYPE_BY_DOCUMENT = {
  decision: AUDIT_RESOURCE_TYPE.CASE_LAW_DECISION_ANNOTATION,
  statute: AUDIT_RESOURCE_TYPE.STATUTE_ANNOTATION,
} as const satisfies Record<
  ReaderDocumentTargetType,
  UnnamedOperationAuditResourceType
>;

type AnnotationAuditSubject = {
  metadata: Record<string, string>;
  resourceId: string;
  resourceType: UnnamedOperationAuditResourceType;
  workspaceId?: SafeId<"workspace">;
};

/** The stored columns that say what a mark sits on. */
export type AnnotationTargetRow = {
  entityId: SafeId<"entity"> | null;
  libraryRevisionId: SafeId<"libraryRevision"> | null;
  librarySectionId: SafeId<"librarySection"> | null;
  targetId: string;
  targetType: ReaderAnnotationTargetType;
  verificationClaimId: string | null;
  verificationRunId: string | null;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Where a change to a mark is filed. A document mark is its own resource; a
 * claim's comment is filed under the verification it belongs to, beside the
 * reviewer actions on the same claim, with the comment and claim named in the
 * metadata and never the comment's words. A matter document's mark is its own
 * resource in its matter, naming the document and the file it sits on and
 * never the quoted words or the comment. A library edition mark is filed under
 * the edition resource, naming annotation, revision, and section ids without
 * quoted text or comment body.
 */
export const annotationAuditSubject = ({
  annotationId,
  entityId,
  libraryRevisionId,
  librarySectionId,
  targetId,
  targetType,
  verificationClaimId,
  verificationRunId,
  workspaceId,
}: AnnotationTargetRow & { annotationId: string }): AnnotationAuditSubject => {
  switch (targetType) {
    case "decision":
    case "statute": {
      return {
        metadata: {},
        resourceId: annotationId,
        resourceType: AUDIT_RESOURCE_TYPE_BY_DOCUMENT[targetType],
      };
    }
    case "verification-claim": {
      if (
        verificationClaimId === null ||
        verificationRunId === null ||
        workspaceId === null
      ) {
        return panic("A claim comment row lacks its matter, run or claim");
      }
      return {
        metadata: { annotationId, claimId: verificationClaimId },
        resourceId: verificationRunId,
        resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
        workspaceId,
      };
    }
    case "matter-document": {
      if (entityId === null || workspaceId === null) {
        return panic("A matter document mark lacks its matter or document");
      }
      return {
        metadata: { entityId, fieldId: targetId },
        resourceId: annotationId,
        resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_ANNOTATION,
        workspaceId,
      };
    }
    case "library-edition": {
      if (libraryRevisionId === null || librarySectionId === null) {
        return panic("A library edition mark lacks its revision or section");
      }
      return {
        metadata: { annotationId, libraryRevisionId, librarySectionId },
        resourceId: targetId,
        resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
      };
    }
    default: {
      targetType satisfies never;
      return panic(`Unhandled annotation target: ${String(targetType)}`);
    }
  }
};

/** The columns a change to stored marks returns, to file its audit entry by
 *  and to tell who sees the mark. */
export const ANNOTATION_TARGET_RETURNING = {
  id: legalReaderAnnotations.id,
  entityId: legalReaderAnnotations.entityId,
  libraryRevisionId: legalReaderAnnotations.libraryRevisionId,
  librarySectionId: legalReaderAnnotations.librarySectionId,
  targetId: legalReaderAnnotations.targetId,
  targetType: legalReaderAnnotations.targetType,
  verificationClaimId: legalReaderAnnotations.verificationClaimId,
  verificationRunId: legalReaderAnnotations.verificationRunId,
  visibility: legalReaderAnnotations.visibility,
  workspaceId: legalReaderAnnotations.workspaceId,
} as const;

type ReturnedAnnotationTarget = Omit<AnnotationTargetRow, "targetType"> & {
  targetType: string;
};

/** Where a change to a stored mark is filed, from the row it returned. */
export const returnedAnnotationAuditSubject = (
  annotationId: string,
  row: ReturnedAnnotationTarget,
): AnnotationAuditSubject =>
  annotationAuditSubject({
    annotationId,
    entityId: row.entityId,
    libraryRevisionId: row.libraryRevisionId,
    librarySectionId: row.librarySectionId,
    targetId: row.targetId,
    targetType: requireAnnotationTargetType(row.targetType),
    verificationClaimId: row.verificationClaimId,
    verificationRunId: row.verificationRunId,
    workspaceId: row.workspaceId,
  });
