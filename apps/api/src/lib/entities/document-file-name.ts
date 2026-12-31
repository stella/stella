import { panic } from "better-result";
import { and, asc, desc, eq, sql } from "drizzle-orm";

import {
  documentFormat,
  documentFormatExtension,
  isSameFormatExtension,
} from "@stll/api-contract/document-format";

import { entities, fields, properties } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { normalizeEntityName } from "@/api/lib/entities/entity-name";
import {
  sanitizeFilename,
  sanitizeFilenamePreservingExtension,
} from "@/api/lib/sanitize-filename";
import type { SanitizedFileName } from "@/api/lib/sanitize-filename";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { extensionOf } from "@/api/lib/uploads/document-naming/document-naming.logic";

const DIGIT_ENDING = /^\.\p{N}+$/u;

type StoredFile = { fileName: string; mimeType: string };

/**
 * The extension a file counts with: its name's, else its format's. An ending
 * of digits alone ("scan v1.2") belongs to the name.
 */
export const fileExtensionOf = ({ fileName, mimeType }: StoredFile): string => {
  const named = extensionOf(fileName);
  return named === "" || DIGIT_ENDING.test(named)
    ? documentFormatExtension(mimeType)
    : named;
};

const isExtensionOfFormat = (
  extension: string,
  fileExtension: string,
): boolean =>
  extension !== "" &&
  (isSameFormatExtension(extension, fileExtension) ||
    documentFormat(null, `file${extension}`).kind !== "file");

/**
 * The name a document's own file is stored under: the document's name, with
 * the file's extension when the name carries none. "Contract v1.2" carries
 * none: only the file's extension, or that of a known document format, counts.
 */
export const documentFileName = (
  name: string,
  fileExtension: string,
): SanitizedFileName => {
  if (isExtensionOfFormat(extensionOf(name), fileExtension)) {
    return sanitizeFilenamePreservingExtension(name);
  }
  return fileExtension === ""
    ? sanitizeFilename(name)
    : sanitizeFilenamePreservingExtension(`${name}${fileExtension}`);
};

type DocumentNameForFileOptions = {
  name: string;
  /** Extension of the file the new one replaces, "" when there was none. */
  previousExtension: string;
  /** Extension of the new file, "" when neither its name nor format has one. */
  extension: string;
};

/**
 * The document's name once a file with `extension` is its current one. It
 * changes only where it names another format.
 */
export const documentNameForFile = ({
  name,
  previousExtension,
  extension,
}: DocumentNameForFileOptions): string => {
  const named = extensionOf(name);
  if (
    extension === "" ||
    isSameFormatExtension(named, extension) ||
    !isExtensionOfFormat(named, previousExtension)
  ) {
    return name;
  }
  return `${name.slice(0, -named.length)}${extension}`;
};

type DocumentFileOptions = {
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
};

/**
 * The version's file that follows the document's name: the one in the
 * matter's own file column, otherwise the one in the oldest file column.
 * Field ids are new in every version, so they cannot decide it.
 */
export const readDocumentFile = async (
  tx: Transaction,
  { workspaceId, entityVersionId }: DocumentFileOptions,
) => {
  const rows = await tx
    .select({
      fieldId: fields.id,
      propertyId: fields.propertyId,
      content: fields.content,
    })
    .from(fields)
    .innerJoin(
      properties,
      and(
        eq(properties.id, fields.propertyId),
        eq(properties.workspaceId, fields.workspaceId),
      ),
    )
    .where(
      and(
        eq(fields.entityVersionId, entityVersionId),
        eq(fields.workspaceId, workspaceId),
        sql`${fields.content}->>'type' = 'file'`,
      ),
    )
    .orderBy(desc(properties.system), asc(properties.id))
    .limit(1);
  const row = rows.at(0);
  if (row?.content.type !== "file") {
    return null;
  }
  return {
    fieldId: row.fieldId,
    propertyId: row.propertyId,
    content: row.content,
  };
};

type NameDocumentFileOptions = DocumentFileOptions & {
  name: string;
  /** What a rename changes: the same name leaves the stored one as it is. */
  previousName?: string | undefined;
  uploaded?: NamedDocumentFile | undefined;
};

