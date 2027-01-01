import { TOOLBAR_ROW_HEIGHT_PX } from "@stll/ui/layout-tokens";

import { FILE_TREE_ROW_HEIGHT_PX } from "@/components/file-tree/file-tree.pending";
import type { PendingTextKey } from "@/components/pending-text";
import type { InternalPropertyId } from "@/components/workspaces/internal-ids.logic";
import type { EntityKind, WorkspaceProperty } from "@/lib/types";

/*
 * The filesystem view's geometry: its columns, their grid template and the
 * row height. The loaded tree and its pending face both read them from here
 * (and the boxes' classes from `tree-view.pending.tsx`), so the face's
 * columns and rows are the tree's own.
 */

/** A narrow list's file row: the name over a line of its details. */
const COMPACT_FILE_ROW_HEIGHT_PX = 72;

/**
 * One row's height. The virtualizer's estimate, the row and the face's row all
 * read it here: an estimate that differs moves the list as rows are measured.
 */
export const filesystemRowHeight = ({
  compact,
  kind,
}: {
  compact: boolean;
  kind: EntityKind;
}) => {
  if (!compact) {
    return FILE_TREE_ROW_HEIGHT_PX;
  }
  return kind === "folder" ? TOOLBAR_ROW_HEIGHT_PX : COMPACT_FILE_ROW_HEIGHT_PX;
};

export const FILESYSTEM_NAME_MIN_PX = 256;
export const filesCompact = (width: number) => width > 0 && width < 624;

export const FILESYSTEM_CREATED_BY_ID =
  "_created-by" satisfies InternalPropertyId;
export const FILESYSTEM_UPDATED_AT_ID =
  "_updated-at" satisfies InternalPropertyId;
export const FILESYSTEM_VERSION_ID = "_version" satisfies InternalPropertyId;
const FILESYSTEM_METADATA_IDS = [
  FILESYSTEM_CREATED_BY_ID,
  FILESYSTEM_UPDATED_AT_ID,
  FILESYSTEM_VERSION_ID,
] as const;

type FilesystemMetadataId = (typeof FILESYSTEM_METADATA_IDS)[number];

/** The message each metadata column's header shows. */
export const FILESYSTEM_METADATA_LABEL_IDS = {
  [FILESYSTEM_CREATED_BY_ID]: "common.author",
  [FILESYSTEM_UPDATED_AT_ID]: "common.lastUpdated",
  [FILESYSTEM_VERSION_ID]: "common.version",
} as const satisfies Record<FilesystemMetadataId, PendingTextKey>;

export type ExtraColumn =
  | { type: "property"; id: string; label: string; property: WorkspaceProperty }
  | {
      type: "metadata";
      id: FilesystemMetadataId;
      label: string;
    };

const isFilesystemMetadataId = (id: string): id is FilesystemMetadataId =>
  FILESYSTEM_METADATA_IDS.some((metadataId) => metadataId === id);

/**
 * The columns after Name: the metadata columns, then the matter's
 * properties, less the hidden ones and the file properties (the Name column
 * already shows the file).
 */
export const resolveExtraColumns = (
  hiddenProperties: readonly string[],
  properties: readonly WorkspaceProperty[],
  metadataLabels: Readonly<Record<string, string>>,
): ExtraColumn[] => {
  const propertyById = new Map(
    properties.map((property) => [property.id, property]),
  );
  const ids = [
    ...FILESYSTEM_METADATA_IDS,
    ...properties.map((p) => p.id),
  ].filter((id) => !hiddenProperties.includes(id));

  const cols: ExtraColumn[] = [];

  for (const id of ids) {
    if (isFilesystemMetadataId(id)) {
      cols.push({
        type: "metadata",
        id,
        label: metadataLabels[id] ?? id,
      });
    } else {
      const prop = propertyById.get(id);
      // Skip file-type properties — the Name column already
      // shows the filename, so a "Documents" column is redundant.
      if (prop && prop.content.type !== "file") {
        cols.push({
          type: "property",
          id: prop.id,
          label: prop.name,
          property: prop,
        });
      }
    }
  }

  return cols;
};

/** The file itself is Name. Keep all three built-in metadata columns. */
export const standardFilesHiddenProperties = (
  properties: readonly Pick<WorkspaceProperty, "id" | "content">[],
) =>
  properties
    .filter((property) => property.content.type !== "file")
    .map((property) => property.id);

