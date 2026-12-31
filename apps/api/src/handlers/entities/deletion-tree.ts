import { inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { entities } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/** The named items of a matter and everything inside the folders among them. */
export const withContents = (
  workspaceId: SafeId<"workspace">,
  entityIds: readonly SafeId<"entity">[],
): SQL => sql`${entities.id} IN (
  WITH RECURSIVE deletion_tree AS (
    SELECT id FROM ${entities}
    WHERE ${entities.workspaceId} = ${workspaceId}
      AND ${inArray(entities.id, entityIds)}
    UNION
    SELECT child.id FROM ${entities} child
    INNER JOIN deletion_tree parent ON child.parent_id = parent.id
    WHERE child.workspace_id = ${workspaceId}
  )
  SELECT id FROM deletion_tree
)`;
