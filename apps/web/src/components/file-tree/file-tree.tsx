import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { createPortal } from "react-dom";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { fileTreeActionIds } from "@/components/file-tree/file-tree-drop.logic";
import { FileTreeRootDrop } from "@/components/file-tree/file-tree-root-drop";
import { FILE_TREE_ROW_HEIGHT_PX } from "@/components/file-tree/file-tree.pending";
import { useFileTreeDrag } from "@/components/file-tree/use-file-tree-drag";
import type { useFileTreeSelection } from "@/components/file-tree/use-file-tree-selection";
import { resolveAncestorIds } from "@/components/workspaces/copy-to-matter-dialog.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";

// Shared presentation for the file/folder tree used by the workspace Files view
// and the skills file browser, so both render an identical tree (indentation
// guides, disclosure chevron, icon, name) from one place.

const FILE_TREE_INDENT_PX = 20;
const DISCLOSURE_SLOT_PX = 14;
const GUIDE_COLUMN_OFFSET_PX = DISCLOSURE_SLOT_PX / 2;
const GUIDE_LINE_COLOR_CLASS = "bg-muted-foreground/20";

/**
 * Faint vertical indent guides — one per nesting level, aligned under each
 * ancestor's disclosure column. Nested rows read as belonging to their parent
 * without the visual noise of per-row elbow connectors.
 */
const TreeGuideLines = ({ depth }: { depth: number }) => {
  if (depth === 0) {
    return null;
  }
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-y-0 start-0"
    >
      {Array.from({ length: depth }, (_unused, level) => {
        const left = level * FILE_TREE_INDENT_PX + GUIDE_COLUMN_OFFSET_PX;
        return (
          <span
            className={cn(
              GUIDE_LINE_COLOR_CLASS,
              "absolute top-0 bottom-0 w-px",
            )}
            key={left}
            style={{ left }}
          />
        );
      })}
    </span>
  );
};

type FileTreeNameCellProps = {
  className?: string;
  depth: number;
  isFolder: boolean;
  expanded: boolean;
  icon: ReactNode;
  children: ReactNode;
};

/**
 * One row's name cell: indentation + guide lines + disclosure chevron + an icon
 * slot + the name (or an inline rename field) supplied as children. The caller
 * owns the icon and the name content so the same layout serves a workspace
 * entity (mime icon, inline rename) and a skill resource (extension icon).
 */
export const FileTreeNameCell = ({
  depth,
  isFolder,
  expanded,
  icon,
  children,
  className,
}: FileTreeNameCellProps) => (
  <span
    className={cn(
      "relative flex h-full min-w-0 flex-1 items-center gap-1.5 self-stretch",
      className,
    )}
    style={{ paddingLeft: `${depth * FILE_TREE_INDENT_PX}px` }}
  >
    <TreeGuideLines depth={depth} />
    {isFolder ? (
      <DirectionalIcon
        className={cn(
          "size-3.5 shrink-0 transition-transform",
          expanded && "rotate-90",
        )}
        flip={!expanded}
        icon={ChevronRightIcon}
      />
    ) : (
      <span className="w-3.5 shrink-0" />
    )}
    {icon}
    {children}
  </span>
);

export type FileTreeNode = {
  id: string;
  name: string;
  kind: "file" | "folder";
  children?: FileTreeNode[];
};

type FlatRow = {
  node: FileTreeNode;
  depth: number;
};

const flatten = (
  nodes: readonly FileTreeNode[],
  expandedIds: ReadonlySet<string>,
): FlatRow[] => {
  const rows: FlatRow[] = [];
  const visit = (siblings: readonly FileTreeNode[], depth: number) => {
    for (const node of siblings) {
      rows.push({ node, depth });
      if (node.kind === "folder" && expandedIds.has(node.id) && node.children) {
        visit(node.children, depth + 1);
      }
    }
  };
  visit(nodes, 0);
  return rows;
};

export const visibleFileTreeIds = (
  nodes: readonly FileTreeNode[],
  expandedIds: ReadonlySet<string>,
) => flatten(nodes, expandedIds).map(({ node }) => node.id);

type SelectInteraction = ReturnType<typeof useFileTreeSelection> & {
  /** Rows can be selected, and an editable tree moves, renames and deletes. */
  type: "select";
  editable: boolean;
  dragType: string;
  onMove: (ids: string[], folderId: string | null) => void;
  /**
   * Where the strip for leaving a folder stands (`FileTreeRootDrop`): a box
   * right under the area the tree scrolls in, null until it is mounted.
   */
  rootDropPlace: HTMLElement | null;
  onMoveRequest?: (ids: string[]) => void;
  onDelete?: (ids: string[]) => void;
  onRename?: (id: string) => void;
};

