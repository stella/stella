import { memo, useRef, useState } from "react";
import type React from "react";

import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { flexRender } from "@tanstack/react-table";
import { row_getIsSelected } from "@tanstack/react-table/static-functions";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/react/shallow";

import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { ChevronRightIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { withDragAnnouncementData } from "@/components/drag-and-drop-live-region.logic";
import { renderDragPreview } from "@/components/drag-preview";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { InspectorTab } from "@/components/inspector/inspector-tabs-store";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import {
  getEntityName,
  getFirstFile,
} from "@/components/workspaces/entity-utils";
import { getOcrSource } from "@/components/workspaces/row-actions.logic";
import type { TableRowRenderInput } from "@/components/workspaces/table/row-host";
import {
  FirstLineStrut,
  ROW_FIRST_LINE,
  SelectRowContent,
} from "@/components/workspaces/table/select-row-content";
import type {
  TableCell,
  TableColumn,
  TableRow,
  TableTreeNode,
} from "@/components/workspaces/table/types";
import {
  WorkspaceGridCell,
  WorkspaceGridRow,
} from "@/components/workspaces/table/workspace-grid";
import { getOrderedCells } from "@/components/workspaces/table/workspace-grid-order";
import { AddPropertyCell } from "@/components/workspaces/table/workspace-table/end-fillers";
import {
  PinnedBoundary,
  RowEndFillerCell,
} from "@/components/workspaces/table/workspace-table/internals";
import {
  addPropertyColId,
  getGridPinningStyles,
  isPinnedBoundaryColumn,
  selectColId,
} from "@/components/workspaces/table/workspace-table/internals-helpers";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { draggable } from "@/lib/drag-and-drop/element-registration";
import { toSafeId } from "@/lib/safe-id";
import type { PropertyId } from "@/lib/types";
import { ENTITY_DRAG_TYPE } from "@/lib/workspaces/drag-constants";
import type { TableContentMode } from "@/lib/workspaces/table-store";
import {
  EntryNameEditor,
  FileNameEditor,
} from "@/routes/_protected.workspaces/$workspaceId/-components/entry-name-editor";
import {
  inspectorTabForEntity,
  useInspectorFlash,
} from "@/routes/_protected.workspaces/$workspaceId/-components/hooks/use-inspector-flash";
import { RowActions } from "@/routes/_protected.workspaces/$workspaceId/-components/row-actions";
import type { VirtualAnchor } from "@/routes/_protected.workspaces/$workspaceId/-components/row-actions";
import {
  ReviewableTableCell,
  TableCellOpen,
} from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-cell-engagement";
import { VersionOrNewFileDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/version-or-new-file-dialog";
import { useVersionOrNewFileDrop } from "@/routes/_protected.workspaces/$workspaceId/-hooks/use-version-or-new-file-drop";

// Matter cells hold editable values, whose text sits inside a py-1 control.
// The number cell, every value cell and the folder name read this one key, so
// short content (a file chip, a placeholder) centres on the same line.
const FIRST_LINE = "control";

const shouldIgnoreRowExpansionClick = (target: EventTarget) => {
  if (!(target instanceof HTMLElement)) {
    return true;
  }

  if (target.closest("[data-open-expanded-cell]")) {
    return false;
  }

  return Boolean(
    target.closest(
      "button, a, input, textarea, select, [role='button'], [role='checkbox'], [data-row-expansion-ignore], [data-slot='select-trigger']",
    ),
  );
};

/** What right-clicking a cell opens: the row's or the cell's menu, or none. */
type CellContextMenuTarget =
  { type: "menu"; propertyId: PropertyId | null } | { type: "native" };

const getCellContextMenuTarget = (
  column: TableColumn,
): CellContextMenuTarget => {
  const contextMenu =
    column.columnDef.meta?.contextMenu ??
    panic(`Entity column ${column.id} declares no context menu`);
  switch (contextMenu) {
    case "native":
      return { type: "native" };
    case "row":
      return { type: "menu", propertyId: null };
    case "cell":
      return { type: "menu", propertyId: toSafeId<"property">(column.id) };
    default:
      contextMenu satisfies never;
      return panic(`Unhandled context menu: ${String(contextMenu)}`);
  }
};

const cellProperty = (entity: TableTreeNode, tab: InspectorTab | undefined) =>
  tab?.type === "pdf"
    ? (Object.values(entity.fields).find(
        (field) => field?.id === (tab.justificationFieldId ?? null),
      )?.propertyId ??
      tab.propertyId ??
      null)
    : null;

// -- Draggable table row --

/** What the shell hands every row, plus what only the entity host knows. */
export type DraggableRowProps = TableRowRenderInput & {
  workspaceId: string;
  isEditing: boolean;
  onRename: (entityId: string, newName: string) => void;
  onStartEditing: (entityId: string) => void;
  onStopEditing: () => void;
};

const areDraggableRowPropsEqual = (
  prev: DraggableRowProps,
  next: DraggableRowProps,
): boolean =>
  prev.row === next.row &&
  prev.index === next.index &&
  prev.rowLabel === next.rowLabel &&
  prev.selectionLabel === next.selectionLabel &&
  prev.renderColumns === next.renderColumns &&
  prev.addPropertyColumn === next.addPropertyColumn &&
  prev.table.atoms === next.table.atoms &&
  prev.workspaceId === next.workspaceId &&
  prev.contentMode === next.contentMode &&
  prev.isEditing === next.isEditing &&
  prev.isExpanded === next.isExpanded &&
  prev.isSelected === next.isSelected &&
  prev.expandedCellId === next.expandedCellId &&
  prev.hasExpandedTableCell === next.hasExpandedTableCell &&
  prev.lastSelectedIndex === next.lastSelectedIndex &&
  prev.measureElement === next.measureElement &&
  prev.onRename === next.onRename &&
  prev.onStartEditing === next.onStartEditing &&
  prev.onStopEditing === next.onStopEditing &&
  prev.onToggleExpandedCell === next.onToggleExpandedCell;

const useRowInspector = (
  entity: TableTreeNode,
  rowRef: React.RefObject<HTMLDivElement | null>,
  visibleCells: TableCell[],
) => {
  const rowState = useInspectorTabsStore(
    useShallow((state) => {
      const tab = inspectorTabForEntity(state, entity.entityId);
      return {
        activeEntityId: tab?.type === "pdf" ? tab.entityId : null,
        activeRow:
          tab?.type === "task" ||
          (tab?.type === "pdf" && cellProperty(entity, tab) === null),
      };
    }),
  );

  useInspectorFlash(entity.entityId, rowRef, (rowElement, tab) => {
    const property = cellProperty(entity, tab);
    if (property === null) {
      return rowElement;
    }
    const cellIndex = visibleCells.findIndex(
      (cell) => cell.column.id === property,
    );
    return cellIndex === -1 ? null : rowElement.children.item(cellIndex);
  });

  return rowState;
};

export const DraggableRow = memo(
  ({
    row,
    index,
    rowLabel,
    renderColumns,
    addPropertyColumn,
    table,
    workspaceId,
    contentMode,
    isEditing,
    isExpanded,
    isSelected: selected,
    expandedCellId,
    hasExpandedTableCell,
    lastSelectedIndex,
    measureElement,
    onRename,
    onStartEditing,
    onStopEditing,
    onToggleExpandedCell,
  }: DraggableRowProps) => {
    const rowRef = useRef<HTMLDivElement>(null);
    // Stable ref callback so React doesn't re-run TanStack Virtual's
    // measureElement on every render.
    const setRowRef = (element: HTMLDivElement | null) => {
      rowRef.current = element;
      measureElement(element);
    };
    const [bulkEntities, setBulkEntities] = useState<
      TableTreeNode[] | undefined
    >(undefined);
    const [contextOpen, setContextOpen] = useState(false);
    const [contextAnchor, setContextAnchor] = useState<VirtualAnchor | null>(
      null,
    );
    const [contextPropertyId, setContextPropertyId] =
      useState<PropertyId | null>(null);
    const entity = row.original;
    const isFolder = entity.kind === "folder";
    const isTask = entity.kind === "task";
    const isFocusedExpansionRow = expandedCellId !== null;
    const isMutedByExpandedCell =
      hasExpandedTableCell && !isFocusedExpansionRow;
    const visibleCells = getOrderedCells(row.getVisibleCells(), renderColumns);
    const addPropertyCell = addPropertyColumn
      ? row
          .getVisibleCells()
          .find((cell) => cell.column.id === addPropertyColumn.id)
      : undefined;
    const name = getEntityName(entity);
    const file = getFirstFile(entity);
    const { activeEntityId, activeRow } = useRowInspector(
      entity,
      rowRef,
      visibleCells,
    );

    const { isDropTarget, pendingDrop } = useVersionOrNewFileDrop({
      entity,
      workspaceId,
      rowRef,
    });

    const getBulkSelectedEntities = () => {
      const selectedRows = table.getSelectedRowModel().rows;
      if (!row_getIsSelected(row) || selectedRows.length <= 1) {
        return undefined;
      }
      return selectedRows.map((selectedRow) => selectedRow.original);
    };

    const openContextMenu = (
      e: React.MouseEvent,
      propertyId: PropertyId | null,
    ) => {
      e.preventDefault();
      e.stopPropagation();
      setBulkEntities(getBulkSelectedEntities());
      setContextPropertyId(propertyId);
      setContextAnchor({
        getBoundingClientRect: () => new DOMRect(e.clientX, e.clientY, 0, 0),
      });
      // Defer to the next frame so the trailing pointerup from the
      // right-click doesn't immediately count as an outside-click and
      // dismiss the menu that the contextmenu just opened.
      requestAnimationFrame(() => setContextOpen(true));
    };

    const handleContextMenu = (e: React.MouseEvent) => openContextMenu(e, null);

    const handleCellContextMenu = (
      e: React.MouseEvent,
      column: TableColumn,
    ) => {
      const target = getCellContextMenuTarget(column);
      if (target.type === "native") {
        // Keep the browser's menu, and keep the row from opening its own.
        e.stopPropagation();
        return;
      }
      openContextMenu(e, target.propertyId);
    };

    const handleRowClick = (e: React.MouseEvent) => {
      if (!isTask || shouldIgnoreRowExpansionClick(e.target)) {
        return;
      }

      useInspectorTabsStore.getState().openTask({
        taskId: entity.entityId,
        workspaceId,
        label: name,
      });
    };

    const toggleExpandedCell = (columnId: string, mode?: "toggle" | "open") => {
      onToggleExpandedCell(entity.entityId, columnId, mode);
    };

    const handleCellClick = (
      event: React.MouseEvent,
      columnId: string,
      canExpandCell: boolean,
    ) => {
      if (!canExpandCell || shouldIgnoreRowExpansionClick(event.target)) {
        return;
      }

      event.stopPropagation();
      toggleExpandedCell(
        columnId,
        event.target instanceof Element &&
          event.target.closest("[data-open-expanded-cell]")
          ? "open"
          : "toggle",
      );
    };

    const selectCellContent = (
      <SelectRowContent
        firstLine={FIRST_LINE}
        index={index}
        label={rowLabel}
        lastSelectedIndex={lastSelectedIndex}
        row={row}
        table={table}
      />
    );

    const rowActions = (
      <span className="sr-only pointer-coarse:not-sr-only pointer-coarse:-my-2 pointer-coarse:shrink-0">
        <RowActions
          anchor={contextAnchor}
          entity={entity}
          ocrSource={
            getOcrSource({
              fields: entity.fields,
              propertyId: contextPropertyId,
            }) ?? undefined
          }
          onOpenChange={(open) => {
            if (open) {
              setBulkEntities(getBulkSelectedEntities());
            }
            setContextOpen(open);
            if (!open) {
              setContextAnchor(null);
              setContextPropertyId(null);
              setBulkEntities(undefined);
            }
          }}
          onRename={
            isFolder || (entity.kind === "document" && file)
              ? () => onStartEditing(entity.entityId)
              : undefined
          }
          open={contextOpen}
          selectedEntities={contextOpen ? bulkEntities : undefined}
          cellMetadataTarget={
            contextPropertyId
              ? {
                  propertyId: contextPropertyId,
                  metadata: entity.cellMetadata[contextPropertyId],
                }
              : null
          }
          triggerClassName="size-11 min-h-11 min-w-11 opacity-0! transition-opacity group-hover/row:opacity-100! pointer-coarse:opacity-100! focus-visible:opacity-100!"
          workspaceId={workspaceId}
        />
      </span>
    );

    useExternalSyncEffect(() => {
      const el = rowRef.current;
      if (!el) {
        return undefined;
      }

      return draggable({
        element: el,
        getInitialData: () =>
          withDragAnnouncementData(
            {
              type: ENTITY_DRAG_TYPE,
              entityId: entity.entityId,
              entityIds: [entity.entityId],
              entities: [
                {
                  entityId: entity.entityId,
                  name,
                  kind: entity.kind,
                  mimeType: file?.mimeType ?? null,
                  parentId: entity.parentId ?? null,
                },
              ],
            },
            name,
          ),
        onGenerateDragPreview: ({ nativeSetDragImage }) => {
          setCustomNativeDragPreview({
            nativeSetDragImage,
            render: ({ container }) =>
              renderDragPreview(container, {
                name,
                kind: entity.kind,
                mimeType: file?.mimeType ?? null,
              }),
          });
        },
      });
    }, [entity.entityId, entity.kind, entity.parentId, name, file?.mimeType]);

    if (isFolder && visibleCells.length > 2) {
      return (
        <FolderTableRow
          activeEntityId={activeEntityId}
          addPropertyCell={addPropertyCell}
          entity={entity}
          isEditing={isEditing}
          isExpanded={isExpanded}
          isMutedByExpandedCell={isMutedByExpandedCell}
          onRowContextMenu={handleContextMenu}
          onRename={onRename}
          onStartEditing={onStartEditing}
          onStopEditing={onStopEditing}
          index={index}
          ref={setRowRef}
          renderColumns={renderColumns}
          row={row}
          selectCellContent={selectCellContent}
          rowActions={rowActions}
          selected={selected}
          visibleCells={visibleCells}
        />
      );
    }

    return (
      <>
        <WorkspaceGridRow
          aria-rowindex={index + 2}
          aria-selected={selected}
          className={cn(
            "transition-opacity duration-150",
            contentMode === "tight" && TOOLBAR_ROW_HEIGHT,
            isTask && "cursor-pointer",
            isFocusedExpansionRow && "z-20",
            isMutedByExpandedCell && "opacity-[0.92] hover:opacity-100",
          )}
          data-active={activeRow || undefined}
          data-drop-target={isDropTarget || undefined}
          data-index={index}
          data-state={selected ? "selected" : undefined}
          key={row.id}
          onClick={containedEventHandler(handleRowClick)}
          onContextMenu={containedEventHandler(handleContextMenu)}
          ref={setRowRef}
        >
          <DataRowCells
            rename={
              isEditing && file
                ? {
                    propertyId: file.propertyId,
                    editor: (
                      <FileNameEditor
                        name={name}
                        onClose={onStopEditing}
                        onRename={(typed) => onRename(entity.entityId, typed)}
                      />
                    ),
                  }
                : null
            }
            expandedCellId={expandedCellId}
            contentMode={contentMode}
            hasExpandedCell={isFocusedExpansionRow}
            onCellClick={handleCellClick}
            onCellContextMenu={handleCellContextMenu}
            selectCellContent={selectCellContent}
            rowActions={rowActions}
            selected={selected}
            visibleCells={visibleCells}
          />
          <RowEndFillerCell
            actions={rowActions}
            addPropertyColumn={addPropertyColumn}
            renderColumns={renderColumns}
            selected={selected}
          />
          <AddPropertyCell
            cell={addPropertyCell}
            renderColumns={renderColumns}
            selected={selected}
          />
        </WorkspaceGridRow>
        {pendingDrop && <VersionOrNewFileDialog {...pendingDrop} />}
      </>
    );
  },
  areDraggableRowPropsEqual,
);

type FolderTableRowProps = {
  activeEntityId: string | null;
  addPropertyCell: TableCell | undefined;
  entity: TableTreeNode;
  index: number;
  isEditing: boolean;
  isExpanded: boolean;
  isMutedByExpandedCell: boolean;
  onRowContextMenu: (event: React.MouseEvent) => void;
  onRename: (entityId: string, newName: string) => void;
  onStartEditing: (entityId: string) => void;
  onStopEditing: () => void;
  ref: (element: HTMLDivElement | null) => void;
  renderColumns: TableColumn[];
  row: TableRow;
  selectCellContent: React.ReactNode;
  rowActions: React.ReactNode;
  selected: boolean;
  visibleCells: TableCell[];
};

const FolderTableRow = ({
  activeEntityId,
  addPropertyCell,
  entity,
  index,
  isEditing,
  isExpanded,
  isMutedByExpandedCell,
  onRowContextMenu,
  onRename,
  onStartEditing,
  onStopEditing,
  ref,
  renderColumns,
  row,
  selectCellContent,
  rowActions,
  selected,
  visibleCells,
}: FolderTableRowProps) => {
  const selectCell = visibleCells[0];
  const nameCell = visibleCells[1];
  if (!selectCell || !nameCell) {
    return null;
  }

  return (
    <WorkspaceGridRow
      aria-rowindex={index + 2}
      aria-selected={selected}
      className={cn(
        "transition-opacity duration-150",
        TOOLBAR_ROW_HEIGHT,
        isMutedByExpandedCell && "opacity-[0.92] hover:opacity-100",
      )}
      data-active={entity.entityId === activeEntityId || undefined}
      data-index={index}
      data-state={selected ? "selected" : undefined}
      key={row.id}
      onContextMenu={containedEventHandler(onRowContextMenu)}
      ref={ref}
    >
      <WorkspaceGridCell
        aria-colindex={1}
        className={cn(
          isPinnedBoundaryColumn(selectCell.column) && "border-e-0",
        )}
        data-state={selected ? "selected" : undefined}
        key={selectCell.id}
        style={{
          gridColumn: 1,
          ...getGridPinningStyles(selectCell.column),
        }}
      >
        <PinnedBoundary column={selectCell.column} />
        {selectCellContent}
      </WorkspaceGridCell>
      <WorkspaceGridCell
        aria-colindex={2}
        className={cn(
          "cursor-pointer",
          isPinnedBoundaryColumn(nameCell.column) && "border-e-0",
        )}
        data-state={selected ? "selected" : undefined}
        key={nameCell.id}
        onClick={() => row.toggleExpanded()}
        style={{
          gridColumn: 2,
          ...getGridPinningStyles(nameCell.column),
        }}
      >
        <PinnedBoundary column={nameCell.column} />
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <FolderCell
              depth={row.depth}
              entity={entity}
              isEditing={isEditing}
              isExpanded={isExpanded}
              onRename={onRename}
              onStopEditing={onStopEditing}
              startEditing={() => onStartEditing(entity.entityId)}
            />
          </div>
          {rowActions}
        </div>
      </WorkspaceGridCell>
      <WorkspaceGridCell
        aria-colindex={3}
        className="cursor-pointer border-e-0"
        data-state={selected ? "selected" : undefined}
        onClick={() => row.toggleExpanded()}
        style={{ gridColumn: addPropertyCell ? "3 / -2" : "3 / -1" }}
      />
      <AddPropertyCell
        cell={addPropertyCell}
        renderColumns={renderColumns}
        selected={selected}
      />
    </WorkspaceGridRow>
  );
};

type DataRowCellsProps = {
  rename: { propertyId: string; editor: React.ReactNode } | null;
  expandedCellId: string | null;
  contentMode: TableContentMode;
  hasExpandedCell: boolean;
  onCellClick: (
    event: React.MouseEvent,
    columnId: string,
    canExpandCell: boolean,
  ) => void;
  onCellContextMenu: (event: React.MouseEvent, column: TableColumn) => void;
  selectCellContent: React.ReactNode;
  rowActions: React.ReactNode;
  selected: boolean;
  visibleCells: TableCell[];
};

const DataRowCells = ({
  rename,
  expandedCellId,
  contentMode,
  hasExpandedCell,
  onCellClick,
  onCellContextMenu,
  selectCellContent,
  rowActions,
  selected,
  visibleCells,
}: DataRowCellsProps) => {
  const firstValueCell = visibleCells.find(
    ({ column }) => column.id !== selectColId,
  );
  const editingCell =
    rename &&
    (visibleCells.find((cell) => cell.column.id === rename.propertyId) ??
      firstValueCell);
  return visibleCells.map((cell, cellIndex) => {
    const isSelectCell = cell.column.id === selectColId;
    const isAddPropertyCell = cell.column.id === addPropertyColId;
    const canExpandCell = !isSelectCell && !isAddPropertyCell;
    const isExpandedCell = expandedCellId === cell.column.id;
    const Cell =
      cell.column.columnDef.meta?.contextMenu === "cell"
        ? ReviewableTableCell
        : WorkspaceGridCell;

    return (
      <Cell
        aria-colindex={cellIndex + 1}
        className={cn(
          "relative",
          canExpandCell && "cursor-pointer",
          isSelectCell && "min-w-12 shrink-0",
          isPinnedBoundaryColumn(cell.column) && "border-e-0",
          cell.column.columnDef.meta?.muted && "text-muted-foreground",
          (contentMode === "fit-content" || isExpandedCell) &&
            "[&_[data-file-name]]:block [&_[data-file-name]>*]:inline",
          // An open cell gives its whole width to the editor; the page stands
          // in the margin below, beside the cell's own buttons.
          isExpandedCell &&
            "[&_[data-cited-page]]:start-auto [&_[data-cited-page]]:end-16 [&_[data-cited-page]]:top-auto [&_[data-cited-page]]:bottom-2",
          // Wrapped text keeps the whole width of its cell; the page it was read
          // from stands in the margin below, so no row grows for it.
          contentMode === "fit-content" &&
            !isExpandedCell &&
            "[&_[data-cited-page]]:absolute [&_[data-cited-page]]:start-auto [&_[data-cited-page]]:end-2 [&_[data-cited-page]]:top-auto [&_[data-cited-page]]:bottom-0",
          contentMode === "fit-content" &&
            "whitespace-normal! [&_.line-clamp-2]:line-clamp-none [&_.truncate]:min-w-0 [&_.truncate]:overflow-visible [&_.truncate]:wrap-break-word [&_.truncate]:whitespace-normal",
          hasExpandedCell &&
            !isExpandedCell &&
            // A pinned cell covers the columns scrolled beneath it, so it can
            // never turn see-through.
            cell.column.getIsPinned() === false &&
            "opacity-90 transition-opacity duration-150",
          isExpandedCell &&
            "z-30 overflow-visible! whitespace-normal! [&_.line-clamp-2]:line-clamp-none [&_.truncate]:min-w-0 [&_.truncate]:overflow-visible [&_.truncate]:wrap-break-word [&_.truncate]:whitespace-normal",
          cell.column.getIsResizing() &&
            "after:bg-info after:pointer-events-none after:absolute after:end-0 after:top-0 after:bottom-0 after:z-50 after:w-px",
        )}
        data-expanded-cell={isExpandedCell || undefined}
        data-state={selected ? "selected" : undefined}
        key={cell.id}
        onClick={(event) => onCellClick(event, cell.column.id, canExpandCell)}
        onContextMenu={containedEventHandler((event) =>
          onCellContextMenu(event, cell.column),
        )}
        style={{
          gridColumn: cellIndex + 1,
          ...getGridPinningStyles(cell.column),
        }}
      >
        <PinnedBoundary column={cell.column} />
        {isSelectCell ? (
          selectCellContent
        ) : (
          <EntityCellContent
            actions={cell === firstValueCell ? rowActions : undefined}
            layout={getCellContentLayout({ contentMode, isExpandedCell })}
          >
            {cell === editingCell
              ? rename?.editor
              : flexRender(cell.column.columnDef.cell, cell.getContext())}
          </EntityCellContent>
        )}
      </Cell>
    );
  });
};

/**
 * How a value cell lays out its content: on one line, centred in the first
 * line's box; wrapped, with every item's first line on that box's centre; or
 * opened over the rows below it.
 */
type CellContentLayout = "line" | "wrap" | "expanded";

const getCellContentLayout = ({
  contentMode,
  isExpandedCell,
}: {
  contentMode: TableContentMode;
  isExpandedCell: boolean;
}): CellContentLayout => {
  if (isExpandedCell) {
    return "expanded";
  }
  return contentMode === "fit-content" ? "wrap" : "line";
};

/**
 * The boxes a layout draws: the cell's frame, and the flex line its items
 * (the renderer's siblings, then the row's actions) sit on.
 */
const getEntityCellContentClasses = (
  layout: CellContentLayout,
): { frame: string; items: string } => {
  switch (layout) {
    case "line":
      return {
        frame: cn(
          "flex w-full min-w-0 items-center",
          ROW_FIRST_LINE[FIRST_LINE].content,
        ),
        items: "flex min-w-0 flex-1 items-center gap-1.5",
      };
    case "wrap":
      // Centring would drop a short item to the middle of a wrapped neighbour,
      // and top alignment leaves an item without the control's padding above
      // the line. Baselines put each item's first line on the strut's line.
      return {
        frame: cn(
          "flex w-full min-w-0 items-baseline",
          ROW_FIRST_LINE[FIRST_LINE].content,
        ),
        items: "flex min-w-0 flex-1 items-baseline gap-1.5",
      };
    case "expanded":
      return {
        frame:
          "border-border/80 bg-background absolute inset-x-0 top-0 z-40 flex max-h-96 min-h-24 w-full min-w-40 items-start overflow-y-auto border p-2 pb-8 shadow-lg",
        items: "flex min-w-0 flex-1 items-start gap-1.5",
      };
    default:
      return panic(`Unhandled cell content layout: ${String(layout)}`);
  }
};

/**
 * One element tree for every layout, so switching layouts only changes
 * classes: the row's actions, and a dialog their menu opened, stay mounted
 * with their state when the cell wraps, expands or collapses.
 */
const EntityCellContent = ({
  actions,
  children,
  layout,
}: {
  actions?: React.ReactNode;
  children: React.ReactNode;
  layout: CellContentLayout;
}) => {
  const classes = getEntityCellContentClasses(layout);
  return (
    <span className={classes.frame}>
      {layout === "wrap" && <FirstLineStrut firstLine={FIRST_LINE} />}
      <span className={classes.items}>
        <TableCellOpen value={layout === "expanded"}>{children}</TableCellOpen>
        {actions}
      </span>
    </span>
  );
};

// -- Folder cell --

type FolderCellProps = {
  entity: TableTreeNode;
  depth: number;
  isEditing: boolean;
  isExpanded: boolean;
  startEditing: () => void;
  onStopEditing: () => void;
  onRename: (entityId: string, newName: string) => void;
};

const FolderCell = ({
  entity,
  depth,
  isEditing,
  isExpanded,
  startEditing,
  onStopEditing,
  onRename,
}: FolderCellProps) => {
  const t = useTranslations("workspaces.table");
  const name = getEntityName(entity);
  const rowToggleLabel = isExpanded ? t("collapseRow") : t("expandRow");

  return (
    <div
      className={cn(
        "flex w-full items-center gap-1",
        ROW_FIRST_LINE[FIRST_LINE].content,
      )}
      style={{
        paddingLeft: depth > 0 ? `${depth * 20}px` : undefined,
      }}
    >
      <Button
        aria-label={rowToggleLabel}
        className="flex shrink-0 items-center"
        tooltip={rowToggleLabel}
        variant="plain"
      >
        <DirectionalIcon
          className={cn(
            "size-3.5 transition-transform",
            isExpanded && "rotate-90",
          )}
          flip={!isExpanded}
          icon={ChevronRightIcon}
        />
      </Button>
      <EntityKindIcon
        className="text-muted-foreground size-4 shrink-0"
        folderState={isExpanded ? "expanded" : "collapsed"}
        kind="folder"
      />
      {isEditing ? (
        <EntryNameEditor
          name={name}
          onClose={onStopEditing}
          onRename={(typed) => onRename(entity.entityId, typed)}
        />
      ) : (
        <Button
          className="flex min-w-0 shrink overflow-hidden"
          dir="auto"
          onDoubleClick={(e) => {
            e.stopPropagation();
            startEditing();
          }}
          variant="plain"
        >
          <TruncatedText className="text-sm whitespace-pre">
            {name}
          </TruncatedText>
        </Button>
      )}
    </div>
  );
};
