import { asc, eq, gt, ilike, or, sql } from "drizzle-orm";

import { user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db-types";
import { auditLogs } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { escapeLike } from "@/api/lib/escape-like";

import { visibleActivityCondition } from "./read-overview-activity.visibility";

// Actor identities for a matter's activity feed.
//
// Every actor id read here comes from audit rows already scoped to the
// authorized organization and workspace, and an actor stays listed by id after
// their membership ends. Whether they still have a name is up to the row policy
// of `user` (`auth_user_select`), which scopes the read, so this module is
// listed in the user-query lint rule's `allowedFiles`. Keep it to identity
// reads keyed by audit actor ids.

const historicalActorId = () =>
  sql<string>`coalesce(${auditLogs.performerId}, ${auditLogs.userId})`;

type ReadOverviewActivityActorRowsOptions = {
  afterActorId: string | null;
  limit: number;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  search: string;
  workspaceId: SafeId<"workspace">;
};

export const readOverviewActivityActorRows = async ({
  afterActorId,
  limit,
  organizationId,
  safeDb,
  search,
  workspaceId,
}: ReadOverviewActivityActorRowsOptions) =>
  await safeDb(async (tx) => {
    const actorId = historicalActorId();
    const conditions = [
      eq(auditLogs.organizationId, organizationId),
      eq(auditLogs.workspaceId, workspaceId),
      eq(auditLogs.performerType, "user"),
      visibleActivityCondition(),
    ];
    if (afterActorId !== null) {
      conditions.push(gt(actorId, afterActorId));
    }
    const historicalActors = tx
      .selectDistinct({ id: actorId.as("actor_id") })
      .from(auditLogs)
      .where(allOf(conditions))
      .as("historical_activity_actors");
    // sql-perf-allow: bounded by distinct user actors of one workspace from audit_logs_org_workspace_user_actor_created_id_idx, joined by user primary key
    const identityCondition =
      search === ""
        ? sql`true`
        : (or(
            ilike(user.name, `%${escapeLike(search)}%`),
            ilike(user.email, `%${escapeLike(search)}%`),
          ) ?? sql`false`);

    return await tx
      .selectDistinct({
        deletedAt: user.deletedAt,
        email: user.email,
        id: historicalActors.id,
        image: user.image,
        name: user.name,
      })
      .from(historicalActors)
      // An actor the row policy of `user` hides stays listed, without a name.
      .leftJoin(user, eq(user.id, historicalActors.id))
      .where(identityCondition)
      .orderBy(asc(historicalActors.id))
      .limit(limit + 1);
  });
