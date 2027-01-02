import { useState } from "react";
import type { ReactNode } from "react";

import { useSearch } from "@tanstack/react-router";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import { PlusIcon, UploadIcon } from "@stll/ui/icons";
import { TOOLBAR_ROW_HEIGHT } from "@stll/ui/layout-tokens";
import { Skeleton, SKELETON_ROW_KEYS } from "@stll/ui/skeleton";
import { TRUNCATED_TEXT_LINES_CLASS } from "@stll/ui/truncated-text-face";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { WorkspaceProperty, WorkspaceView } from "@/lib/types";
import {
  buildGridTemplate,
  filesCompact,
  FILESYSTEM_METADATA_LABEL_IDS,
  filesystemRowContentStyle,
  filesystemRowHeight,
  resolveExtraColumns,
} from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view-columns.logic";
import type { ExtraColumn } from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view-columns.logic";

/*
 * The boxes the filesystem view lays its tree out in. The loaded tree
 * (`tree-view.tsx`) draws them from here, so its face stands in the same
 * boxes.
 */

/** The view's box: the breadcrumb row, the scrolling tree, the add row. */
export const FILESYSTEM_VIEW_CLASS =
  "flex h-full flex-1 flex-col overflow-hidden";
export const FILESYSTEM_BREADCRUMB_ROW_CLASS = "px-2";
export const FILESYSTEM_SCROLL_CLASS =
  "@container min-h-0 flex-1 overflow-auto";
/**
 * The tree's width: the view's, so the columns yield to it, and never less
 * than the columns at their narrowest, past which it scrolls sideways.
 */
export const FILESYSTEM_CONTENT_CLASS = "w-full min-w-min";
/** A fixed height: the columns menu is there only for who may edit the view. */
export const FILESYSTEM_COLUMN_HEADER_CLASS =
  "text-muted-foreground bg-background sticky top-0 z-10 grid h-11 w-full items-center gap-x-4 border-b px-2 text-xs font-medium sm:h-10";
/** One column's head inside the header row. */
export const FILESYSTEM_COLUMN_HEAD_CLASS =
  "group/column relative flex min-w-0 items-center";
/** The line a head's label sits on. */
export const FILESYSTEM_COLUMN_LABEL_CLASS =
  "hover:text-foreground flex min-w-0 items-center gap-1 rounded-sm py-0.5";
export const FILESYSTEM_ROWS_CLASS = "relative w-full";
/** A row's grid, in the header's template. */
export const FILESYSTEM_ROW_GRID_CLASS =
  "hover:bg-muted border-border-subtle grid h-full w-full items-center gap-x-4 border-b px-2 text-start text-sm";
export const FILESYSTEM_EXTRA_CELL_CLASS =
  "text-muted-foreground flex h-full min-w-0 items-center overflow-hidden text-start text-xs whitespace-nowrap";
export const FILESYSTEM_FOOTER_CLASS = cn(
  "flex shrink-0 items-center border-t px-2",
  TOOLBAR_ROW_HEIGHT,
);

const PENDING_ROW_KEYS = ["first", "second"].flatMap((half) =>
  SKELETON_ROW_KEYS.map((key) => `${half}-${key}`),
);
/** Rows the tree stands in while its entities load: about a screen. */
const PENDING_TREE_ROWS = 20;
const PENDING_COMPACT_TREE_ROWS = 10;

/** Headers name their columns through the pending labels, not these. */
const NO_LABELS = {};
const NO_WIDTHS = {};

const ColumnHeadPending = ({
  align,
  children,
}: {
  align: "start" | "end";
  children: ReactNode;
}) => (
  <div
    className={cn(
      FILESYSTEM_COLUMN_HEAD_CLASS,
      align === "end" ? "justify-end" : "justify-start",
    )}
  >
    <span
      className={cn(
        FILESYSTEM_COLUMN_LABEL_CLASS,
        align === "end" ? "justify-end text-end" : "justify-start text-start",
      )}
    >
      <span className={cn(TRUNCATED_TEXT_LINES_CLASS[1], "font-medium")}>
        {children}
      </span>
    </span>
  </div>
);

