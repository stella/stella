import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  entities,
  entityVersions,
  fields,
  justifications,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";

type ReadJustificationsHandlerProps = {
  scopedDb: ScopedDb;
  workspaceId: SafeId<"workspace">;
  entityIds: SafeId<"entity">[];
};

export const readJustificationsHandler = async ({
  scopedDb,
  workspaceId,
  entityIds,
}: ReadJustificationsHandlerProps) => {
  // Defensive depth: the route schema enforces minItems/maxItems,
  // so these branches are unreachable via the API route.
  if (entityIds.length === 0) {
    return [];
  }

  if (entityIds.length > LIMITS.entitiesPageSizeMax) {
    panic("Justifications query exceeded max entity batch size");
  }

  const uniqueEntityIds = [...new Set(entityIds)];

  return await scopedDb((tx) =>
    tx
      .select({
        id: justifications.id,
        fieldId: justifications.fieldId,
        content: justifications.content,
        boundingBoxes: justifications.boundingBoxes,
        fileFieldIds: justifications.fileFieldIds,
      })
      .from(justifications)
      .innerJoin(fields, eq(justifications.fieldId, fields.id))
      .innerJoin(entityVersions, eq(fields.entityVersionId, entityVersions.id))
      .innerJoin(
        entities,
        and(
          eq(entityVersions.id, entities.currentVersionId),
          eq(entities.workspaceId, workspaceId),
        ),
      )
      .where(
        and(
          eq(justifications.workspaceId, workspaceId),
          inArray(entityVersions.entityId, uniqueEntityIds),
        ),
      ),
  );
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read the stored justifications for the current versions of up to one " +
    "page of documents in a matter: per extracted cell, the explanation the " +
    "model gave, the bounding boxes on the source file, and the file fields " +
    "those boxes belong to.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  access: "read",
  body: v.object({
    entityIds: v.pipe(
      v.array(resourceIdSchema("entity")),
      v.minLength(1),
      v.maxLength(LIMITS.entitiesPageSizeMax),
    ),
  }),
} satisfies WorkspaceHandlerConfig;

const readJustifications = createSafeHandler(
  config,
  async function* ({ body: { entityIds }, scopedDb, workspaceId }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readJustificationsHandler({
            workspaceId,
            scopedDb,
            entityIds,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export default readJustifications;
