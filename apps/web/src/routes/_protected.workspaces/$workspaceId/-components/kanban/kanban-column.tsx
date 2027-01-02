import { type RefObject, useRef, useState } from "react";

import type { Edge } from "@atlaskit/pragmatic-drag-and-drop-hitbox/types";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { ColorPicker, ColorPickerContent } from "@stll/ui/color-picker";
import { FaceLabelPending } from "@stll/ui/control-face";
import { DecisionBar } from "@stll/ui/decision-bar";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { EntityActions } from "@stll/ui/entity-actions";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  EllipsisVerticalIcon,
  FileUpIcon,
  GripVerticalIcon,
  HideIcon,
  PaletteIcon,
  PlusIcon,
  SquareCheckIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { KanbanCellAction, KanbanColumnHeader } from "@stll/ui/kanban";
import { KanbanColumnColorSwatch } from "@stll/ui/kanban-column-header-shell";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { Popover, PopoverPopup } from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";
import type {
  CalculationProperty,
  CalculationSelection,
} from "@stll/workspace-ui/calculations";
import {
  CalculationPicker,
  ColumnCalculation,
} from "@stll/workspace-ui/calculations";

import {
  TaskQuickAdd,
  useTaskQuickAdd,
} from "@/components/workspaces/tasks/task-quick-add";
import type { CreateTypedTask } from "@/components/workspaces/tasks/task-quick-add";
import { useColorPickerText } from "@/hooks/use-color-picker-text";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import { useFormatter } from "@/i18n/formatting-context";
import type { PropertyOptionColor } from "@/lib/api-contract";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceEntity, WorkspaceProperty } from "@/lib/types";
import { toCalculationValue } from "@/lib/workspaces/calculations";
import { EntryNameEditor } from "@/routes/_protected.workspaces/$workspaceId/-components/entry-name-editor";
import { KanbanCard } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-card";
import { KanbanCardsPending } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-card.pending";
import { kanbanColumnRestingStyle } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-column-tint.logic";
import type { KanbanSelection } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-selection";
import type { KanbanDraggedCard } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-selection.logic";
import {
  KANBAN_COLUMN_BODY_CLASS,
  KANBAN_COLUMN_CLASS,
  KANBAN_COLUMN_PLAIN_CLASS,
} from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-view.pending";
import {
  useKanbanColumnDrag,
  useKanbanEntityDropTarget,
} from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/use-kanban-drop-targets";
import { useWorkspaceCalculationLabels } from "@/routes/_protected.workspaces/$workspaceId/-hooks/use-workspace-calculation-labels";

const KANBAN_CARD_ESTIMATE_PX = 128;
const KANBAN_CARD_OVERSCAN = 8;

type KanbanColumnProps = {
  title: string;
  columnValue: string | null;
  entities: WorkspaceEntity[];
  /**
   * Whether the column's first page is still on its way: the header shows a
   * bar where the count goes (never a count of 0 it would take back) and the
   * column shows card placeholders where its cards go.
   */
  entitiesPending?: boolean | undefined;
  workspaceId: string;
  color?: string | undefined;
  optionColor?: PropertyOptionColor | undefined;
  cardFields?: string[] | undefined;
  properties?: WorkspaceProperty[] | undefined;
  onDrop: (cards: readonly KanbanDraggedCard[]) => void;
  /** The board's card selection; omit on a board without one. */
  selection?: KanbanSelection | undefined;
  onFileUpload?: ((files: File[]) => void) | undefined;
  onChangeColor?: ((color: PropertyOptionColor) => void) | undefined;
  onRenameColumn?: ((newName: string) => void) | undefined;
  onRenameEntity?: ((entityId: string, newName: string) => void) | undefined;
  onHideColumn?: (() => void) | undefined;
  onCreate?: CreateTypedTask | undefined;
  onDeleteAll?: (() => void) | undefined;
  hasMore?: boolean | undefined;
  isLoadingMore?: boolean | undefined;
  onLoadMore?: (() => void) | undefined;
  onReorderColumn?:
    | ((sourceValue: string, targetValue: string, edge: Edge | null) => void)
    | undefined;
  /** When true, the column footer shows "+ New todo" instead of file upload. */
  taskOnly?: boolean | undefined;
  /**
   * What the view shows in every column header, and how a reader changes it.
   * One object rather than three optional props: a selection list without a
   * change handler, or either without the properties to choose from, is not a
   * state this column can render.
   */
  calculations?: KanbanCalculations | undefined;
};

