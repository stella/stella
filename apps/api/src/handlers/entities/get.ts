import { Result } from "better-result";
import { sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  documentProcessingRuns as runs,
  fields,
  unsavedDocumentCopies,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { encodeCitationCursor } from "@/api/handlers/entities/citations/list";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { attachDocumentCitationLinks } from "@/api/lib/document-citations/read-links";
import {
  CITATION_PREVIEW_LIMIT,
  extractionWithCitationPreview,
  findFieldOfFile,
  resolveCurrentExtractionFileField,
  resolveCurrentFileSourceField,
  resolveDesignatedExtractionFileField,
  selectCurrentExtractedContent,
} from "@/api/lib/document-content-provenance";
import { pendingTextReading } from "@/api/lib/document-understanding/text-reading";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { readEntityRepairOutlook } from "@/api/lib/search/projection-repair-queue";
import {
  unreadPagesOf,
  type UnreadPagesRow,
} from "@/api/lib/search/unread-pages";

const readEntityByIdParamsSchema = workspaceParams({
  entityId: resourceIdSchema("entity", { description: "Document entity ID" }),
});

type ReadEntityByIdHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  includeCitations?: boolean;
  copyAuthor?: SafeId<"user">;
};

// The designated source can be a guess while waiting, or a legacy
// extraction without provenance. Neither proves this file has text.
const fileTextState = (
  extractionFileField: {
    id: SafeId<"field">;
    content: FieldContent | null;
  } | null,
  currentExtracted:
    | (UnreadPagesRow & { sourceFieldId: string | null; charCount: number })
    | null,
  pendingFieldId: SafeId<"field"> | null,
) => {
  if (
    extractionFileField?.content?.type === "file" &&
    !extractionFileField.content.encrypted &&
    currentExtracted?.sourceFieldId === extractionFileField.id &&
    currentExtracted.charCount > 0
  ) {
    const fieldId = extractionFileField.id;
    const unreadPages = unreadPagesOf(currentExtracted);
    return unreadPages.length > 0
      ? { fieldId, status: "partial" as const, unreadPages }
      : { fieldId, status: "ready" as const };
  }
  return pendingFieldId
    ? { fieldId: pendingFieldId, status: "pending" as const }
    : null;
};

