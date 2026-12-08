/**
 * Which matters get their files described ahead of a request: a matter is
 * active for document understanding while it holds at least one active AVT
 * view. The sample a member loads to try AVT out is not one: it must not start
 * describing a whole matter. Every prefetch trigger asks this one predicate,
 * so the next kind of view joins here.
 */
import { and, eq, exists, isNull, type SQLWrapper } from "drizzle-orm";

import { legalLists } from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";

/** SQL true while the matter `workspaceId` names is active. */
export const isActiveMatterForUnderstanding = (
  db: Pick<RootDatabase, "select">,
  workspaceId: SQLWrapper,
) =>
  exists(
    db
      .select({ id: legalLists.id })
      .from(legalLists)
      .where(
        and(
          eq(legalLists.workspaceId, workspaceId),
          eq(legalLists.status, "active"),
          isNull(legalLists.sampleCase),
        ),
      ),
  );
