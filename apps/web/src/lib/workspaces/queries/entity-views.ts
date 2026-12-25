import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { isTaskStatus, RESOURCE_TYPE } from "@stll/api-contract";
import { ENTITY_VIEW_ROW_KIND } from "@stll/api-contract/entity-views";

import { isProposalType } from "@/components/entity-views/types";
import type {
  EntityViewEntry,
  EntityViewScope,
  ProposalProjection,
} from "@/components/entity-views/types";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { InboxView } from "@/lib/inbox/queries";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import type { ViewLayout } from "@/lib/types";
import { toWorkspaceEntity } from "@/lib/workspaces/queries/entities";
import { entityViewLayoutsKey } from "@/lib/workspaces/queries/entity-view-layouts-key.logic";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const entityViewKeys = {
  all: (organizationId: string, userId: string) =>
    [...myWorkKeys.all, "entity-views", organizationId, userId] as const,
};

type EntityViewRowsOptions = {
  organizationId: string;
  userId: string;
  scope: EntityViewScope;
  layout: ViewLayout;
  /** Which Inbox lifecycle slice the window holds, signals included. */
  inboxView: InboxView;
};

/**
 * One server window of tasks and Inbox signals: the server filters, sorts and
 * pages both kinds under one cursor, so the client renders rows in the order
 * they arrive.
 */
export const entityViewRowsOptions = ({
  organizationId,
  userId,
  scope,
  layout,
  inboxView,
}: EntityViewRowsOptions) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...entityViewKeys.all(organizationId, userId),
        scope,
        layout.filters,
        layout.sorts,
        inboxView,
      ],
      initialPageParam: stringCursorSeed(),
      queryFn: async ({ signal, pageParam }) => {
        const page = unwrapApiResponse(
          await api["entity-views"]["query-window"].post(
            {
              scope:
                scope.type === "matter"
                  ? {
                      type: "matter",
                      matterId: toSafeId<"workspace">(scope.matterId),
                    }
                  : { type: "organization" },
              filters: layout.filters,
              sorts: layout.sorts,
              includeAssignees: true,
              fieldMode: "visible",
              inboxView,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
            { fetch: { signal } },
          ),
        );
        return {
          ...page,
          items: page.items.map((item): EntityViewEntry => {
            switch (item.kind) {
              case ENTITY_VIEW_ROW_KIND.ENTITY:
                return {
                  type: "entity",
                  entity: toWorkspaceEntity(item.entity),
                  workspaceId: item.entity.workspaceId,
                  workspaceName: item.entity.workspaceName,
                  workspaceColor: item.entity.workspaceColor,
                  workRisk: item.workRisk,
                };
              case ENTITY_VIEW_ROW_KIND.SIGNAL:
                return {
                  type: "proposal",
                  signal: item.signal,
                  projection: toProposalProjection(item.projection),
                };
              default:
                item satisfies never;
                return panic("Unknown entity view row kind");
            }
          }),
        };
      },
      getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
      staleTime: 60_000,
    }),
    {
      // Not refreshed by field: a row shows its file's name, type and thumbnail; the first two change with the document, the last waits for the next read.
      // Not refreshed by property: no row is sorted or grouped by a matter's own column.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.WORKSPACE,
      ],
      // A row names its assignees while they are members. Every
      // window lists signals, which change through the organization.
      organizationReads: {
        organizationId,
        resources: [
          RESOURCE_TYPE.USER,
          RESOURCE_TYPE.ORGANIZATION,
          RESOURCE_TYPE.SIGNAL,
          // A law signal shows while its skill is there.
          RESOURCE_TYPE.AGENT_SKILL,
        ],
      },
      scope:
        scope.type === "matter"
          ? { type: "workspace", workspaceId: scope.matterId }
          : { type: "organization", organizationId, userId },
    },
  );

type WireProjection = {
  kind: string | null;
  status: string | null;
  agendaKind: string | null;
  dueDate: string | null;
};

/**
 * The server maps every signal onto a task status and a task or deadline
 * type; a value outside those is a server bug, not a row to hide.
 */
const toProposalProjection = ({
  kind,
  status,
  agendaKind,
  dueDate,
}: WireProjection): ProposalProjection => {
  if (status !== null && !isTaskStatus(status)) {
    return panic(`Unknown proposal status: ${status}`);
  }
  if (agendaKind !== null && !isProposalType(agendaKind)) {
    return panic(`Unknown proposal type: ${agendaKind}`);
  }
  if (kind !== null && kind !== "task") {
    return panic(`Unknown proposal kind: ${kind}`);
  }
  return { kind, status, type: agendaKind, dueDate };
};

export const entityViewsOptions = (organizationId: string, userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entityViewLayoutsKey(organizationId, userId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(await api["entity-views"].get({ fetch: { signal } })),
    }),
    {
      resources: [RESOURCE_TYPE.WORKSPACE_VIEW],
      scope: { type: "user", userId },
    },
  );