export const readEntityByIdHandler = async function* ({
  safeDb,
  workspaceId,
  entityId,
  includeCitations = true,
  copyAuthor,
}: ReadEntityByIdHandlerProps) {
  // Read the entity, its current version, and that version's fields in ONE
  // query via the `currentVersion` relation. Reading currentVersionId here and
  // its fields in a separate query keyed by that value left a TOCTOU window: a
  // concurrent version delete promotes currentVersionId to the next live
  // version and tombstones the old one, so a fields read keyed by the
  // now-stale value could surface the withdrawn version's content. The relation
  // read is atomic, and currentVersionId is an invariant-live version (delete
  // promotes it off any withdrawn row), so this can only ever return live
  // content.
  const read = yield* Result.await(
    safeDb(async (tx) => {
      const entity = await tx.query.entities.findFirst({
        where: {
          id: { eq: entityId },
          workspaceId: {
            eq: workspaceId,
          },
        },
        // Probe the workspace, document and author index in the existing read.
        // The separate, author-scoped list is needed only for a positive answer.
        extras: {
          hasUnsavedCopies: () =>
            copyAuthor === undefined
              ? sql<boolean>`false`
              : sql<boolean>`exists (
              select 1 from ${unsavedDocumentCopies}
              where ${unsavedDocumentCopies.workspaceId} = ${workspaceId}
                and ${unsavedDocumentCopies.entityId} = ${entityId}
                and ${unsavedDocumentCopies.createdBy} = ${copyAuthor}
            )`,
        },
        columns: {
          kind: true,
          name: true,
        },
        with: {
          ...extractionWithCitationPreview,
          currentVersion: {
            extras: {
              pendingTextFieldId: (version) => sql<SafeId<"field"> | null>`(
                select ${runs.fieldId} from ${runs}
                join ${fields} on ${fields.id} = ${runs.fieldId}
                where ${runs.workspaceId} = ${workspaceId}
                  and ${runs.entityId} = ${entityId}
                  and ${runs.entityVersionId} = ${version.id}
                  and ${fields.entityVersionId} = ${version.id}
                  and ${fields.workspaceId} = ${workspaceId}
                  and ${fields.content}->>'type' = 'file'
                  and ${fields.content}->>'encrypted' = 'false'
                  and ${fields.content}->>'id' = ${runs.sourceFileId}::text
                  and ${fields.content}->>'sha256Hex' = ${runs.sourceSha256Hex}
                  and ${pendingTextReading()}
                order by ${runs.createdAt} desc, ${runs.id} desc limit 1
              )`,
            },
            columns: {
              createdAt: true,
              id: true,
              stamp: true,
              emailFilingRefusal: true,
              versionNumber: true,
            },
            with: {
              // Fields of one entity version: at most one row per property
              // (fields_property_id_entity_version_id_key), so this is
              // structurally bounded by properties-per-workspace; `limit`
              // pins that same bound explicitly for the lint rule below.
              // `id` is a Bun.randomUUIDv7() primary key (time-ordered), so
              // ordering by it gives a stable field-creation order.
              fields: {
                columns: { id: true, propertyId: true, content: true },
                orderBy: { id: "asc" },
                limit: LIMITS.propertiesCount,
              },
            },
          },
          // Include tombstones so a rollback cannot make withdrawn legacy
          // extraction appear current again. This remains bounded to one row.
          versions: {
            columns: { id: true },
            orderBy: { versionNumber: "desc", id: "desc" },
            limit: 1,
          },
        },
      });
      const pendingExtractionRun =
        entity?.currentVersion && entity.extractedContent === null
          ? await tx.query.documentProcessingRuns.findFirst({
              where: {
                entityId: { eq: entityId },
                entityVersionId: { eq: entity.currentVersion.id },
                kind: { eq: "native-extraction" },
                status: { in: ["queued", "running", "failed"] },
                workspaceId: { eq: workspaceId },
              },
              columns: { fieldId: true },
              orderBy: { createdAt: "desc", id: "desc" },
            })
          : null;
      const citationsRetry =
        entity?.extractedContent?.citationsOutcome === "failed"
          ? await readEntityRepairOutlook(tx, entityId)
          : undefined;
      return { citationsRetry, entity, pendingExtractionRun };
    }),
  );
  const { citationsRetry, entity, pendingExtractionRun } = read;

  if (!entity) {
    return Result.err(
      new HandlerError({ status: 404, message: "Entity not found" }),
    );
  }

  if (!entity.currentVersion) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Entity has no current version",
      }),
    );
  }

  const currentExtracted = selectCurrentExtractedContent({
    extracted: entity.extractedContent,
    allowLegacy: entity.versions.at(0)?.id === entity.currentVersion.id,
    currentVersionCreatedAt: entity.currentVersion.createdAt,
    currentVersionId: entity.currentVersion.id,
    fields: entity.currentVersion.fields,
  });
  const extractionFileField =
    entity.extractedContent === null
      ? resolveDesignatedExtractionFileField({
          currentVersionId: entity.currentVersion.id,
          extracted: null,
          fields: entity.currentVersion.fields,
          pendingSourceFieldId: pendingExtractionRun?.fieldId,
        })
      : resolveCurrentExtractionFileField({
          currentVersionId: entity.currentVersion.id,
          extracted: currentExtracted,
          fields: entity.currentVersion.fields,
        });
  const processingFileField = resolveCurrentFileSourceField({
    currentVersionId: entity.currentVersion.id,
    extracted: entity.extractedContent,
    fields: entity.currentVersion.fields,
  });

  // The relation joins on the precise extraction timestamp. Legacy
  // projections also need the rollback and current-version checks above.
  const versionId = entity.currentVersion.id;
  const rawCitations = includeCitations
    ? arrayOrEmpty(currentExtracted?.citations).filter(
        (citation) => citation.entityVersionId === versionId,
      )
    : [];
  const citationPage = createCursorPage({
    rows: rawCitations,
    limit: CITATION_PREVIEW_LIMIT,
    cursorForItem: (citation) =>
      encodeCitationCursor({
        entityVersionId: versionId,
        extractedAtToken: currentExtracted?.extractedAtToken ?? "",
        ordinal: citation.ordinal,
      }),
  });
  const linkedCitations =
    citationPage.items.length > 0
      ? await attachDocumentCitationLinks(citationPage.items)
      : [];
  const citationsStatus =
    entity.kind === "document"
      ? (currentExtracted?.citationsOutcome ?? "not_indexed")
      : undefined;
  const refusal = entity.currentVersion.emailFilingRefusal;
  const refusedField =
    refusal &&
    findFieldOfFile(entity.currentVersion.fields, refusal.sourceFileId);
  return Result.ok({
    ...(citationsStatus === undefined ? {} : { citationsStatus }),
    ...(citationsStatus === "failed" && citationsRetry !== undefined
      ? { citationsRetry }
      : {}),
    ...(linkedCitations.length > 0
      ? {
          citations: linkedCitations,
          hasMoreCitations: citationPage.nextCursor !== null,
          nextCitationsCursor: citationPage.nextCursor,
        }
      : {}),
    emailFilingRefusal:
      refusal && refusedField
        ? { fieldId: refusedField.id, reason: refusal.reason }
        : null,
    entityId,
    hasUnsavedCopies: entity.hasUnsavedCopies,
    kind: entity.kind,
    name: entity.name,
    currentVersionId: entity.currentVersion.id,
    currentVersionNumber: entity.currentVersion.versionNumber,
    currentVersionCreatedAt: entity.currentVersion.createdAt,
    // Per version, not per matter: an older version carries no reference even
    // when the matter has one, and only a referenced version can be served as
    // a reference copy.
    currentVersionReference: entity.currentVersion.stamp,
    fileText: fileTextState(
      extractionFileField,
      currentExtracted,
      entity.currentVersion.pendingTextFieldId,
    ),
    extractionFileFieldId: extractionFileField?.id ?? null,
    processingFileFieldId: processingFileField?.id ?? null,
    fields: entity.currentVersion.fields,
  });
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one document, folder, or task in a matter: its kind, name, current " +
    "version id, creation time and document reference, that version's field " +
    "values, and which field is the current text-extraction source. Use " +
    "entities.versions.get to read a historical version, and " +
    "entities.versions.list for the version list.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "tool", name: "read_document" },
  access: "read",
  params: readEntityByIdParamsSchema,
} satisfies WorkspaceHandlerConfig;

