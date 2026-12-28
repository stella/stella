import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { entities, entityVersions, fields, legalHolds } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type HoldFileOptions = {
  database: TestDatabase;
  ids: TestIds;
  /** The file's key in storage, under matter A1. */
  objectKey: string;
};

/** Holds a document of matter A1 whose version is the stored file. */
export const holdFile = async ({
  database,
  ids,
  objectKey,
}: HoldFileOptions) => {
  const fileId =
    objectKey.split("/").at(-1)?.split(".").at(0) ??
    panic("The key names no file");
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const holdId = createSafeId<"legalHold">();
  await database.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Held",
  });
  await database
    .insert(entityVersions)
    .values({ id: entityVersionId, workspaceId: ids.wsA1, entityId });
  await database.insert(fields).values({
    id: createSafeId<"field">(),
    workspaceId: ids.wsA1,
    entityVersionId,
    propertyId: ids.filePropertyA1,
    content: {
      version: 1,
      type: "file",
      id: fileId,
      fileName: "Held.pdf",
      mimeType: "application/pdf",
      sizeBytes: 7,
      encrypted: false,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    },
  });
  await database.insert(legalHolds).values({
    id: holdId,
    organizationId: ids.orgA,
    scopeType: "entity",
    entityId,
    placedBy: ids.userA1,
    reason: "Preserve matter evidence",
  });
  return {
    release: async () => {
      await database
        .update(legalHolds)
        .set({
          releasedAt: new Date("2026-01-01T00:00:00.000Z"),
          releasedBy: ids.userA1,
          releaseReason: "The matter is closed",
        })
        .where(eq(legalHolds.id, holdId));
    },
  };
};
