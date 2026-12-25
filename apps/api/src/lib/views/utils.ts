import type { ViewLayoutType } from "@stll/api-contract";
import type { ConditionNode } from "@stll/conditions";

import {
  pruneStaleNode,
  remapNodePropertyIds,
} from "@/api/lib/conditions/ast-utils";
import type { ViewLayout, ViewLayoutBase } from "@/api/lib/views-schema";

/**
 * Point every column a layout names at its counterpart in another matter, in
 * place. An id with no counterpart stays: built-in columns such as `_status`
 * are the same everywhere.
 */
export const remapLayoutPropertyIds = (
  layout: ViewLayout,
  propertyIdBySourceId: ReadonlyMap<string, string>,
): void => {
  const remap = (id: string): string => propertyIdBySourceId.get(id) ?? id;

  layout.hiddenProperties = layout.hiddenProperties.map(remap);
  layout.sorts = layout.sorts.map((sort) => ({
    ...sort,
    propertyId: remap(sort.propertyId),
  }));
  layout.calculations = layout.calculations.map((calculation) => ({
    ...calculation,
    propertyId: remap(calculation.propertyId),
  }));
  layout.filters = layout.filters.map((node) =>
    remapNodePropertyIds(node, remap),
  );

  if (layout.type === "table") {
    layout.columnOrder = layout.columnOrder.map(remap);
    layout.columnPinning = layout.columnPinning.map(remap);
    if (layout.groupByPropertyId) {
      layout.groupByPropertyId = remap(layout.groupByPropertyId);
    }
  }

  if (layout.type === "kanban") {
    if (layout.groupByPropertyId) {
      layout.groupByPropertyId = remap(layout.groupByPropertyId);
    }
    if (layout.subgroupByPropertyId) {
      layout.subgroupByPropertyId = remap(layout.subgroupByPropertyId);
    }
  }

  if (layout.type === "calendar") {
    layout.datePropertyId = remap(layout.datePropertyId);
    if (layout.endDatePropertyId) {
      layout.endDatePropertyId = remap(layout.endDatePropertyId);
    }
    if (layout.additionalDatePropertyIds) {
      layout.additionalDatePropertyIds =
        layout.additionalDatePropertyIds.map(remap);
    }
  }

  if (layout.type === "timeline") {
    layout.startDatePropertyId = remap(layout.startDatePropertyId);
    layout.endDatePropertyId = remap(layout.endDatePropertyId);
    if (layout.groupByPropertyId) {
      layout.groupByPropertyId = remap(layout.groupByPropertyId);
    }
  }
};

// A grouping points at a deleted property when it is a real (non-built-in)
// property id no longer present in the workspace. Built-in groupings (`_kind`,
// `_status`) are internal and always kept.
const isStaleGroupByPropertyId = (
  groupByPropertyId: string | undefined,
  propertyIds: string[],
): boolean =>
  groupByPropertyId !== undefined &&
  !groupByPropertyId.startsWith("_") &&
  !propertyIds.includes(groupByPropertyId);

