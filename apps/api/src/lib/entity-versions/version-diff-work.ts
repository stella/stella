import { Result } from "better-result";

import { computeVersionDiffStats } from "@/api/lib/entity-versions/compute-version-diff";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import { createRootScopedDb } from "@/api/lib/root-scoped-db";

/** The words a version added and removed, shown beside it. */
export const createVersionDiffWork = (
  createScope: typeof createRootScopedDb = createRootScopedDb,
) =>
  defineOwedWork("version_diff", async (owed) => {
    const { entityId, userId, versionId, workspaceId } = owed.payload;
    await computeVersionDiffStats({
      entityId,
      organizationId: owed.organizationId,
      scopedDb: createScope({
        organizationId: owed.organizationId,
        userId,
        workspaceIds: [workspaceId],
      }),
      versionId,
      workspaceId,
    });
    return Result.ok();
  });

export const versionDiffWork = createVersionDiffWork();