const FilesystemRowPending = ({
  extraColumns,
  gridTemplate,
  compact,
}: {
  compact: boolean;
  extraColumns: readonly ExtraColumn[];
  gridTemplate: string;
}) => (
  <div style={{ height: filesystemRowHeight({ compact, kind: "document" }) }}>
    <div className="relative h-full">
      <div
        className={FILESYSTEM_ROW_GRID_CLASS}
        style={{ gridTemplateColumns: gridTemplate }}
      >
        <div style={filesystemRowContentStyle(gridTemplate)}>
          {/* The name cell's chevron slot, icon and name, at depth 0. */}
          <div className="flex h-full min-w-0 items-center gap-1.5 self-stretch">
            <span className="w-3.5 shrink-0" />
            <Skeleton className="size-4 shrink-0 rounded-sm" />
            {compact ? (
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton className="h-3.5 w-3/5" />
                <Skeleton className="h-3 w-2/5" />
              </div>
            ) : (
              <Skeleton className="h-3.5 w-2/5" />
            )}
          </div>
          {extraColumns.map((column) => (
            <div className={FILESYSTEM_EXTRA_CELL_CLASS} key={column.id}>
              <Skeleton className="h-3 w-3/5" />
            </div>
          ))}
        </div>
        <span />
      </div>
    </div>
  </div>
);

/**
 * A filesystem view before its entities arrive: the tree's own box, its
 * breadcrumb row, the column header in the grid the view's columns give
 * (the same columns and template the tree computes), placeholder rows at
 * the tree's row height, and the toolbar's first action below. A matter with no
 * entities shows its empty state instead once they load; that cannot be
 * known here, so the face claims the tree. Widths a reader dragged in this
 * browser are passed in as `columnWidths` when known; without them the
 * columns stand at their defaults and settle when the tree mounts.
 */
export const FilesystemViewPending = ({
  atEntitiesLimit,
  columnWidths = NO_WIDTHS,
  properties,
  view,
}: {
  /** A full matter has nothing to add, so its toolbar is left out. */
  atEntitiesLimit: boolean;
  columnWidths?: Readonly<Record<string, number>> | undefined;
  properties: readonly WorkspaceProperty[];
  view: WorkspaceView<"filesystem">;
  workspaceId: string;
}) => {
  const inFolder = useSearch({
    strict: false,
    select: (search) => search.folder !== undefined,
  });
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const width = useLayoutMeasurement(viewport, (el) => el.clientWidth, [], 0);
  const compact = filesCompact(width);
  const extraColumns = compact
    ? []
    : resolveExtraColumns(view.layout.hiddenProperties, properties, NO_LABELS);
  const gridTemplate = buildGridTemplate(extraColumns, columnWidths, width);
  return (
    <div
      aria-hidden="true"
      className={cn(FILESYSTEM_VIEW_CLASS, "pointer-events-none")}
    >
      <div className={FILESYSTEM_BREADCRUMB_ROW_CLASS}>
        <div className="min-w-0">
          {inFolder && (
            // The folder trail's names arrive with the entities.
            <div className="text-muted-foreground flex items-center pt-2 text-sm">
              <FaceLabelPending className="w-40" />
            </div>
          )}
        </div>
      </div>
      <div className={FILESYSTEM_SCROLL_CLASS} ref={setViewport}>
        <div className={FILESYSTEM_CONTENT_CLASS}>
          <div
            className={FILESYSTEM_COLUMN_HEADER_CLASS}
            style={{ gridTemplateColumns: gridTemplate }}
          >
            <ColumnHeadPending align="start">
              <PendingText barClassName="w-10" id="common.name" />
            </ColumnHeadPending>
            {extraColumns.map((column) => (
              <ColumnHeadPending align="start" key={column.id}>
                {column.type === "metadata" ? (
                  <PendingText
                    barClassName="w-12"
                    id={FILESYSTEM_METADATA_LABEL_IDS[column.id]}
                  />
                ) : (
                  column.label
                )}
              </ColumnHeadPending>
            ))}
            <span />
          </div>
          <div className={FILESYSTEM_ROWS_CLASS}>
            {PENDING_ROW_KEYS.slice(
              0,
              compact ? PENDING_COMPACT_TREE_ROWS : PENDING_TREE_ROWS,
            ).map((rowKey) => (
              <FilesystemRowPending
                compact={compact}
                extraColumns={extraColumns}
                gridTemplate={gridTemplate}
                key={rowKey}
              />
            ))}
          </div>
        </div>
      </div>
      {!atEntitiesLimit && (
        <div className={FILESYSTEM_FOOTER_CLASS}>
          {/* Only the toolbar's first action: the imports after it depend on
            what the organization offers, and Add stands behind them. */}
          {properties.some(({ content }) => content.type === "file") ? (
            <ButtonFace size="xs" variant="outline">
              <UploadIcon />
              <PendingText barClassName="w-16" id="common.uploadFiles" />
            </ButtonFace>
          ) : (
            <ButtonFace size="xs" variant="ghost">
              <PlusIcon />
              <PendingText barClassName="w-8" id="common.add" />
            </ButtonFace>
          )}
        </div>
      )}
    </div>
  );
};
