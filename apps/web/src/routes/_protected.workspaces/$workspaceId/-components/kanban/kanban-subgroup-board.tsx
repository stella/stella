import { useRef, useState } from "react";

import type { Edge } from "@atlaskit/pragmatic-drag-and-drop-hitbox/types";
import { useTranslations } from "use-intl";

import { isClosedTaskStatus } from "@stll/api-contract/entity-options";
import { Button } from "@stll/ui/button";
import { GripVerticalIcon, Rows3Icon } from "@stll/ui/icons";
import {
  KANBAN_VIRTUAL_CELL_PAGINATION,
  KanbanCellAction,
  KanbanColumnHeader,
  KanbanSubgroupBoard as KanbanSubgroupLayout,
  KanbanVirtualCell,
} from "@stll/ui/kanban";
import type {
  KanbanBoardCell,
  KanbanBoardMatrix,
  KanbanGroup,
} from "@stll/ui/kanban";
import type { OptionColor } from "@stll/ui/option-color";
import { colorDotStyle } from "@stll/ui/option-color";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { UserIdentity } from "@/components/user-avatar";
import {
  TaskQuickAdd,
  useTaskQuickAdd,
} from "@/components/workspaces/tasks/task-quick-add";
import type { TypedTaskInput } from "@/components/workspaces/tasks/task-quick-add";
import { useFormatter } from "@/i18n/formatting-context";
import type { WorkspaceEntity, WorkspaceProperty } from "@/lib/types";
import { KanbanCard } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-card";
import {
  KanbanColumnActions,
  KanbanColumnSwatch,
  KanbanColumnTitle,
} from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-column";
import { kanbanColumnRestingStyle } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-column-tint.logic";
import type { KanbanSelection } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-selection";
import type { KanbanDraggedCard } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-selection.logic";
import {
  useKanbanColumnDrag,
  useKanbanEntityDropTarget,
} from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/use-kanban-drop-targets";

type CreateTaskInCell = (
  cell: { columnValue: string; laneValue: string | null },
  task: TypedTaskInput,
) => Promise<unknown>;

type KanbanSubgroupBoardProps = {
  cardFields: string[];
  canMoveCards: boolean;
  hasMore: boolean;
  isLoadingMore: boolean;
  loadedEntityCount: number;
  matrix: KanbanBoardMatrix<WorkspaceEntity>;
  canCreateTaskInLane: (laneValue: string | null) => boolean;
  onChangeColumnColor?:
    ((columnValue: string, color: OptionColor) => void) | undefined;
  onCreateTask: CreateTaskInCell;
  onDropCard: (
    cards: readonly KanbanDraggedCard[],
    columnValue: string,
    laneValue: string | null,
  ) => void;
  onHideColumn: (columnValue: string) => void;
  onLoadMore: () => void;
  onRenameColumn?:
    ((columnValue: string, newValue: string) => void) | undefined;
  onRenameEntity: (entityId: string, newName: string) => void;
  onReorderColumn: (
    sourceValue: string,
    targetValue: string,
    edge: Edge | null,
  ) => void;
  properties: WorkspaceProperty[];
  selection: KanbanSelection;
  workspaceId: string;
};

/** Stella adapters around the reusable @stll/ui subgroup board. */
export const KanbanSubgroupBoard = ({
  cardFields,
  canMoveCards,
  canCreateTaskInLane,
  hasMore,
  isLoadingMore,
  loadedEntityCount,
  matrix,
  onChangeColumnColor,
  onLoadMore,
  onCreateTask,
  onDropCard,
  onHideColumn,
  onRenameColumn,
  onRenameEntity,
  onReorderColumn,
  properties,
  selection,
  workspaceId,
}: KanbanSubgroupBoardProps) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <KanbanSubgroupLayout
      footer={
        hasMore ? (
          <div className="flex justify-center py-2">
            <Button
              disabled={isLoadingMore}
              disabledReason={t("common.loading")}
              onClick={onLoadMore}
              variant="outline"
            >
              {isLoadingMore ? t("common.loading") : t("common.loadMore")}
            </Button>
          </div>
        ) : null
      }
      formatCount={(count) => format.number(count)}
      matrix={matrix}
      renderCell={({ cell, laneValue }) => (
        <WorkspaceKanbanSubgroupCell
          canCreateTask={
            cell.coordinate.column.type === "group" &&
            cell.coordinate.column.group.value !== null &&
            !isClosedTaskStatus(cell.coordinate.column.group.value) &&
            canCreateTaskInLane(laneValue)
          }
          canMoveCards={canMoveCards}
          cardFields={cardFields}
          cell={cell}
          hasMore={hasMore}
          isLoadingMore={isLoadingMore}
          laneValue={laneValue}
          loadedEntityCount={loadedEntityCount}
          onCreateTask={onCreateTask}
          onDropCard={onDropCard}
          onLoadMore={onLoadMore}
          onRenameEntity={onRenameEntity}
          properties={properties}
          selection={selection}
          workspaceId={workspaceId}
        />
      )}
      renderColumnHeader={({ column, count }) =>
        column.type === "group" ? (
          <WorkspaceKanbanColumnHeading
            column={column.group}
            count={count}
            onChangeColor={onChangeColumnColor}
            onHide={onHideColumn}
            onRename={onRenameColumn}
            onReorder={onReorderColumn}
          />
        ) : (
          <KanbanColumnHeader title={column.destination.label} meta={count} />
        )
      }
      renderLaneIdentity={({ group }) => <SubgroupIdentity group={group} />}
    />
  );
};

