import { panic } from "better-result";

import type { ViewLayoutPatch } from "@/lib/api-contract";
import { toSafeId } from "@/lib/safe-id";
import type { ViewLayout, WorkspaceView } from "@/lib/types";

/**
 * Narrow a view to the table layout. The layout discriminant does not narrow
 * the view that carries it, so every surface that hands a table-only component
 * its view needs this; it lives here so they share one.
 */
export type TableWorkspaceView = WorkspaceView & {
  layout: Extract<ViewLayout, { type: "table" }>;
};

export const isTableView = (view: WorkspaceView): view is TableWorkspaceView =>
  view.layout.type === "table";

export type AvtWorkspaceView = WorkspaceView & {
  layout: Extract<ViewLayout, { type: "avt" }>;
};

export const isAvtView = (view: WorkspaceView): view is AvtWorkspaceView =>
  view.layout.type === "avt";

export type FilesystemWorkspaceView = WorkspaceView & {
  layout: Extract<ViewLayout, { type: "filesystem" }>;
};

export const isFilesystemView = (
  view: WorkspaceView,
): view is FilesystemWorkspaceView => view.layout.type === "filesystem";

export type CalendarWorkspaceView = WorkspaceView & {
  layout: Extract<ViewLayout, { type: "calendar" }>;
};

export const isCalendarView = (
  view: WorkspaceView,
): view is CalendarWorkspaceView => view.layout.type === "calendar";

/** A new AVT view has no list until the reviewer picks one. */
export const EMPTY_AVT_LAYOUT = {
  version: 1,
  type: "avt",
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  listId: null,
} as const satisfies ViewLayout;

/**
 * The views a matter's switcher shows. AVT views stay hidden while the AVT
 * preview is off; they still exist, so a reorder must carry them.
 */
export const switcherViews = <V extends { layout: { type: string } }>(
  views: readonly V[],
  avtEnabled: boolean,
): V[] =>
  avtEnabled ? [...views] : views.filter((view) => view.layout.type !== "avt");

/** Names the emails that were not filed, within a matter's correspondence. */
export const UNFILED_EMAILS_ANCHOR = "unfiled-emails";

/**
 * The view that lists a matter's correspondence, to link back to from one
 * message. A matter may have removed it; the overview stands in, then any
 * view. Null only while the matter has no views at all.
 */
export const correspondenceViewId = (
  views: readonly { id: string; layout: { type: string } }[],
): string | null =>
  (
    views.find((view) => view.layout.type === "correspondence") ??
    views.find((view) => view.layout.type === "overview") ??
    views.at(0)
  )?.id ?? null;

/**
 * The table view a cited review cell opens in: the one on screen when it
 * shows the cell's column, else the first that does, else any table. Null
 * when the matter has no table view.
 */
export const cellCitationViewId = (
  views: readonly {
    id: string;
    layout: { type: string; hiddenProperties: readonly string[] };
  }[],
  propertyId: string,
  currentViewId: string | undefined,
): string | null => {
  const tables = views.filter((view) => view.layout.type === "table");
  const showing = tables.filter(
    (view) => !view.layout.hiddenProperties.includes(propertyId),
  );
  return (
    (
      showing.find((view) => view.id === currentViewId) ??
      showing.at(0) ??
      tables.at(0)
    )?.id ?? null
  );
};

/** Whether the view a citation opened in hides the cited column, as every
 * table does when `cellCitationViewId` falls back to any table. */
export const cellCitationColumnHidden = (
  views: readonly {
    id: string;
    layout: { hiddenProperties: readonly string[] };
  }[],
  viewId: string,
  propertyId: string,
): boolean =>
  views
    .find((view) => view.id === viewId)
    ?.layout.hiddenProperties.includes(propertyId) === true;

/**
 * Apply a partial change to a view layout.
 *
 * The generic preserves the union discriminant: a bare
 * `{ ...layout, ...changes }` widens to an object that belongs to no arm of the
 * layout union, so every call site that spelled it out inline needed the same
 * helper, and two of them had written it.
 */
const mergeLayout = <L extends ViewLayout>(
  layout: L,
  changes: Partial<L>,
): L => ({ ...layout, ...changes });

const isPartSet = <Part>(part: Part | null | undefined): part is Part =>
  part !== null && part !== undefined;

/**
 * A layout as a view update leaves it, shown until the save settles. A layout
 * another person converted meanwhile stays as it is: the update is refused.
 * `null` clears an optional part.
 */
export const previewViewLayoutPatch = (
  layout: ViewLayout,
  patch: ViewLayoutPatch,
): ViewLayout => {
  switch (patch.type) {
    case "overview":
      return layout.type === "overview" ? mergeLayout(layout, patch) : layout;
    case "filesystem":
      return layout.type === "filesystem" ? mergeLayout(layout, patch) : layout;
    case "correspondence":
      return layout.type === "correspondence"
        ? mergeLayout(layout, patch)
        : layout;
    case "avt": {
      if (layout.type !== "avt") {
        return layout;
      }
      const { listId = layout.listId, ...sent } = patch;
      return {
        ...layout,
        ...sent,
        listId: listId === null ? null : toSafeId<"legalList">(listId),
      };
    }
    case "table": {
      if (layout.type !== "table") {
        return layout;
      }
      const {
        groupByPropertyId: storedGroupByPropertyId,
        answerLanguage: storedAnswerLanguage,
        ...kept
      } = layout;
      const {
        groupByPropertyId = storedGroupByPropertyId,
        answerLanguage = storedAnswerLanguage,
        ...sent
      } = patch;
      return {
        ...kept,
        ...sent,
        ...(isPartSet(groupByPropertyId) && { groupByPropertyId }),
        ...(isPartSet(answerLanguage) && { answerLanguage }),
      };
    }
    case "kanban": {
      if (layout.type !== "kanban") {
        return layout;
      }
      const {
        groupByPropertyId: storedGroupByPropertyId,
        subgroupByPropertyId: storedSubgroupByPropertyId,
        ...kept
      } = layout;
      const {
        groupByPropertyId = storedGroupByPropertyId,
        subgroupByPropertyId = storedSubgroupByPropertyId,
        ...sent
      } = patch;
      return {
        ...kept,
        ...sent,
        ...(isPartSet(groupByPropertyId) && { groupByPropertyId }),
        ...(isPartSet(subgroupByPropertyId) && { subgroupByPropertyId }),
      };
    }
    case "calendar": {
      if (layout.type !== "calendar") {
        return layout;
      }
      const {
        endDatePropertyId: storedEndDatePropertyId,
        additionalDatePropertyIds: storedAdditionalDatePropertyIds,
        ...kept
      } = layout;
      const {
        endDatePropertyId = storedEndDatePropertyId,
        additionalDatePropertyIds = storedAdditionalDatePropertyIds,
        ...sent
      } = patch;
      return {
        ...kept,
        ...sent,
        ...(isPartSet(endDatePropertyId) && { endDatePropertyId }),
        ...(isPartSet(additionalDatePropertyIds) && {
          additionalDatePropertyIds,
        }),
      };
    }
    case "timeline": {
      if (layout.type !== "timeline") {
        return layout;
      }
      const { groupByPropertyId: storedGroupByPropertyId, ...kept } = layout;
      const { groupByPropertyId = storedGroupByPropertyId, ...sent } = patch;
      return {
        ...kept,
        ...sent,
        ...(isPartSet(groupByPropertyId) && { groupByPropertyId }),
      };
    }
    default:
      patch satisfies never;
      return panic("Unhandled view layout type");
  }
};
