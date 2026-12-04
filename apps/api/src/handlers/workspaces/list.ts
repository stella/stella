import { panic, Result } from "better-result";
import {
  and,
  count,
  eq,
  inArray,
  isNull,
  max,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import * as v from "valibot";

import {
  VISIBLE_WORKSPACE_STATUSES,
  WORKSPACE_STATUS,
} from "@stll/api-contract/workspace-status";

import { member, user } from "@/api/db/auth-schema";
import {
  entities,
  workspaceMembers,
  workspaces as workspaceTable,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { TASK_STATUS } from "@/api/lib/entity-constants";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedWorkspaceId } from "@/api/lib/safe-id-boundaries";
import { workTask } from "@/api/lib/tasks/work-task";
import { workspaceCreationCapacity } from "@/api/lib/workspaces/creation-capacity";
import { readWorkspaceListRows } from "@/api/lib/workspaces/list-query";
import { effectiveMatterVisibility } from "@/api/lib/workspaces/matter-visibility";

const config = {
  effect: "read",
  contract: "patch",
  description: "List the matters you can access.",
  permissions: {
    workspace: ["read"],
  },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "tool", name: "list_matters" },
  access: "read",
  query: v.object({
    status: v.optional(v.picklist(VISIBLE_WORKSPACE_STATUSES)),
  }),
} satisfies HandlerConfig;

const readWorkspaces = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    const organizationId = session.activeOrganizationId;
    const { result, creationCapacity, entityAggregates, memberRows } =
      yield* Result.await(
        safeDb(async (tx) => {
          const [workspaceRows, countRows] = await Promise.all([
            readWorkspaceListRows({
              tx,
              organizationId,
              status: query.status ?? WORKSPACE_STATUS.active,
              limit: LIMITS.workspacesCount,
            }),
            tx
              .select({ total: count() })
              .from(workspaceTable)
              .where(eq(workspaceTable.organizationId, organizationId)),
          ]);
          const capacityDecision = workspaceCreationCapacity(
            countRows.at(0)?.total ?? 0,
          );

          const wsIds = workspaceRows.map((w) =>
            brandPersistedWorkspaceId(w.id),
          );

          if (wsIds.length === 0) {
            return {
              result: workspaceRows,
              creationCapacity: capacityDecision,
              entityAggregates: [],
              memberRows: [],
            };
          }

          const closedStatuses = [TASK_STATUS.DONE, TASK_STATUS.CANCELLED];

          const openTaskCondition = and(
            workTask(entities),
            or(
              notInArray(entities.status, closedStatuses),
              isNull(entities.status),
            ),
          );

          const [aggregateRows, members] = await Promise.all([
            tx
              .select({
                workspaceId: entities.workspaceId,
                entityCount: sql<number>`count(*)::int`,
                openTaskCount: sql<number>`count(*) filter (where ${openTaskCondition})::int`,
                nextDeadline: sql<
                  string | null
                >`min(${entities.dueDate}) filter (where ${openTaskCondition})`,
              })
              .from(entities)
              .where(inArray(entities.workspaceId, wsIds))
              .groupBy(entities.workspaceId),
            tx
              .select({
                workspaceId: workspaceMembers.workspaceId,
                userId: workspaceMembers.userId,
                userEmail: user.email,
                userName: user.name,
                userImage: user.image,
                lastActivity: max(entities.updatedAt),
              })
              .from(workspaceMembers)
              .innerJoin(
                member,
                and(
                  eq(member.userId, workspaceMembers.userId),
                  eq(member.organizationId, organizationId),
                ),
              )
              .innerJoin(user, eq(user.id, workspaceMembers.userId))
              .leftJoin(
                entities,
                and(
                  eq(entities.workspaceId, workspaceMembers.workspaceId),
                  eq(entities.lastEditedBy, workspaceMembers.userId),
                ),
              )
              .where(inArray(workspaceMembers.workspaceId, wsIds))
              .groupBy(
                workspaceMembers.workspaceId,
                workspaceMembers.userId,
                user.email,
                user.name,
                user.image,
              )
              .orderBy(
                workspaceMembers.workspaceId,
                sql`${max(entities.updatedAt)} DESC NULLS LAST`,
                user.name,
              )
              // Membership writes cap each workspace at workspaceMembersCount, so
              // this bound holds every member of every workspace on the page.
              .limit(wsIds.length * LIMITS.workspaceMembersCount),
          ]);

          return {
            result: workspaceRows,
            creationCapacity: capacityDecision,
            entityAggregates: aggregateRows,
            memberRows: members,
          };
        }),
      );

    const entityAggregateMap = new Map(
      entityAggregates.map((aggregate) => [aggregate.workspaceId, aggregate]),
    );

    const memberMap = new Map<string, typeof memberRows>();
    for (const row of memberRows) {
      const list = memberMap.get(row.workspaceId);
      if (list) {
        list.push(row);
      } else {
        memberMap.set(row.workspaceId, [row]);
      }
    }

    const workspaces = result.map((workspace) => {
      const { client } = workspace;
      if (workspace.clientId !== null && !client) {
        // Should be impossible: a non-null clientId is an FK that
        // resolves via the eager-loaded `client` relation.
        panic(`workspace ${workspace.id} has clientId set but no client row`);
      }
      const entityAggregate = entityAggregateMap.get(workspace.id);
      const storedMembers = memberMap.get(workspace.id);
      const allMembers = arrayOrEmpty(storedMembers);
      const leadIdx = workspace.leadUserId
        ? allMembers.findIndex((m) => m.userId === workspace.leadUserId)
        : -1;
      // Pin the lead first; the rest stay in last-edit-desc order.
      const lead = leadIdx > 0 ? allMembers.at(leadIdx) : undefined;
      const orderedMembers = lead
        ? [
            lead,
            ...allMembers.slice(0, leadIdx),
            ...allMembers.slice(leadIdx + 1),
          ]
        : allMembers;
      return {
        id: workspace.id,
        name: workspace.name,
        status: workspace.status,
        reference: workspace.reference,
        clientId: workspace.clientId,
        color: workspace.color,
        leadUserId: workspace.leadUserId,
        visibility: effectiveMatterVisibility(workspace),
        lastActivityAt: workspace.lastActivityAt,
        createdAt: workspace.createdAt,
        client: client
          ? {
              id: client.id,
              displayName: client.displayName,
              type: client.type,
              responsibleAttorneyName: client.responsibleAttorney?.name ?? null,
            }
          : null,
        entityCount: entityAggregate?.entityCount ?? 0,
        openTaskCount: entityAggregate?.openTaskCount ?? 0,
        nextDeadline: entityAggregate?.nextDeadline ?? null,
        members: orderedMembers,
      };
    });

    return Result.ok({ creationCapacity, workspaces });
  },
);

export default readWorkspaces;