type FollowListEndOptions = {
  isFollowing: boolean;
  /** A change in either scrolls to the new end. A saved line turns into a
      card, so their sum would hide that. */
  cards: number;
  lines: number;
};

/** Keeps the end of the list in view while tasks are typed there. */
const useFollowListEnd = (
  listRef: RefObject<HTMLElement | null>,
  { isFollowing, cards, lines }: FollowListEndOptions,
) => {
  useExternalSyncEffect(() => {
    if (isFollowing) {
      listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
    }
  }, [isFollowing, cards, lines, listRef]);
};

export const KanbanColumn = ({
  title,
  columnValue,
  entities,
  entitiesPending = false,
  workspaceId,
  color,
  optionColor,
  cardFields,
  properties,
  onDrop,
  onFileUpload,
  onChangeColor,
  onRenameColumn,
  onRenameEntity,
  onHideColumn,
  onCreate,
  onDeleteAll,
  hasMore,
  isLoadingMore,
  onLoadMore,
  onReorderColumn,
  taskOnly,
  calculations,
  selection,
}: KanbanColumnProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const columnRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragHandleRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const quickAdd = useTaskQuickAdd(async (task) => await onCreate?.(task));

  const cardVirtualizer = useVirtualizer({
    count: entities.length,
    estimateSize: () => KANBAN_CARD_ESTIMATE_PX,
    getItemKey: (index) => entities.at(index)?.entityId ?? index,
    getScrollElement: () => scrollRef.current,
    overscan: KANBAN_CARD_OVERSCAN,
  });
  const virtualCards = cardVirtualizer.getVirtualItems();
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);

  useExternalSyncEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    const scrollRoot = scrollRef.current;
    if (!hasMore || isLoadingMore || !onLoadMore || !sentinel || !scrollRoot) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.at(-1)?.isIntersecting) {
          onLoadMore();
        }
      },
      { root: scrollRoot, rootMargin: "200px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [entities.length, hasMore, isLoadingMore, onLoadMore]);

  useFollowListEnd(scrollRef, {
    // Not with more pages to come: each would load and pull the next.
    isFollowing: quickAdd.isOpen && !hasMore,
    cards: entities.length,
    lines: quickAdd.typed.length,
  });

  const isDraggable = columnValue !== null && onReorderColumn !== undefined;
  // The card target sits on the card body, not the column root: the column
  // root already carries the column-reorder target below, and the element
  // adapter keeps one target per element, so a second registration on the
  // same node replaces the first and cards can no longer land (or highlight)
  // there. Nested targets compose: a card drag matches the body, a column
  // drag falls through to the root.
  const isEntityDragOver = useKanbanEntityDropTarget({
    elementRef: scrollRef,
    name: title,
    onDrop,
  });
  const { closestEdge: closestColumnEdge, isDragging } = useKanbanColumnDrag({
    columnValue,
    dragHandleRef,
    elementRef: columnRef,
    name: title,
    onDrop: onReorderColumn,
    reorderEnabled: isDraggable,
  });

  const { isDropTarget, isInnerActive } = useExternalFileDrop({
    exceptionScope: {
      type: "handler",
      handlerId: "KanbanColumn.useExternalFileDrop",
    },
    externalRef: columnRef,
    enabled: !!onFileUpload,
    onDrop: (files) => onFileUpload?.(files),
  });
  const isFileDragOver = isDropTarget && !isInnerActive;

  const handleColorSelect = (value: string) => {
    onChangeColor?.(value);
  };

  // Drag-over emphasis reads the column's own colour when it has one, so the
  // frame that says "drop here" carries the same identity as the swatch
  // instead of a generic highlight; a colourless column keeps that generic
  // highlight unchanged.
  const isColumnActive = isFileDragOver || isEntityDragOver;
  const activeAccentBackground =
    isColumnActive && color
      ? `color-mix(in srgb, ${color} 22%, var(--background))`
      : undefined;
  const activeAccentRing =
    isColumnActive && color
      ? `0 0 0 2px color-mix(in srgb, ${color} 55%, transparent)`
      : undefined;

  // Its place depends on whether the column holds cards, so it waits for them
  // rather than jump from the foot to the head of an empty column.
  const taskFooterPlacement = entities.length === 0 ? "start" : "end";
  const taskFooter =
    taskOnly && onCreate && !entitiesPending ? (
      <div
        className={cn(
          "pb-2",
          taskFooterPlacement === "end" && "px-2",
          // In an empty column it starts right under the header, over the
          // body's own padding, or under the line being typed.
          taskFooterPlacement === "start" &&
            (quickAdd.isShown ? "mt-1" : "-mt-2"),
        )}
      >
        <KanbanCellAction id={quickAdd.triggerId} onClick={quickAdd.open}>
          {t("tasks.newTask")}
        </KanbanCellAction>
      </div>
    ) : null;

  return (
    <div
      className={cn(
        KANBAN_COLUMN_CLASS,
        KANBAN_COLUMN_PLAIN_CLASS,
        isColumnActive && !color && "bg-primary/5 ring-primary/50 ring-2",
        isDragging && "opacity-40",
      )}
      // A stable hook for the card drag-over state that does not depend on
      // the Tailwind classes above (which also flip for a file drag).
      data-drag-over={isEntityDragOver ? "true" : "false"}
      ref={columnRef}
      style={{
        ...kanbanColumnRestingStyle(color),
        ...(activeAccentBackground
          ? { backgroundColor: activeAccentBackground }
          : undefined),
        ...(activeAccentRing ? { boxShadow: activeAccentRing } : undefined),
      }}
    >
      {closestColumnEdge && !isDragging && (
        <div
          className={cn(
            "bg-primary pointer-events-none absolute top-0 z-10 flex h-full w-0.5 flex-col items-center",
            closestColumnEdge === "left" ? "-left-[9px]" : "-right-[9px]",
          )}
        >
          <div className="bg-primary -mt-0.5 size-2 rounded-full" />
        </div>
      )}
      <KanbanColumnHeader
        actions={
          <KanbanColumnActions
            entityCount={entities.length}
            onChangeColor={onChangeColor}
            onDeleteAll={onDeleteAll}
            onHideColumn={onHideColumn}
            optionColor={optionColor}
            title={title}
          />
        }
        dragHandle={
          isDraggable ? (
            <div
              className="text-muted-foreground hover:text-foreground shrink-0 cursor-grab opacity-0 transition-opacity group-hover/column:opacity-100 pointer-coarse:opacity-100"
              ref={dragHandleRef}
            >
              <GripVerticalIcon className="size-3.5" />
            </div>
          ) : null
        }
        calculation={
          // Drawn whenever the view has something to show or something to
          // choose: a saved total is visible to a reader who cannot change it.
          calculations &&
          (calculations.selections.length > 0 ||
            (calculations.onChange && calculations.properties.length > 0)) ? (
            <ColumnCalculations
              calculations={calculations}
              entities={entities}
            />
          ) : null
        }
        meta={(() => {
          if (editing) {
            return undefined;
          }
          if (entitiesPending) {
            return <FaceLabelPending className="w-3" />;
          }
          return format.number(entities.length);
        })()}
        swatch={
          <KanbanColumnSwatch
            color={color}
            onSelect={handleColorSelect}
            optionColor={optionColor}
            showPicker={onChangeColor !== undefined}
          />
        }
        title={
          <KanbanColumnTitle
            editing={editing}
            onEditingChange={setEditing}
            onRename={onRenameColumn}
            title={title}
          />
        }
      />
      <EntityActions
        actions={
          onCreate
            ? [
                {
                  label: t("tasks.newTask"),
                  icon: <SquareCheckIcon />,
                  onClick: quickAdd.open,
                },
              ]
            : []
        }
        label={t("tasks.newTask")}
        render={
          <div
            className={KANBAN_COLUMN_BODY_CLASS}
            // Without a "New task" button the field opens from this column's
            // menu, and the keyboard comes back here.
            id={taskFooter === null ? quickAdd.triggerId : undefined}
            ref={scrollRef}
            tabIndex={-1}
          />
        }
      >
        {isFileDragOver && (
          <div className="border-primary/40 bg-primary/5 text-muted-foreground mb-2 flex items-center gap-2 rounded-lg border border-dashed p-3 text-xs">
            <FileUpIcon className="text-primary/60 size-4 shrink-0" />
            {t("workspaces.dropToUploadFiles")}
          </div>
        )}
        {entitiesPending && <KanbanCardsPending />}
        <div
          className="relative"
          style={{ height: cardVirtualizer.getTotalSize() }}
        >
          {virtualCards.map((virtualCard) => {
            const entity = entities.at(virtualCard.index);
            if (!entity) {
              return null;
            }

            return (
              <div
                className="absolute inset-x-0 top-0 pb-2"
                data-index={virtualCard.index}
                key={entity.entityId}
                ref={cardVirtualizer.measureElement}
                style={{ transform: `translateY(${virtualCard.start}px)` }}
              >
                <KanbanCard
                  cardFields={cardFields}
                  entity={entity}
                  onRename={onRenameEntity}
                  properties={properties}
                  selection={
                    selection
                      ? { owner: selection, scope: entities }
                      : undefined
                  }
                  workspaceId={workspaceId}
                />
              </div>
            );
          })}
          <div
            className="absolute inset-x-0 bottom-0 h-px"
            ref={loadMoreSentinelRef}
          />
        </div>
        {/* Under the last card, where the saved task will stand. Sticky, so a
            long column that grows while loading never carries it out of view. */}
        <TaskQuickAdd
          className="sticky bottom-0 z-10"
          label={t("tasks.newTask")}
          layout="card"
          quickAdd={quickAdd}
        />
        {taskFooterPlacement === "start" ? taskFooter : null}
      </EntityActions>
      {taskFooterPlacement === "end" ? taskFooter : null}
      {!taskOnly && onFileUpload && (
        <div className="border-t p-2">
          <Button
            className="w-full gap-1"
            onClick={() =>
              openFilePicker({
                accept: "*/*",
                multiple: true,
                onPick: (files) => onFileUpload(files),
              })
            }
            size="xs"
            variant="ghost"
          >
            <PlusIcon className="size-3" />
            {t("workspaces.kanban.uploadDocument")}
          </Button>
        </div>
      )}
    </div>
  );
};