type Interaction =
  | {
      /** A click opens a file or turns a folder; the host owns the rest. */
      type: "open";
    }
  | SelectInteraction;

const handleRowKey = (
  event: KeyboardEvent,
  id: string,
  interaction: SelectInteraction,
) => {
  if (event.defaultPrevented || event.altKey || event.nativeEvent.isComposing) {
    return;
  }
  const ids = fileTreeActionIds(id, interaction.selectedIds);
  const command = event.metaKey || event.ctrlKey;
  const { onDelete, onRename, onMoveRequest } = interaction;
  if (command && !event.shiftKey && event.key.toLowerCase() === "a") {
    interaction.selectAll();
  } else if (command || event.repeat) {
    return;
  } else if (event.key === "Escape") {
    interaction.clearSelection();
  } else if (!interaction.editable) {
    return;
  } else if (
    event.shiftKey &&
    event.key.toLowerCase() === "m" &&
    onMoveRequest
  ) {
    onMoveRequest(ids);
  } else if (!event.shiftKey && event.key === "F2" && onRename) {
    onRename(id);
  } else if (!event.shiftKey && event.key === "Delete" && onDelete) {
    onDelete(ids);
  } else {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
};

const indexTree = (nodes: FileTreeNode[]) => {
  const parentById = new Map<string, string | null>();
  const byId = new Map<string, FileTreeNode>();
  const visit = (siblings: FileTreeNode[], parentId: string | null) => {
    for (const node of siblings) {
      parentById.set(node.id, parentId);
      byId.set(node.id, node);
      if (node.children) {
        visit(node.children, node.id);
      }
    }
  };
  visit(nodes, null);
  const getAncestorIds = (id: string) => resolveAncestorIds(id, parentById);
  const itemFor = (node: FileTreeNode) => ({
    entityId: node.id,
    name: node.name,
    kind: node.kind === "folder" ? "folder" : "document",
    mimeType: null,
    parentId: parentById.get(node.id) ?? null,
  });
  const selectedItems = (ids: Set<string>) =>
    [...ids].flatMap((id) => {
      const node = byId.get(id);
      return node
        ? [{ ...itemFor(node), ancestorIds: getAncestorIds(id) }]
        : [];
    });
  return { parentById, getAncestorIds, itemFor, selectedItems };
};

const ROW_CLASS = "group/row relative flex items-center";

type SelectRowProps = {
  node: FileTreeNode;
  index: ReturnType<typeof indexTree>;
  interaction: SelectInteraction;
  expanded: boolean;
  editing: boolean;
  onToggle: (id: string) => void;
  children: ReactNode;
};

const SelectRow = ({
  node,
  index,
  interaction,
  expanded,
  editing,
  onToggle,
  children,
}: SelectRowProps) => {
  const rowRef = useRef<HTMLDivElement>(null);
  const enabled = interaction.editable && !editing;
  const active = useFileTreeDrag({
    rowRef,
    dragType: interaction.dragType,
    item: index.itemFor(node),
    getAncestorIds: index.getAncestorIds,
    isFolder: node.kind === "folder",
    canDrag: enabled,
    canReceive: enabled,
    expanded,
    onExpand: () => onToggle(node.id),
    selectedIds: interaction.selectedIds,
    getSelectedItems: index.selectedItems,
    getSelectedDragItems: index.selectedItems,
    canMove: (_id, ids) => {
      const ancestors = index.getAncestorIds(node.id);
      return (
        ids.every((id) => id !== node.id && !ancestors.includes(id)) &&
        ids.some((id) => index.parentById.get(id) !== node.id)
      );
    },
    onMove: (ids) => interaction.onMove(ids, node.id),
  });
  return (
    <div
      ref={rowRef}
      className={cn(
        ROW_CLASS,
        active && "bg-accent ring-primary rounded-sm ring-2 ring-inset",
      )}
      style={{ height: `${FILE_TREE_ROW_HEIGHT_PX}px` }}
    >
      {children}
    </div>
  );
};

const defaultIcon = (node: FileTreeNode, expanded: boolean): ReactNode => (
  <EntityKindIcon
    className="text-muted-foreground size-4 shrink-0"
    folderState={expanded ? "expanded" : "collapsed"}
    kind={node.kind === "folder" ? "folder" : "document"}
  />
);

export type FileTreeProps = {
  nodes: FileTreeNode[];
  interaction: Interaction;
  expandedIds: ReadonlySet<string>;
  selectedId: string | null;
  onToggle: (id: string) => void;
  onSelect: (node: FileTreeNode) => void;
  /** Per-node icon override (e.g. mime/extension icons). Return `undefined` for a
   * node to fall back to the default folder/file icon. */
  renderIcon?: (node: FileTreeNode, expanded: boolean) => ReactNode;
  /**
   * The row's name, shown inside the row's button; never a control. Defaults
   * to the name.
   */
  renderName?: (node: FileTreeNode) => ReactNode;
  /**
   * An inline rename field for a node being renamed, or null. While it
   * returns one, the field takes the row's place: a button cannot hold it.
   */
  renderRenameField?: (node: FileTreeNode) => ReactNode | null;
  renderRow?: (node: FileTreeNode, row: ReactNode) => ReactNode;
  /** Trailing hover actions (rename, delete, new file…) for a row. */
  renderActions?: (node: FileTreeNode) => ReactNode;
  className?: string;
};

/**
 * A non-virtualized file/folder tree for small trees (e.g. a skill's files).
 * The virtualized matter grid uses the same name cell, selection hook,
 * row drag registration and root drop bar. Hosts supply their own moves
 * and decide how a file opens or what an external drop creates.
 */
export const FileTree = ({
  nodes,
  interaction,
  expandedIds,
  selectedId,
  onToggle,
  onSelect,
  renderIcon,
  renderName,
  renderRenameField,
  renderActions,
  renderRow,
  className,
}: FileTreeProps) => {
  const rows = flatten(nodes, expandedIds);
  const select =
    interaction.type === "select"
      ? { interaction, index: indexTree(nodes) }
      : null;
  return (
    <div className={cn("flex flex-col", className)}>
      {rows.map(({ node, depth }): ReactNode => {
        const isFolder = node.kind === "folder";
        const expanded = isFolder && expandedIds.has(node.id);
        const renameField = renderRenameField?.(node) ?? null;
        const selected =
          interaction.type === "select" && interaction.selectedIds.size > 0
            ? interaction.selectedIds.has(node.id)
            : selectedId === node.id;
        const press = () => {
          if (isFolder) {
            onToggle(node.id);
          } else {
            onSelect(node);
          }
        };
        const rowSurface = cn(
          "hover:bg-muted flex h-full min-w-0 flex-1 items-center rounded-sm px-2 text-start text-sm",
          selected && "bg-accent",
        );
        const nameCell = (content: ReactNode) => (
          <FileTreeNameCell
            className="flex-1"
            depth={depth}
            expanded={expanded}
            icon={renderIcon?.(node, expanded) ?? defaultIcon(node, expanded)}
            isFolder={isFolder}
          >
            {content}
          </FileTreeNameCell>
        );
        const label = (
          <span className={rowSurface}>
            {nameCell(
              renderName ? (
                renderName(node)
              ) : (
                <TruncatedText render={<BidiText as="span" />}>
                  {node.name}
                </TruncatedText>
              ),
            )}
          </span>
        );
        const button = (
          <Button
            aria-expanded={isFolder ? expanded : undefined}
            aria-pressed={interaction.type === "select" ? selected : undefined}
            className="flex h-full min-w-0 flex-1"
            focusRing="inside"
            onClick={(event) => {
              if (interaction.type === "open") {
                press();
                return;
              }
              const meta = event.metaKey || event.ctrlKey;
              const shift = event.shiftKey;
              if (meta || shift || !isFolder) {
                interaction.onSelect(node.id, { meta, shift });
              } else {
                interaction.clearSelection();
              }
              if (!meta && !shift) {
                press();
              }
            }}
            onKeyDown={(event) => {
              if (interaction.type === "select") {
                handleRowKey(event, node.id, interaction);
              }
            }}
            variant="plain"
          >
            {label}
          </Button>
        );
        const content = (
          <>
            {renameField === null ? (
              button
            ) : (
              // Renaming: the field takes the row's place, beside no button.
              <span className={rowSurface}>{nameCell(renameField)}</span>
            )}
            {renderActions && (
              <span className="invisible absolute end-1 flex gap-0.5 group-focus-within/row:visible group-hover/row:visible pointer-coarse:visible">
                {renderActions(node)}
              </span>
            )}
          </>
        );
        const row =
          select !== null ? (
            <SelectRow
              key={node.id}
              node={node}
              {...select}
              expanded={expanded}
              editing={renameField !== null}
              onToggle={onToggle}
            >
              {content}
            </SelectRow>
          ) : (
            <div
              className={ROW_CLASS}
              key={node.id}
              style={{ height: `${FILE_TREE_ROW_HEIGHT_PX}px` }}
            >
              {content}
            </div>
          );
        return renderRow ? renderRow(node, row) : row;
      })}
      {interaction.type === "select" &&
        interaction.editable &&
        interaction.rootDropPlace !== null &&
        createPortal(
          <FileTreeRootDrop
            dragType={interaction.dragType}
            onMove={interaction.onMove}
          />,
          interaction.rootDropPlace,
        )}
    </div>
  );
};