type WorkspaceKanbanSubgroupCellProps = {
  canCreateTask: boolean;
  canMoveCards: boolean;
  cardFields: string[];
  cell: KanbanBoardCell<WorkspaceEntity>;
  hasMore: boolean;
  isLoadingMore: boolean;
  laneValue: string | null;
  loadedEntityCount: number;
  onCreateTask: CreateTaskInCell;
  onDropCard: (
    cards: readonly KanbanDraggedCard[],
    columnValue: string,
    laneValue: string | null,
  ) => void;
  onLoadMore: () => void;
  onRenameEntity: (entityId: string, newName: string) => void;
  properties: WorkspaceProperty[];
  selection: KanbanSelection;
  workspaceId: string;
};

const WorkspaceKanbanSubgroupCell = ({
  canCreateTask,
  canMoveCards,
  cardFields,
  cell,
  hasMore,
  isLoadingMore,
  laneValue,
  loadedEntityCount,
  onCreateTask,
  onDropCard,
  onLoadMore,
  onRenameEntity,
  properties,
  selection,
  workspaceId,
}: WorkspaceKanbanSubgroupCellProps) => {
  const cellRef = useRef<HTMLDivElement>(null);
  const columnValue =
    cell.coordinate.column.type === "group"
      ? cell.coordinate.column.group.value
      : null;
  const isDragOver = useKanbanEntityDropTarget({
    elementRef: cellRef,
    enabled: canMoveCards,
    name: `${cell.coordinate.column.type === "group" ? cell.coordinate.column.group.label : cell.coordinate.column.destination.label}, ${cell.coordinate.lane.type === "group" ? cell.coordinate.lane.group.label : ""}`,
    onDrop: (cards) => {
      if (columnValue !== null) {
        onDropCard(cards, columnValue, laneValue);
      }
    },
  });

  return (
    <KanbanVirtualCell
      accent={
        cell.coordinate.column.type === "group"
          ? cell.coordinate.column.group.optionColor
          : undefined
      }
      active={isDragOver}
      // The cell keeps its own bounded scroll surface, so it is the scroll
      // container its pinned action sticks in: the board's header offset
      // would push the action down past the first cards.
      className="[--kanban-sticky-top:0px]"
      containerRef={cellRef}
      footer={
        columnValue !== null && canCreateTask ? (
          <CellQuickAdd
            columnValue={columnValue}
            laneValue={laneValue}
            onCreate={onCreateTask}
          />
        ) : null
      }
      footerPlacement="sticky-start"
      getRowKey={(entity) => entity.entityId}
      pagination={
        hasMore
          ? {
              type: KANBAN_VIRTUAL_CELL_PAGINATION.CURSOR,
              hasMore,
              loading: isLoadingMore,
              pageKey: loadedEntityCount,
              onRequestMore: onLoadMore,
            }
          : { type: KANBAN_VIRTUAL_CELL_PAGINATION.NONE }
      }
      renderRow={(entity) => (
        <KanbanCard
          cardFields={cardFields}
          draggable={canMoveCards}
          dragSubgroupValue={laneValue}
          entity={entity}
          onRename={onRenameEntity}
          properties={properties}
          selection={{ owner: selection, scope: cell.rows }}
          workspaceId={workspaceId}
        />
      )}
      rows={cell.rows}
    />
  );
};

type CellQuickAddProps = {
  columnValue: string;
  laneValue: string | null;
  onCreate: CreateTaskInCell;
};

