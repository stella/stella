import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { isTaskStatus } from "@stll/api-contract/entity-options";
import { UserText } from "@stll/ui/bidi-text";
import { useMountEffect } from "@stll/ui/effects";
import {
  buildKanbanBoardMatrix,
  KANBAN_BOARD_AUTO_SCROLL_SOURCES,
  type KanbanBoardCell,
  KanbanColumnHeader,
  KanbanSubgroupBoard,
  KanbanVirtualCell,
  registerKanbanBoardAutoScroll,
  resolveKanbanGrouping,
} from "@stll/ui/kanban";
import { KanbanColumnColorSwatch } from "@stll/ui/kanban-column-header-shell";
import { cn } from "@stll/ui/utils";

import { SignalCard } from "@/components/inbox/signal-card";
import { MatterRef } from "@/components/matter-ref";
import { KanbanCard } from "@/components/workspaces/kanban/kanban-card";
import { kanbanNullBucketLabelKey } from "@/components/workspaces/kanban/kanban-null-bucket.logic";
import { useKanbanEntityDropTarget } from "@/components/workspaces/kanban/use-kanban-drop-targets";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import type { ViewLayout } from "@/lib/types";
import { useRenameEntity } from "@/lib/workspaces/mutations/entities";
import { invalidateTaskQueries } from "@/lib/workspaces/mutations/tasks";

import { getEntityViewKanbanCreationStatus } from "./kanban.logic";
import { ENTITY_VIEW_GROUP, entryGroupValue, entryId } from "./model";
import { NewEntityViewTask } from "./new-task";
import type { EntityViewRow, EntityViewScope } from "./types";
import { useEntityViewGroupingSchema } from "./use-grouping-schema";
import { WorkRiskBadge } from "./work-risk-badge";

type PlacedRow = { row: EntityViewRow; lane: string | null };
type MoveTaskOptions = {
  entityId: string;
  status: string | null;
  sourceLane: string | null | undefined;
  targetLane: string | null;
};

type EntityViewKanbanProps = {
  organizationId: string;
  scope: EntityViewScope;
  rows: EntityViewRow[];
  layout: Extract<ViewLayout, { type: "kanban" }>;
  onChanged: () => Promise<void>;
};