const readEntityById = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params, user }) {
    const entityResult = yield* readEntityByIdHandler({
      safeDb,
      workspaceId,
      entityId: params.entityId,
      copyAuthor: user.id,
    });
    if (entityResult.status === "error") {
      return entityResult;
    }

    const entity = entityResult.value;
    return Result.ok({
      entityId: entity.entityId,
      hasUnsavedCopies: entity.hasUnsavedCopies,
      kind: entity.kind,
      name: entity.name,
      currentVersionId: entity.currentVersionId,
      currentVersionNumber: entity.currentVersionNumber,
      currentVersionCreatedAt: entity.currentVersionCreatedAt,
      currentVersionReference: entity.currentVersionReference,
      ...(entity.fileText ? { fileText: entity.fileText } : {}),
      extractionFileFieldId: entity.extractionFileFieldId,
      fields: entity.fields,
      emailFilingRefusal: entity.emailFilingRefusal,
      ...(entity.citationsStatus === undefined
        ? {}
        : { citationsStatus: entity.citationsStatus }),
      ...(entity.citationsRetry === undefined
        ? {}
        : { citationsRetry: entity.citationsRetry }),
      ...(entity.citations
        ? {
            citations: entity.citations,
            hasMoreCitations: entity.hasMoreCitations,
            nextCitationsCursor: entity.nextCitationsCursor,
          }
        : {}),
    });
  },
);

export default readEntityById;
