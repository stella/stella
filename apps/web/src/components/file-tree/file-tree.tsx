import type { ReactNode } from "react";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { FILE_TREE_ROW_HEIGHT_PX } from "@/components/file-tree/file-tree.pending";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";

// Shared presentation for the file/folder tree used by the workspace Files view
// and the skills file browser, so both render an identical tree (indentation
// guides, disclosure chevron, icon, name) from one place. Data, selection, and
// behaviour live in the host; this module owns the look.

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

const defaultIcon = (node: FileTreeNode, expanded: boolean): ReactNode => (
  <EntityKindIcon
    className="text-muted-foreground size-4 shrink-0"
    folderState={expanded ? "expanded" : "collapsed"}
    kind={node.kind === "folder" ? "folder" : "document"}
  />
);

export type FileTreeProps = {
  nodes: FileTreeNode[];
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
 * The workspace Files view keeps its own virtualized, drag-enabled grid but
 * shares the row presentation ({@link FileTreeNameCell}, {@link TreeGuideLines}).
 */
export const FileTree = ({
  nodes,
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
  return (
    <div className={cn("flex flex-col", className)}>
      {rows.map(({ node, depth }): ReactNode => {
        const isFolder = node.kind === "folder";
        const expanded = isFolder && expandedIds.has(node.id);
        const renameField = renderRenameField?.(node) ?? null;
        const rowSurface = cn(
          "hover:bg-muted flex h-full min-w-0 flex-1 items-center rounded-sm px-2 text-start text-sm",
          selectedId === node.id && "bg-accent",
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
        const row = (
          <div
            className="group/row relative flex items-center"
            key={node.id}
            style={{ height: `${FILE_TREE_ROW_HEIGHT_PX}px` }}
          >
            {renameField === null ? (
              <Button
                aria-expanded={isFolder ? expanded : undefined}
                className="flex h-full min-w-0 flex-1"
                focusRing="inside"
                onClick={() => (isFolder ? onToggle(node.id) : onSelect(node))}
                variant="plain"
              >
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
              </Button>
            ) : (
              // Renaming: the field takes the row's place, beside no button.
              <span className={rowSurface}>{nameCell(renameField)}</span>
            )}
            {renderActions && (
              <span className="invisible absolute end-1 flex gap-0.5 group-focus-within/row:visible group-hover/row:visible pointer-coarse:visible">
                {renderActions(node)}
              </span>
            )}
          </div>
        );
        return renderRow ? renderRow(node, row) : row;
      })}
    </div>
  );
};