export const cleanStalePropertyIds = (
  layout: ViewLayout,
  propertyIds: string[],
): boolean => {
  let changed = false;

  const isInternal = (id: string) => id.startsWith("_");

  const cleanedHidden = layout.hiddenProperties.filter(
    (id) => propertyIds.includes(id) || isInternal(id),
  );
  if (cleanedHidden.length !== layout.hiddenProperties.length) {
    layout.hiddenProperties = cleanedHidden;
    changed = true;
  }

  const cleanedSorts = layout.sorts.filter(
    (s) => propertyIds.includes(s.propertyId) || isInternal(s.propertyId),
  );
  if (cleanedSorts.length !== layout.sorts.length) {
    layout.sorts = cleanedSorts;
    changed = true;
  }

  const isValidPropertyId = (id: string) => propertyIds.includes(id);
  // Prune stale leaves recursively so an advanced group keeps its valid
  // siblings instead of being dropped whole. Compare structurally because
  // in-group pruning may not change the top-level array length.
  const cleanedFilters = layout.filters
    .map((node) => pruneStaleNode(node, isValidPropertyId))
    .filter((node): node is ConditionNode => node !== null);
  if (JSON.stringify(cleanedFilters) !== JSON.stringify(layout.filters)) {
    layout.filters = cleanedFilters;
    changed = true;
  }

  if (layout.type === "table") {
    const cleanedOrder = layout.columnOrder.filter(
      (id) => propertyIds.includes(id) || isInternal(id),
    );
    if (cleanedOrder.length !== layout.columnOrder.length) {
      layout.columnOrder = cleanedOrder;
      changed = true;
    }

    const cleanedPinning = layout.columnPinning.filter(
      (id) => propertyIds.includes(id) || isInternal(id),
    );

    if (cleanedPinning.length !== layout.columnPinning.length) {
      layout.columnPinning = cleanedPinning;
      changed = true;
    }

    // A grouped table persists groupByPropertyId; clear it when its property is
    // deleted so the view falls back to flat instead of the select-property
    // prompt.
    if (isStaleGroupByPropertyId(layout.groupByPropertyId, propertyIds)) {
      layout.groupByPropertyId = undefined;
      changed = true;
    }
  }

  if (layout.type === "kanban") {
    if (isStaleGroupByPropertyId(layout.groupByPropertyId, propertyIds)) {
      layout.groupByPropertyId = undefined;
      changed = true;
    }
    if (isStaleGroupByPropertyId(layout.subgroupByPropertyId, propertyIds)) {
      layout.subgroupByPropertyId = undefined;
      changed = true;
    }
  }

  if (layout.type === "calendar") {
    const valid = (id: string) => isInternal(id) || propertyIds.includes(id);
    if (!valid(layout.datePropertyId)) {
      layout.datePropertyId = "_start-date";
      changed = true;
    }
    if (layout.endDatePropertyId && !valid(layout.endDatePropertyId)) {
      layout.endDatePropertyId = undefined;
      changed = true;
    }
    if (layout.additionalDatePropertyIds) {
      const cleaned = layout.additionalDatePropertyIds.filter(valid);
      if (cleaned.length !== layout.additionalDatePropertyIds.length) {
        layout.additionalDatePropertyIds = cleaned;
        changed = true;
      }
    }
  }

  if (layout.type === "timeline") {
    const valid = (id: string) => isInternal(id) || propertyIds.includes(id);
    if (!valid(layout.startDatePropertyId)) {
      layout.startDatePropertyId = "_created-at";
      changed = true;
    }
    if (!valid(layout.endDatePropertyId)) {
      layout.endDatePropertyId = "_created-at";
      changed = true;
    }
    if (isStaleGroupByPropertyId(layout.groupByPropertyId, propertyIds)) {
      layout.groupByPropertyId = undefined;
      changed = true;
    }
  }

  return changed;
};

export const hasDuplicateSorts = (
  sorts: readonly { propertyId: string }[],
): boolean => {
  const seen = new Set<string>();
  for (const s of sorts) {
    if (seen.has(s.propertyId)) {
      return true;
    }
    seen.add(s.propertyId);
  }
  return false;
};

const isKindNode = (node: ConditionNode): boolean =>
  node.type === "predicate" && node.operand.type === "kind";

export const hasMultipleKindFilters = (
  filters: readonly ConditionNode[],
): boolean => filters.filter(isKindNode).length > 1;

export const convertLayout = (
  source: ViewLayout,
  targetType: ViewLayoutType,
): ViewLayout => {
  const base: ViewLayoutBase = {
    filters: source.filters,
    sorts: source.sorts,
    hiddenProperties: source.hiddenProperties,
    calculations: [],
  };

  if (targetType === "table") {
    const columnOrder = source.type === "table" ? source.columnOrder : [];
    const columnPinning = source.type === "table" ? source.columnPinning : [];
    return { version: 1, type: "table", ...base, columnOrder, columnPinning };
  }

  if (targetType === "kanban") {
    return { version: 1, type: "kanban", ...base };
  }

  if (targetType === "calendar") {
    const prev = source.type === "calendar" ? source : null;
    return {
      version: 1,
      type: "calendar",
      ...base,
      datePropertyId: prev?.datePropertyId ?? "_start-date",
      mode: prev?.mode ?? "month",
    };
  }

  if (targetType === "timeline") {
    const prev = source.type === "timeline" ? source : null;
    return {
      version: 1,
      type: "timeline",
      ...base,
      startDatePropertyId: prev?.startDatePropertyId ?? "_created-at",
      endDatePropertyId: prev?.endDatePropertyId ?? "_created-at",
      zoom: prev?.zoom ?? "month",
      showTable: prev?.showTable ?? false,
    };
  }

  if (targetType === "avt") {
    return {
      version: 1,
      type: "avt",
      ...base,
      listId: source.type === "avt" ? source.listId : null,
    };
  }

  // overview, filesystem, correspondence
  return { version: 1, type: targetType, ...base };
};

/**
 * A layout carried out of its matter (a view template, a duplicated matter)
 * drops the references only that matter can resolve: an AVT view's list
 * belongs to the matter it was picked in.
 */
export const portableLayout = (layout: ViewLayout): ViewLayout =>
  layout.type === "avt" ? { ...layout, listId: null } : layout;