const CellQuickAdd = ({
  columnValue,
  laneValue,
  onCreate,
}: CellQuickAddProps) => {
  const t = useTranslations();
  const quickAdd = useTaskQuickAdd(
    async (task) => await onCreate({ columnValue, laneValue }, task),
  );

  return (
    <>
      <TaskQuickAdd
        label={t("tasks.newTask")}
        layout="card"
        quickAdd={quickAdd}
      />
      <KanbanCellAction id={quickAdd.triggerId} onClick={quickAdd.open}>
        {t("tasks.newTask")}
      </KanbanCellAction>
    </>
  );
};

type WorkspaceKanbanColumnHeadingProps = {
  column: KanbanGroup;
  count: number;
  onChangeColor?:
    ((columnValue: string, color: OptionColor) => void) | undefined;
  onHide: (columnValue: string) => void;
  onRename?: ((columnValue: string, newValue: string) => void) | undefined;
  onReorder: (
    sourceValue: string,
    targetValue: string,
    edge: Edge | null,
  ) => void;
};

const WorkspaceKanbanColumnHeading = ({
  column,
  count,
  onChangeColor,
  onHide,
  onRename,
  onReorder,
}: WorkspaceKanbanColumnHeadingProps) => {
  const format = useFormatter();
  const headingRef = useRef<HTMLDivElement>(null);
  const dragHandleRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const columnValue = column.value;
  const canEdit = columnValue !== null;
  const { closestEdge, isDragging } = useKanbanColumnDrag({
    columnValue,
    dragHandleRef,
    elementRef: headingRef,
    name: column.label,
    onDrop: onReorder,
    reorderEnabled: canEdit,
  });

  return (
    <div
      className={cn(
        "group/column bg-muted-subtle relative w-full rounded-lg transition-opacity",
        isDragging && "opacity-40",
      )}
      ref={headingRef}
      style={kanbanColumnRestingStyle(column.color)}
    >
      {closestEdge && !isDragging && (
        <div
          className={cn(
            "bg-primary pointer-events-none absolute top-0 z-10 h-full w-0.5",
            closestEdge === "left" ? "-start-[7px]" : "-end-[7px]",
          )}
        />
      )}
      <KanbanColumnHeader
        actions={
          <KanbanColumnActions
            entityCount={count}
            onChangeColor={
              columnValue !== null && onChangeColor
                ? (color) => onChangeColor(columnValue, color)
                : undefined
            }
            onHideColumn={
              columnValue !== null ? () => onHide(columnValue) : undefined
            }
            optionColor={column.optionColor}
            title={column.label}
          />
        }
        dragHandle={
          canEdit ? (
            <div
              className="text-muted-foreground hover:text-foreground shrink-0 cursor-grab opacity-0 transition-opacity group-hover/column:opacity-100 pointer-coarse:opacity-100"
              ref={dragHandleRef}
            >
              <GripVerticalIcon className="size-3.5" />
            </div>
          ) : null
        }
        meta={format.number(count)}
        swatch={
          <KanbanColumnSwatch
            color={column.color}
            onSelect={(color) => {
              if (columnValue !== null) {
                onChangeColor?.(columnValue, color);
              }
            }}
            optionColor={column.optionColor}
            showPicker={columnValue !== null && onChangeColor !== undefined}
          />
        }
        title={
          <KanbanColumnTitle
            editing={editing}
            onEditingChange={setEditing}
            onRename={
              columnValue !== null && onRename
                ? (name) => onRename(columnValue, name)
                : undefined
            }
            title={column.label}
          />
        }
      />
    </div>
  );
};

const SubgroupIdentity = ({ group }: { group: KanbanGroup }) => {
  if (group.image !== undefined) {
    return (
      <UserIdentity
        as="span"
        avatarClassName="size-5 shrink-0 text-(length:--avatar-initials-xs)"
        className="max-w-80 gap-2"
        image={group.image}
        name={group.label}
        nameClassName="text-sm font-medium"
      />
    );
  }
  if (group.color) {
    return (
      <span className="flex max-w-80 items-center gap-2">
        <span
          className="size-2.5 shrink-0 rounded-full"
          style={colorDotStyle(group.color)}
        />
        <TruncatedText className="text-sm font-medium">
          {group.label}
        </TruncatedText>
      </span>
    );
  }
  return (
    <span className="flex max-w-80 items-center gap-2">
      <Rows3Icon className="text-muted-foreground size-4 shrink-0" />
      <TruncatedText className="text-sm font-medium">
        {group.label}
      </TruncatedText>
    </span>
  );
};
