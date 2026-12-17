import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";
import type { WorkspacesData } from "@/lib/workspaces/queries";

export type Workspace = WorkspacesData["workspaces"][number];

/**
 * The message each matters sort is named by, read by the loaded toolbar and
 * table (`useSortLabels`) and by their loading faces (`PendingText`), so both
 * phases name a sort the same way.
 */
export const MATTERS_SORT_LABEL_KEYS = {
  name: "common.matter",
  reference: "common.reference",
  entityCount: "workspaces.overview.totalItems",
  lastActivityAt: "workspaces.lastActive",
  createdAt: "common.createdAt",
  clientName: "workspaces.parties.client",
} as const satisfies Record<string, TranslationKey>;

export const MATTERS_SORT_KEYS = keysOf(MATTERS_SORT_LABEL_KEYS);
export type MattersSortKey = keyof typeof MATTERS_SORT_LABEL_KEYS;

export const PERSONAL_GROUP_ID = "personal";

export type WorkspaceGroup =
  | {
      type: "client";
      groupId: string;
      clientId: string;
      clientName: string;
      responsibleAttorneyName: string | null;
      workspaces: Workspace[];
    }
  | {
      type: "personal";
      groupId: typeof PERSONAL_GROUP_ID;
      workspaces: Workspace[];
    };

export const DATE_FILTER_LABEL_KEYS = {
  today: "common.today",
  thisWeek: "workspaces.filters.date.thisWeek",
  last7d: "workspaces.filters.date.last7d",
  last30d: "workspaces.filters.date.last30d",
  thisMonth: "workspaces.filters.date.thisMonth",
  custom: "workspaces.filters.date.custom",
} as const satisfies Record<string, TranslationKey>;

export type DateFilterPreset = keyof typeof DATE_FILTER_LABEL_KEYS;

/** Custom uses `from`/`to` (ISO `YYYY-MM-DD`); presets ignore them. */
export type DateFilter = {
  preset: DateFilterPreset;
  from?: string;
  to?: string;
};

/** `any` = matter has a lead; `none` = no lead; `user` = specific lead. */
export type LeadFilter =
  { type: "any" } | { type: "none" } | { type: "user"; userId: string };

export type NumericFilter = {
  gte?: number;
  lte?: number;
};

export type MattersFilters = {
  lastActivityAt?: DateFilter;
  createdAt?: DateFilter;
  client?: string[];
  team?: string[];
  lead?: LeadFilter;
  entityCount?: NumericFilter;
};

/** Column ids that support a filter popover off their header.
 *  The Team header's popover also drives the Lead filter, since the
 *  lead is rendered inside the Team avatar stack. */
const MATTERS_COLUMN_FILTERABILITY = {
  client: "filterable",
  team: "filterable",
  reference: "not-filterable",
  entityCount: "filterable",
  lastActivityAt: "filterable",
  createdAt: "filterable",
} as const satisfies Record<string, "filterable" | "not-filterable">;

export const ALL_COLUMNS = keysOf(MATTERS_COLUMN_FILTERABILITY);
export type MattersColumnId = keyof typeof MATTERS_COLUMN_FILTERABILITY;

export type FilterableColumnId = {
  [
    TColumnId in MattersColumnId
  ]: (typeof MATTERS_COLUMN_FILTERABILITY)[TColumnId] extends "filterable"
    ? TColumnId
    : never;
}[MattersColumnId];

const FILTERABLE_COLUMN_IDS = ALL_COLUMNS.filter(
  (columnId): columnId is FilterableColumnId =>
    MATTERS_COLUMN_FILTERABILITY[columnId] === "filterable",
);

export const isFilterableColumnId = (id: string): id is FilterableColumnId =>
  FILTERABLE_COLUMN_IDS.some((columnId) => columnId === id);