export const EntityViewKanban = ({
  organizationId,
  scope,
  rows,
  layout,
  onChanged,
}: EntityViewKanbanProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const analytics = useAnalytics();
  const scrollRef = useRef<HTMLDivElement>(null);
  const rename = useRenameEntity();
  const queryClient = useQueryClient();
  useMountEffect(() => {
    const element = scrollRef.current;
    if (!element) {
      return undefined;
    }
    return registerKanbanBoardAutoScroll({
      element,
      sources: KANBAN_BOARD_AUTO_SCROLL_SOURCES.elements,
    });
  });
  const canUpdate = usePermissions({ entity: ["update"] });
  const canCreate = usePermissions({ entity: ["create"] });
  const pendingRef = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const { schema: sourceSchema, matters } = useEntityViewGroupingSchema(rows);
  const schema = {
    ...sourceSchema,
    builtInGroups: sourceSchema.builtInGroups.map((group) => ({
      id: group.id,
      options: group.options,
      selectRows: (items: readonly PlacedRow[]) => [...items],
    })),
  };
  const groupId = layout.groupByPropertyId ?? ENTITY_VIEW_GROUP.STATUS;
  const subgroupId = layout.subgroupByPropertyId ?? "";
  const placed: PlacedRow[] = [];
  for (const row of rows) {
    if (subgroupId !== ENTITY_VIEW_GROUP.ASSIGNEE) {
      placed.push({ row, lane: entryGroupValue(row.entry, subgroupId) });
      continue;
    }
    let users: string[] = [];
    if (row.entry.type === "entity") {
      users = row.entry.entity.assignees.map((assignee) => assignee.userId);
    } else if (row.entry.signal.assigneeUserId) {
      users = [row.entry.signal.assigneeUserId];
    }
    if (users.length === 0) {
      placed.push({ row, lane: null });
    }
    for (const userId of users) {
      placed.push({ row, lane: userId });
    }
  }
  const matrix = buildKanbanBoardMatrix({
    rows: placed,
    group: resolveKanbanGrouping({ groupBy: groupId, schema }),
    subgroup: resolveKanbanGrouping({ groupBy: subgroupId, schema }),
    uncategorizedLabel: (propertyId) => t(kanbanNullBucketLabelKey(propertyId)),
    resolveGroupValue: ({ grouping, row }) => {
      if (grouping.type === "none") {
        return null;
      }
      return grouping.propertyId === subgroupId
        ? row.lane
        : entryGroupValue(row.row.entry, grouping.propertyId);
    },
  });

  const move = async ({
    entityId,
    status,
    sourceLane,
    targetLane,
  }: MoveTaskOptions) => {
    const entry = rows.find(
      (row) =>
        row.entry.type === "entity" && row.entry.entity.entityId === entityId,
    )?.entry;
    if (
      !entry ||
      entry.type !== "entity" ||
      !canUpdate ||
      entry.entity.readOnly ||
      entry.entity.kind !== "task" ||
      !isTaskStatus(status) ||
      pendingRef.current.has(entityId)
    ) {
      return;
    }
    if (
      subgroupId &&
      subgroupId !== ENTITY_VIEW_GROUP.ASSIGNEE &&
      entryGroupValue(entry, subgroupId) !== targetLane
    ) {
      return;
    }
    pendingRef.current.add(entityId);
    setPending(new Set(pendingRef.current));
    const result = await Result.tryPromise(async () => {
      const taskApi = api.tasks({
        workspaceId: toSafeId<"workspace">(entry.workspaceId),
      });
      if (entry.entity.status !== status) {
        unwrapApiResponse(
          await taskApi.patch({
            taskId: toSafeId<"entity">(entityId),
            status,
            expectedUpdatedAt: entry.entity.updatedAt ?? entry.entity.createdAt,
          }),
        );
      }
      if (
        subgroupId === ENTITY_VIEW_GROUP.ASSIGNEE &&
        sourceLane !== undefined &&
        sourceLane !== targetLane
      ) {
        unwrapApiResponse(
          await taskApi.assignees.move.post({
            taskId: toSafeId<"entity">(entityId),
            fromUserId:
              sourceLane === null ? null : toSafeId<"user">(sourceLane),
            toUserId: targetLane === null ? null : toSafeId<"user">(targetLane),
          }),
        );
      }
    });
    if (result.isErr()) {
      analytics.captureError(result.error, {
        fingerprintKey: "EntityViewKanban.move:failure",
        scope: { type: "handler", handlerId: "EntityViewKanban.move:failure" },
      });
      notifyUserError(result.error, t("common.unexpectedError"));
    }
    await invalidateTaskQueries({
      queryClient,
      workspaceId: entry.workspaceId,
      taskIds: [entityId],
    });
    pendingRef.current.delete(entityId);
    setPending(new Set(pendingRef.current));
  };

  const renderCellFooter = (
    cell: KanbanBoardCell<PlacedRow>,
    laneValue: string | null,
  ) => {
    const { column } = cell.coordinate;
    if (
      !canCreate ||
      column.type !== "group" ||
      subgroupId === ENTITY_VIEW_GROUP.AUTHOR
    ) {
      return null;
    }
    if (
      subgroupId === ENTITY_VIEW_GROUP.TYPE &&
      laneValue !== "task" &&
      laneValue !== "deadline"
    ) {
      return null;
    }
    if (subgroupId === ENTITY_VIEW_GROUP.KIND && laneValue !== "task") {
      return null;
    }
    if (subgroupId === ENTITY_VIEW_GROUP.MATTER && laneValue === null) {
      return null;
    }
    const status = getEntityViewKanbanCreationStatus(
      groupId,
      column.group.value,
    );
    if (status === null) {
      return null;
    }
    let workspaceId = null;
    if (subgroupId === ENTITY_VIEW_GROUP.MATTER) {
      workspaceId = laneValue;
    } else if (scope.type === "matter") {
      workspaceId = scope.matterId;
    }
    return (
      <NewEntityViewTask
        organizationId={organizationId}
        workspaceId={workspaceId}
        status={status}
        assigneeUserId={
          subgroupId === ENTITY_VIEW_GROUP.ASSIGNEE ? laneValue : undefined
        }
        agendaKind={
          subgroupId === ENTITY_VIEW_GROUP.TYPE && laneValue === "deadline"
            ? "deadline"
            : "task"
        }
        onChanged={onChanged}
      />
    );
  };

  const renderGroupMatter = (id: string, value: string | null) => {
    const matter =
      id === ENTITY_VIEW_GROUP.MATTER && value !== null
        ? matters.get(value)
        : undefined;
    return matter ? <MatterRef matter={matter} /> : null;
  };

  return (
    <KanbanSubgroupBoard
      className="min-h-0 flex-1"
      scrollRef={scrollRef}
      matrix={matrix}
      formatCount={(count) => format.number(count)}
      renderColumnHeader={({ column, count }) =>
        column.type === "group" ? (
          <KanbanColumnHeader
            title={
              renderGroupMatter(groupId, column.group.value) ?? (
                <UserText>{column.group.label}</UserText>
              )
            }
            meta={format.number(count)}
            swatch={
              column.group.color === undefined ? null : (
                <KanbanColumnColorSwatch color={column.group.color} />
              )
            }
          />
        ) : null
      }
      renderLaneIdentity={({ group }) => <UserText>{group.label}</UserText>}
      renderLaneReference={({ group }) =>
        renderGroupMatter(subgroupId, group.value)
      }
      renderCell={({ cell, laneValue }) => (
        <EntityViewKanbanCell
          organizationId={organizationId}
          cell={cell}
          footer={renderCellFooter(cell, laneValue)}
          laneValue={laneValue}
          enabled={canUpdate && groupId === ENTITY_VIEW_GROUP.STATUS}
          canEdit={canUpdate}
          onChanged={onChanged}
          pending={pending}
          canDrop={(id) => {
            const entry = rows.find(
              (row) =>
                row.entry.type === "entity" && row.entry.entity.entityId === id,
            )?.entry;
            return (
              entry?.type === "entity" &&
              entry.entity.kind === "task" &&
              !entry.entity.readOnly &&
              !pending.has(id) &&
              (!subgroupId ||
                subgroupId === ENTITY_VIEW_GROUP.ASSIGNEE ||
                entryGroupValue(entry, subgroupId) === laneValue)
            );
          }}
          onRename={(workspaceId, entityId, name) =>
            rename.mutate({ workspaceId, entityId, name })
          }
          onDrop={(id, sourceLane) =>
            detached(
              move({
                entityId: id,
                status:
                  cell.coordinate.column.type === "group"
                    ? cell.coordinate.column.group.value
                    : null,
                sourceLane,
                targetLane: laneValue,
              }),
              "entity-view.move",
            )
          }
        />
      )}
    />
  );
};

