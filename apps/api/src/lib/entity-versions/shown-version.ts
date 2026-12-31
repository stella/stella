import { and, eq } from "drizzle-orm";

import { entities, entityVersions, fields } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * The version of a document a member has on screen, as the server checked it
 * for the request. `unavailable`: the file the client named is no file of a
 * live version of that document, so nothing can stand in for what the member
 * sees.
 */
export type ShownVersion =
  | {
      type: "current" | "earlier";
      entityId: SafeId<"entity">;
      workspaceId: SafeId<"workspace">;
      fieldId: SafeId<"field">;
      versionId: SafeId<"entityVersion">;
      versionNumber: number;
      fileName: string;
      mimeType: string;
    }
  | {
      type: "unavailable";
      entityId: SafeId<"entity">;
      workspaceId: SafeId<"workspace">;
    };

export type ReadableShownVersion = Exclude<
  ShownVersion,
  { type: "unavailable" }
>;

/** The current version a read answered from, as that same read found it. */
export type CurrentVersionRead = {
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  versionNumber: number;
};

/** The version on screen, for a request that may have no document open. */
export const shownVersionOf = (
  openFile: { shownVersion?: ShownVersion | undefined } | undefined,
): ShownVersion | undefined => openFile?.shownVersion;

type ResolveShownVersionOptions = {
  entityId: SafeId<"entity">;
  /** The file field the client shows; never trusted for more than a lookup. */
  fieldId: SafeId<"field">;
  workspaceId: SafeId<"workspace">;
};

export const resolveShownVersion = async (
  tx: Transaction,
  { entityId, fieldId, workspaceId }: ResolveShownVersionOptions,
): Promise<ShownVersion> => {
  const rows = await tx
    .select({
      content: fields.content,
      currentVersionId: entities.currentVersionId,
      deletedAt: entityVersions.deletedAt,
      versionId: entityVersions.id,
      versionNumber: entityVersions.versionNumber,
    })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .innerJoin(entities, eq(entities.id, entityVersions.entityId))
    .where(
      and(
        eq(fields.id, fieldId),
        eq(fields.workspaceId, workspaceId),
        eq(entities.id, entityId),
        eq(entities.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (row?.content.type !== "file" || row.deletedAt !== null) {
    return { type: "unavailable", entityId, workspaceId };
  }
  return {
    type: row.versionId === row.currentVersionId ? "current" : "earlier",
    entityId,
    workspaceId,
    fieldId,
    versionId: row.versionId,
    versionNumber: row.versionNumber,
    fileName: row.content.fileName,
    mimeType: row.content.mimeType,
  };
};

type VersionForReadOptions = {
  entityId: string;
  /** The version the call itself names, if any. */
  namedVersionId?: string | undefined;
  shownVersion: ShownVersion | undefined;
};

/**
 * Which version a read of `entityId` answers from. The one place that decides:
 * a version the call names is read as named, a read that names none answers
 * from the version on screen, and any other document from its current one.
 */
export const versionForRead = ({
  entityId,
  namedVersionId,
  shownVersion,
}: VersionForReadOptions):
  | { type: "current" }
  | { type: "named"; versionId: string }
  | { type: "shown"; version: ShownVersion } => {
  if (namedVersionId !== undefined) {
    return { type: "named", versionId: namedVersionId };
  }
  return shownVersion === undefined ||
    shownVersion.type === "current" ||
    shownVersion.entityId !== entityId
    ? { type: "current" }
    : { type: "shown", version: shownVersion };
};
