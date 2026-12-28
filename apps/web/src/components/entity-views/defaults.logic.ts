import {
  type ENTITY_VIEW_COLUMNS,
  ENTITY_VIEW_GROUP,
} from "@stll/api-contract/entity-views";
import type { ConditionNode } from "@stll/conditions";

import type { ViewLayout, WorkspaceView } from "@/lib/types";

const DEFAULT_ENTITY_VIEW_ID = "default:kanban";

const DEFAULT_ENTITY_VIEW_KIND_FILTER = {
  type: "predicate",
  operand: { type: "kind" },
  op: "in",
  value: ["task"],
} satisfies ConditionNode;

// Soonest due first: overdue work leads, undated rows trail.
const DEFAULT_ENTITY_VIEW_SORT = {
  propertyId: "_due-date" satisfies keyof typeof ENTITY_VIEW_COLUMNS,
  desc: false,
};

/** The baseline agenda scope already implied by the inbox view. */
export const isDefaultEntityViewFilter = (node: ConditionNode) =>
  node.type === "predicate" &&
  node.operand.type === DEFAULT_ENTITY_VIEW_KIND_FILTER.operand.type &&
  node.op === DEFAULT_ENTITY_VIEW_KIND_FILTER.op &&
  Array.isArray(node.value) &&
  node.value.length === DEFAULT_ENTITY_VIEW_KIND_FILTER.value.length &&
  node.value.at(0) === DEFAULT_ENTITY_VIEW_KIND_FILTER.value.at(0);

export type EntityViewToolbarLayout = {
  filters: readonly ConditionNode[];
  sorts: readonly ViewLayout["sorts"][number][];
};

export const entityViewToolbarActivity = ({
  filters,
  sorts,
}: EntityViewToolbarLayout): "filters" | "sort" | "both" | null => {
  const filtersActive = filters.some(
    (filter) => !isDefaultEntityViewFilter(filter),
  );
  const sortActive = sorts.some(
    ({ propertyId, desc }) =>
      propertyId !== DEFAULT_ENTITY_VIEW_SORT.propertyId ||
      desc !== DEFAULT_ENTITY_VIEW_SORT.desc,
  );
  if (filtersActive) {
    return sortActive ? "both" : "filters";
  }
  return sortActive ? "sort" : null;
};

export const defaultEntityViews = (): WorkspaceView[] => {
  const base = {
    version: 1 as const,
    filters: [DEFAULT_ENTITY_VIEW_KIND_FILTER],
    sorts: [DEFAULT_ENTITY_VIEW_SORT],
    hiddenProperties: [],
    calculations: [],
  };
  return [
    {
      version: 1,
      id: DEFAULT_ENTITY_VIEW_ID,
      name: "",
      position: 0,
      createdAt: "",
      layout: {
        ...base,
        type: "kanban",
        groupByPropertyId: ENTITY_VIEW_GROUP.STATUS,
        subgroupByPropertyId: ENTITY_VIEW_GROUP.TYPE,
      },
    },
    {
      version: 1,
      id: "default:table",
      name: "",
      position: 1,
      createdAt: "",
      layout: { ...base, type: "table", columnOrder: [], columnPinning: [] },
    },
  ];
};