type EntityViewKanbanCellProps = {
  organizationId: string;
  cell: KanbanBoardCell<PlacedRow>;
  footer: ReactNode;
  laneValue: string | null;
  enabled: boolean;
  canEdit: boolean;
  onChanged: () => Promise<void>;
  pending: ReadonlySet<string>;
  canDrop: (entityId: string) => boolean;
  onRename: (workspaceId: string, entityId: string, name: string) => void;
  onDrop: (entityId: string, sourceLane: string | null | undefined) => void;
};
const EntityViewKanbanCell = ({
  organizationId,
  cell,
  footer,
  laneValue,
  enabled,
  canEdit,
  pending,
  onDrop,
  onRename,
  canDrop,
  onChanged,
}: EntityViewKanbanCellProps) => {
  const ref = useRef<HTMLDivElement>(null);
  const group =
    cell.coordinate.column.type === "group"
      ? cell.coordinate.column.group
      : null;
  const active = useKanbanEntityDropTarget({
    elementRef: ref,
    name: group?.label ?? "",
    enabled,
    canDrop: (card) => canDrop(card.entityId),
    onDrop: (cards) => {
      for (const card of cards) {
        onDrop(card.entityId, card.subgroupValue);
      }
    },
  });
  return (
    <div ref={ref} className="min-h-24">
      <KanbanVirtualCell
        rows={cell.rows}
        getRowKey={({ row }) => entryId(row.entry)}
        pagination={{ type: "none" }}
        accent={group?.optionColor}
        active={active}
        footer={footer}
        footerPlacement="end"
        renderRow={({ row }) =>
          row.entry.type === "proposal" ? (
            <SignalCard
              signal={row.entry.signal}
              organizationId={organizationId}
              onChanged={onChanged}
            />
          ) : (
            <div
              className={cn(
                pending.has(row.entry.entity.entityId) &&
                  "pointer-events-none opacity-60",
              )}
            >
              <KanbanCard
                entity={row.entry.entity}
                workspaceId={row.entry.workspaceId}
                draggable={
                  enabled &&
                  row.entry.entity.kind === "task" &&
                  !row.entry.entity.readOnly
                }
                dragSubgroupValue={laneValue}
                onRename={
                  canEdit && !row.entry.entity.readOnly
                    ? (entityId, name) => {
                        if (row.entry.type === "entity") {
                          onRename(row.entry.workspaceId, entityId, name);
                        }
                      }
                    : undefined
                }
                context={
                  <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
                    <MatterRef
                      matter={{
                        id: row.entry.workspaceId,
                        name: row.entry.workspaceName,
                        color: row.entry.workspaceColor,
                      }}
                    />
                    <WorkRiskBadge risk={row.entry.workRisk} />
                  </span>
                }
              />
            </div>
          )
        }
      />
    </div>
  );
};
