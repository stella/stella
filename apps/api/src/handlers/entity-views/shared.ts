import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  ENTITY_VIEW_COLUMNS,
  ENTITY_VIEW_GROUP,
} from "@stll/api-contract/entity-views";
import type { ConditionNode, Operand } from "@stll/conditions";

import { entityViews } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { parseViewLayout, tViewLayoutSchema } from "@/api/lib/views-schema";
import {
  hasDuplicateSorts,
  hasMultipleKindFilters,
} from "@/api/lib/views/utils";
import { expectedOrderSchema } from "@/api/lib/write-contract/order";

export const entityViewParams = v.object({
  viewId: resourceIdSchema("workspaceView"),
});
const viewName = displayNameSchema({ allowEmpty: true });
export const entityViewBody = v.object({
  name: viewName,
  layout: tViewLayoutSchema,
});
export const entityViewUpdateBody = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  name: v.optional(viewName),
  layout: v.optional(tViewLayoutSchema),
});
export const entityViewReorderBody = v.object({
  expectedOrder: expectedOrderSchema,
  viewIds: v.pipe(
    v.array(resourceIdSchema("workspaceView")),
    v.minLength(1),
    v.maxLength(LIMITS.viewsCount),
  ),
});
export const response = (row: typeof entityViews.$inferSelect) => ({
  version: 1 as const,
  id: row.id,
  name: row.name,
  layout: row.layout,
  position: row.position,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

type EntityViewRow = typeof entityViews.$inferSelect;
const UNPROJECTED_ENTITY_VIEW_COLUMNS = [
  // The active organization and authenticated owner are supplied by the session.
  "organizationId",
  "userId",
] as const satisfies readonly (keyof EntityViewRow)[];
// Version describes the response format, not a persisted row column.
type EntityViewProjection = Omit<ReturnType<typeof response>, "version">;
type MissingEntityViewColumn = UnprojectedColumns<
  EntityViewRow,
  EntityViewProjection,
  (typeof UNPROJECTED_ENTITY_VIEW_COLUMNS)[number]
>;
type UnexpectedEntityViewColumn = UnbackedProjectionKeys<
  EntityViewRow,
  EntityViewProjection,
  (typeof UNPROJECTED_ENTITY_VIEW_COLUMNS)[number]
>;
true satisfies MissingEntityViewColumn extends never ? true : never;
true satisfies UnexpectedEntityViewColumn extends never ? true : never;

export const viewOwner = ({
  organizationId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) =>
  and(
    eq(entityViews.organizationId, organizationId),
    eq(entityViews.userId, userId),
  );

const supportedOperand = (operand: Operand) =>
  operand.type === "kind" ||
  operand.type === "builtin" ||
  operand.type === "literal";
const supportedFilter = (node: ConditionNode): boolean => {
  switch (node.type) {
    case "group":
      return node.children.every(supportedFilter);
    case "compare":
      return supportedOperand(node.left) && supportedOperand(node.right);
    case "predicate":
      return supportedOperand(node.operand);
    default: {
      node satisfies never;
      return panic(`Unhandled condition node: ${String(node)}`);
    }
  }
};

export const validateEntityViewLayout = (value: unknown) => {
  const parsed = Result.try({
    try: () => parseViewLayout(value),
    catch: () =>
      new HandlerError({ status: 400, message: "Invalid view layout" }),
  });
  if (parsed.isErr()) {
    return parsed;
  }
  const layout = parsed.value;
  if (layout.type !== "table" && layout.type !== "kanban") {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Cross-matter views support table and kanban layouts",
      }),
    );
  }
  const groups = new Set<string>(Object.values(ENTITY_VIEW_GROUP));
  const allowedPrimary =
    layout.type === "table"
      ? groups
      : new Set<string>([ENTITY_VIEW_GROUP.STATUS, ENTITY_VIEW_GROUP.KIND]);
  if (
    (layout.groupByPropertyId !== undefined &&
      !allowedPrimary.has(layout.groupByPropertyId)) ||
    (layout.type === "kanban" &&
      layout.subgroupByPropertyId !== undefined &&
      (!groups.has(layout.subgroupByPropertyId) ||
        layout.subgroupByPropertyId === layout.groupByPropertyId))
  ) {
    return Result.err(
      new HandlerError({ status: 400, message: "Unsupported view grouping" }),
    );
  }
  if (
    !layout.filters.every(supportedFilter) ||
    hasDuplicateSorts(layout.sorts) ||
    hasMultipleKindFilters(layout.filters)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Unsupported or duplicate view filters or sorts",
      }),
    );
  }
  const columns = new Set(Object.keys(ENTITY_VIEW_COLUMNS));
  const sortColumns = new Set(
    Object.entries(ENTITY_VIEW_COLUMNS)
      .filter(([, column]) => column.sortable)
      .map(([id]) => id),
  );
  if (
    layout.calculations.length > 0 ||
    layout.sorts.some((sort) => !sortColumns.has(sort.propertyId)) ||
    layout.hiddenProperties.some(
      (id) => layout.type !== "table" || !columns.has(id),
    ) ||
    (layout.type === "table" &&
      [...layout.columnOrder, ...layout.columnPinning].some(
        (id) => !columns.has(id),
      ))
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Unsupported view columns, sorts or calculations",
      }),
    );
  }
  return Result.ok(layout);
};