type KanbanColumnActionsProps = {
  entityCount: number;
  title: string;
  onChangeColor?: ((color: PropertyOptionColor) => void) | undefined;
  onDeleteAll?: (() => void) | undefined;
  onHideColumn?: (() => void) | undefined;
  optionColor?: PropertyOptionColor | undefined;
};

/** The canonical column menu shared by flat and subgrouped boards. */
export const KanbanColumnActions = ({
  entityCount,
  onChangeColor,
  onDeleteAll,
  onHideColumn,
  optionColor,
  title,
}: KanbanColumnActionsProps) => {
  const t = useTranslations();
  const colorPickerText = useColorPickerText();
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [deleteAllOpen, setDeleteAllOpen] = useState(false);
  const hasActions = onChangeColor ?? onHideColumn ?? onDeleteAll;
  if (!hasActions) {
    return null;
  }

  const handleColorSelect = (value: string) => {
    // SAFETY: the default preset values match PropertyOptionColor names.
    onChangeColor?.(value);
  };

  return (
    <>
      <Menu>
        <MenuTrigger
          aria-label={t("common.actions")}
          render={
            <Button ref={menuTriggerRef} size="icon-xs" variant="ghost" />
          }
        >
          <EllipsisVerticalIcon />
        </MenuTrigger>
        <MenuPopup>
          {onChangeColor && (
            <MenuItem onClick={() => setColorPickerOpen(true)}>
              <PaletteIcon />
              {t("common.changeColor")}
            </MenuItem>
          )}
          {onHideColumn && (
            <MenuItem onClick={onHideColumn}>
              <HideIcon />
              {t("workspaces.kanban.hideColumn")}
            </MenuItem>
          )}
          {onDeleteAll && entityCount > 0 && (
            <MenuItem
              onClick={() => setDeleteAllOpen(true)}
              variant="destructive"
            >
              <Trash2Icon />
              {t("workspaces.kanban.deleteAll")}
            </MenuItem>
          )}
        </MenuPopup>
      </Menu>
      {/* Outside the menu so the menu can close under the picker. */}
      {onChangeColor && (
        <Popover modal onOpenChange={setColorPickerOpen} open={colorPickerOpen}>
          <PopoverPopup anchor={menuTriggerRef} padding="xs" side="right">
            <ColorPickerContent
              columns={9}
              onSelect={handleColorSelect}
              presets={colorPickerText.optionPresets}
              value={optionColor}
            />
          </PopoverPopup>
        </Popover>
      )}
      {/* Outside the menu so the menu can close under the confirmation. */}
      {onDeleteAll && entityCount > 0 && (
        <AlertDialog onOpenChange={setDeleteAllOpen} open={deleteAllOpen}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("workspaces.kanban.deleteAll")}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t("workspaces.kanban.deleteAllConfirm", {
                  count: entityCount,
                  column: title,
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <DecisionBar
                footer
                cancel={
                  <AlertDialogClose render={<Button variant="outline" />}>
                    {t("common.cancel")}
                  </AlertDialogClose>
                }
                main={
                  <AlertDialogClose
                    render={
                      <Button onClick={onDeleteAll} variant="destructive" />
                    }
                  >
                    {t("workspaces.kanban.deleteAll")}
                  </AlertDialogClose>
                }
              />
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </>
  );
};

type ColumnTitleProps = {
  title: string;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  /** Omitted when the column's name is not the reader's to change. */
  onRename?: ((name: string) => void) | undefined;
};

/**
 * The column's name: the editor while it is being renamed, a button when
 * renaming is offered, and plain text otherwise — a button that does nothing
 * is still a tab stop, and reaching it and pressing Enter would answer with
 * silence.
 */
export const KanbanColumnTitle = ({
  title,
  editing,
  onEditingChange,
  onRename,
}: ColumnTitleProps) => {
  if (!onRename) {
    return (
      <TruncatedText className="text-sm font-medium whitespace-pre">
        {title}
      </TruncatedText>
    );
  }

  if (editing) {
    return (
      <EntryNameEditor
        className="flex-1"
        name={title}
        onClose={() => onEditingChange(false)}
        onRename={onRename}
      />
    );
  }

  return (
    <Button
      className="flex min-w-0 shrink overflow-hidden"
      onClick={() => onEditingChange(true)}
      variant="plain"
    >
      <TruncatedText className="text-sm font-medium whitespace-pre">
        {title}
      </TruncatedText>
    </Button>
  );
};

type ColumnSwatchProps = {
  color?: string | undefined;
  optionColor?: PropertyOptionColor | undefined;
  showPicker: boolean;
  onSelect: (color: string) => void;
};

/** The column's colour dot, and the picker behind it when it is editable. */
export const KanbanColumnSwatch = ({
  color,
  optionColor,
  showPicker,
  onSelect,
}: ColumnSwatchProps) => {
  const t = useTranslations();
  const colorPickerText = useColorPickerText();

  if (color === undefined) {
    return null;
  }

  if (!showPicker) {
    return <KanbanColumnColorSwatch color={color} />;
  }

  return (
    <ColorPicker
      onSelect={onSelect}
      presets={colorPickerText.optionPresets}
      side="bottom"
      trigger={
        <Button
          aria-label={t("common.changeColor")}
          className="flex shrink-0"
          shape="round"
          variant="plain"
        >
          <KanbanColumnColorSwatch color={color} />
        </Button>
      }
      value={optionColor}
    />
  );
};

/**
 * What a board's columns add up to, and how a reader changes it.
 *
 * `onChange` is optional because reading a total and choosing one are separate
 * rights: someone who may not edit the view still sees what its columns add up
 * to, and simply gets no picker.
 */
export type KanbanCalculations = {
  selections: readonly CalculationSelection[];
  properties: readonly CalculationProperty[];
  onChange?: ((next: CalculationSelection[]) => void) | undefined;
};

type ColumnCalculationsProps = {
  entities: WorkspaceEntity[];
  calculations: KanbanCalculations;
};

/**
 * What the column adds up to, plus the control that chooses it. The control
 * stays out of the way until the column is hovered or something inside it takes
 * focus, so the header reads as a heading rather than a toolbar.
 */
export const ColumnCalculations = ({
  entities,
  calculations: { selections, properties, onChange },
}: ColumnCalculationsProps) => {
  const labels = useWorkspaceCalculationLabels();

  return (
    <span className="flex min-w-0 shrink-0 items-center gap-1">
      {selections.map((selection) => (
        <ColumnCalculation
          key={selection.propertyId}
          kind={selection.kind}
          labels={labels}
          values={entities.map((entity) =>
            toCalculationValue(
              entity.fields[toSafeId<"property">(selection.propertyId)],
            ),
          )}
        />
      ))}
      {onChange && properties.length > 0 && (
        <span className="opacity-0 transition-opacity group-hover/column:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          <CalculationPicker
            labels={labels}
            onChange={onChange}
            properties={properties}
            selections={selections}
          />
        </span>
      )}
    </span>
  );
};