export type NamedDocumentFile = {
  fieldId: SafeId<"field">;
  fileName: string;
};

/** Stores the document's name on its own file, for a rename and a new version. */
export const nameDocumentFile = async (
  tx: Transaction,
  {
    workspaceId,
    entityVersionId,
    name,
    previousName,
    uploaded,
  }: NameDocumentFileOptions,
): Promise<NamedDocumentFile | null> => {
  const documentFile = await readDocumentFile(tx, {
    workspaceId,
    entityVersionId,
  });
  if (documentFile === null) {
    return null;
  }
  const fileName =
    name === previousName
      ? documentFile.content.fileName
      : documentFileName(name, fileExtensionOf(documentFile.content));
  const arrivedAs =
    uploaded?.fieldId === documentFile.fieldId ? uploaded.fileName : undefined;
  // An upload records its name also where the document's is the same: a later
  // rename takes the stored one.
  if (arrivedAs !== undefined || fileName !== documentFile.content.fileName) {
    const names = {
      fileName,
      ...(arrivedAs !== undefined && { uploadedFileName: arrivedAs }),
    };
    // Only the names: a derivative is published on the same row without the
    // entity's lock, and may have been since the content was read.
    // audit: skip - the stored copy of the document's name; the rename or the
    // version that changes it is audited by the caller.
    await tx
      .update(fields)
      .set({
        content: sql<FieldContent>`${fields.content} || ${JSON.stringify(names)}::text::jsonb`,
      })
      .where(
        and(
          eq(fields.id, documentFile.fieldId),
          eq(fields.workspaceId, workspaceId),
        ),
      );
  }
  return { fieldId: documentFile.fieldId, fileName };
};

type KeepDocumentNameOptions = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  /** The version that was current before. */
  previousVersionId: SafeId<"entityVersion"> | null;
  /** The file this write brought in and what it was called on arrival. */
  uploaded?: NamedDocumentFile | undefined;
  recordAuditEvent: AuditRecorder;
};

/**
 * Every write that makes another version current calls this after it moved
 * `entities.currentVersionId`, holding the entity's row lock. The document
 * keeps its name, whatever the version's file was called; only a change of
 * format reaches the name, as its new extension, audited as a rename.
 */
export const keepDocumentName = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
    previousVersionId,
    uploaded,
    recordAuditEvent,
  }: KeepDocumentNameOptions,
): Promise<NamedDocumentFile | null> => {
  const entity =
    (await tx.query.entities.findFirst({
      where: { id: { eq: entityId }, workspaceId: { eq: workspaceId } },
      columns: { name: true, kind: true, currentVersionId: true },
    })) ?? panic("A version was written for an entity that does not exist");
  if (entity.kind !== "document" || entity.currentVersionId === null) {
    return null;
  }
  const entityVersionId = entity.currentVersionId;
  const documentFile = await readDocumentFile(tx, {
    workspaceId,
    entityVersionId,
  });
  if (documentFile === null) {
    return null;
  }
  const previousFile =
    previousVersionId === null
      ? null
      : await readDocumentFile(tx, {
          workspaceId,
          entityVersionId: previousVersionId,
        });
  const nameForFile = documentNameForFile({
    name: entity.name,
    previousExtension:
      previousFile === null ? "" : fileExtensionOf(previousFile.content),
    extension: fileExtensionOf(documentFile.content),
  });
  const changedName =
    nameForFile === entity.name ? null : normalizeEntityName(nameForFile);
  if (changedName !== null) {
    await tx
      .update(entities)
      .set({ name: changedName, updatedAt: new Date() })
      .where(
        and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
      );
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: entityId,
      workspaceId,
      metadata: { kind: entity.kind },
      changes: { name: { old: entity.name, new: changedName } },
    });
    await enqueueEntitySearchRepairs(tx, [entityId]);
  }
  return await nameDocumentFile(tx, {
    workspaceId,
    entityVersionId,
    name: changedName ?? entity.name,
    uploaded,
  });
};