export const NAME_COL_ID = "__name__";
export const DEFAULT_EXTRA_WIDTH_PX = 128;
/** Room for the longest translated headers and the sort arrow. */
const DEFAULT_UPDATED_AT_WIDTH_PX = 192;
/** The narrowest a column gets, by a drag or by yielding to a narrow view. */
export const MIN_COLUMN_WIDTH_PX = 80;
/** The narrowest the Name column gets before the tree scrolls sideways. */
const NAME_MIN_WIDTH = `${FILESYSTEM_NAME_MIN_PX}px`;
/** The width the Name column keeps until every other column is at its minimum. */
const NAME_PREFERRED_WIDTH = "20rem";
/** The gap between two columns: `gap-x-4` in the tree's grid classes. */
const COLUMN_GAP_REM = 1;
/** Both inline paddings of a row: `px-2` in the tree's grid classes. */
const ROW_PADDING_REM = 1;
/** Duplicate and the menu each use icon-xs, up to 1.75rem per button. */
const ACTIONS_COL_REM = 2 * 1.75;
const ACTIONS_TRACK = `${ACTIONS_COL_REM}rem`;

/**
 * The tree's grid: Name (a stored width, or a flexible track), each extra
 * column at its stored width or yielding from its default width down to the
 * minimum, then the row actions. A column nobody sized gives up room before
 * the tree scrolls sideways, so a docked pane beside the list narrows the
 * columns (their headers truncate) instead of cutting the last one off at
 * the scroll edge; only once every column is at its minimum does the tree
 * scroll. A width someone dragged a column to is kept as it is.
 *
 * The other columns yield before Name does. A grid grows a track with a fixed
 * maximum before a flexible one, so Name asks for its preferred width as its
 * minimum, less whatever the list (the size container, `100cqi`) cannot give
 * once the others are at their minimum. Not a percentage: the header and a
 * row's content area share these tracks but not their width.
 */
export const buildGridTemplate = (
  extraColumns: readonly Pick<ExtraColumn, "id">[],
  widths: Readonly<Record<string, number>>,
  listWidth = 0,
): string => {
  if (filesCompact(listWidth)) {
    return `minmax(0px, 1fr) ${ACTIONS_TRACK}`;
  }
  const extraTracks = extraColumns.map(({ id }) => {
    const stored = widths[id];
    const defaultWidth =
      id === FILESYSTEM_UPDATED_AT_ID
        ? DEFAULT_UPDATED_AT_WIDTH_PX
        : DEFAULT_EXTRA_WIDTH_PX;
    return stored === undefined
      ? {
          minimumPx: MIN_COLUMN_WIDTH_PX,
          track: `minmax(${MIN_COLUMN_WIDTH_PX}px, ${defaultWidth}px)`,
        }
      : { minimumPx: stored, track: `${stored}px` };
  });
  const nameWidth = widths[NAME_COL_ID];
  const extraMinimumPx = extraTracks.reduce(
    (sum, { minimumPx }) => sum + minimumPx,
    0,
  );
  const spacingRem =
    ROW_PADDING_REM +
    ACTIONS_COL_REM +
    COLUMN_GAP_REM * (extraTracks.length + 1);
  const nameTrack =
    nameWidth === undefined
      ? `minmax(clamp(${NAME_MIN_WIDTH}, calc(100cqi - ${extraMinimumPx}px - ${spacingRem}rem), ${NAME_PREFERRED_WIDTH}), 1fr)`
      : `${Math.max(FILESYSTEM_NAME_MIN_PX, Math.min(nameWidth, listWidth && extraColumns.length > 0 ? listWidth - 224 : nameWidth))}px`;
  return [
    nameTrack,
    ...extraTracks.map(({ track }) => track),
    ACTIONS_TRACK,
  ].join(" ");
};

/**
 * A row's content area: every column but the actions, on the row's own
 * tracks, so its cells line up with the header's.
 */
export const filesystemRowContentStyle = (gridTemplate: string) =>
  ({
    gridColumn: "1 / -2",
    display: "grid",
    gridTemplateColumns: gridTemplate.slice(0, -ACTIONS_TRACK.length - 1),
    alignItems: "center",
    alignSelf: "stretch",
    columnGap: `${COLUMN_GAP_REM}rem`,
  }) as const;
