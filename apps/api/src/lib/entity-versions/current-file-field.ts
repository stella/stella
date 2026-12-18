import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { entities, entityVersions, fields } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

const readFields = alias(fields, "read_field");
const readVersions = alias(entityVersions, "read_version");

type ReadCurrentFileFieldOptions = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  /** A file field of one of the entity's versions, as a client last read it. */
  fieldId: SafeId<"field">;
};

type CurrentFileField = {
  propertyId: SafeId<"property">;
  currentVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  /** The type the current version's file was stored as. */
  mimeType: string;
};

/**
 * The entity's current version and its field for the property `fieldId`
 * belongs to, read together. Each version holds its file in a field of its
 * own, so a field a client read names an older version once another is
 * written (a pulled SharePoint file, another member's save). Null when
 * `fieldId` is no field of the entity, or the current version holds no file
 * for its property.
 */
export const readCurrentFileField = async (
  tx: Transaction,
  { workspaceId, entityId, fieldId }: ReadCurrentFileFieldOptions,
): Promise<CurrentFileField | null> => {
  const rows = await tx
    .select({
      currentVersionId: entities.currentVersionId,
      fieldId: fields.id,
      propertyId: fields.propertyId,
      content: fields.content,
    })
    .from(readFields)
    .innerJoin(readVersions, eq(readVersions.id, readFields.entityVersionId))
    .innerJoin(
      entities,
      and(
        eq(entities.id, readVersions.entityId),
        eq(entities.workspaceId, workspaceId),
      ),
    )
    .innerJoin(
      fields,
      and(
        eq(fields.entityVersionId, entities.currentVersionId),
        eq(fields.propertyId, readFields.propertyId),
      ),
    )
    .where(
      and(
        eq(readFields.id, fieldId),
        eq(readFields.workspaceId, workspaceId),
        eq(entities.id, entityId),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (!row?.currentVersionId || row.content.type !== "file") {
    return null;
  }
  return {
    currentVersionId: row.currentVersionId,
    fieldId: row.fieldId,
    propertyId: row.propertyId,
    mimeType: row.content.mimeType,
  };
};
