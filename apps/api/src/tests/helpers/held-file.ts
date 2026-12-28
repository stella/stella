import { eq } from "drizzle-orm";

import {
  bufferObjectCleanupIntents,
  entities,
  legalHolds,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type HoldFileOptions = {
  database: TestDatabase;
  ids: TestIds;
  /** The file's key in storage, under matter A1. */
  objectKey: string;
};

/** Holds a document of matter A1, which still names the stored file. */
export const holdFile = async ({
  database,
  ids,
  objectKey,
}: HoldFileOptions) => {
  const entityId = createSafeId<"entity">();
  const holdId = createSafeId<"legalHold">();
  await database.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Held",
  });
  await database.insert(bufferObjectCleanupIntents).values({
    id: createSafeId<"pendingUpload">(),
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    objectKey,
    status: "orphaned",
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
