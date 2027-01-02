/**
 * The workspace's instance of the kit's kanban schema.
 *
 * The kit decides how a board resolves its columns; this module says what a
 * workspace board's columns are made of. Everything domain-specific — task
 * statuses, entity kinds, the option colours a select property carries — is
 * declared here and nowhere else.
 */

import { panic } from "better-result";

import { isClosedTaskStatus } from "@stll/api-contract/entity-options";
import { compareByLocale } from "@stll/collation";
import type {
  KanbanBoardCell,
  KanbanBoardColumn,
  KanbanBoardLane,
  KanbanBoardMatrix,
  KanbanGroupOption,
} from "@stll/ui/kanban";
import {
  getKanbanBoardColumnIdentity,
  getKanbanBoardLaneIdentity,
  getKanbanGroups,
  isKanbanGroupingRenderable,
  resolveKanbanGrouping,
  resolveKanbanGroupOptions,
  selectKanbanRows,
} from "@stll/ui/kanban";

import { getInternalPropertyId } from "@/components/workspaces/internal-ids.logic";
import {
  isGroupableProperty,
  isKanbanSubgroupProperty,
  resolveWorkspaceKanbanGrouping,
  workspaceKanbanSchema,
} from "@/components/workspaces/kanban/kanban-grouping.logic";
import type {
  WorkspaceKanbanGrouping,
  WorkspaceKanbanSchema,
} from "@/components/workspaces/kanban/kanban-grouping.logic";
import { getFormattingLocale } from "@/i18n/i18n-store";
import type { WorkspaceEntity, WorkspaceView } from "@/lib/types";
import { isPlaybookVerdictProperty } from "@/lib/workspaces/playbook-verdicts";

export {
  isGroupableProperty,
  isKanbanSubgroupProperty,
  resolveWorkspaceKanbanGrouping,
  workspaceKanbanSchema,
};
export type { WorkspaceKanbanGrouping, WorkspaceKanbanSchema };

type GroupTakesNewTaskOptions = {
  grouping: WorkspaceKanbanGrouping;
  value: string | null;
  /** The kinds the view's filters admit; null admits every kind. */
  viewKinds: readonly WorkspaceEntity["kind"][] | null;
};

/**
 * Whether a task typed under this column or lane would stay there: it takes
 * the group's value, or has none where the group stands for "none".
 */
export const groupTakesNewTask = ({
  grouping,
  value,
  viewKinds,
}: GroupTakesNewTaskOptions): boolean => {
  if (viewKinds !== null && !viewKinds.includes("task")) {
    return false;
  }
  switch (grouping.type) {
    case "none":
      return false;
    case "built-in":
      // A task always has a status, and finished work is not where new starts.
      return grouping.group.id === getInternalPropertyId("status")
        ? value !== null && !isClosedTaskStatus(value)
        : grouping.group.id === getInternalPropertyId("kind") &&
            value === "task";
    case "property":
      // One value places it; a multi-select column would need a list of them.
      return (
        value === null ||
        (isKanbanSubgroupProperty(grouping.property) &&
          !isPlaybookVerdictProperty(grouping.property))
      );
    default:
      grouping satisfies never;
      return panic(`Unhandled kanban grouping: ${String(grouping)}`);
  }
};

/** A subgroup is opt-in and can never repeat the primary grouping. */
export const resolveWorkspaceKanbanSubgroup = (
  configuredSubgroupBy: string,
  groupByPropertyId: string | null,
  schema: WorkspaceKanbanSchema,
): WorkspaceKanbanGrouping =>
  resolveKanbanGrouping({
    groupBy:
      configuredSubgroupBy === groupByPropertyId ? "" : configuredSubgroupBy,
    schema,
  });

/**
 * Whether a kanban view's persisted sub-group is the assignee sub-group,
 * from the layout alone — no property schema needed. Assignee is a
 * reserved built-in sub-group id (see `assigneeGroup` above) that always
 * resolves the same way regardless of the workspace's properties, so a
 * direct comparison against the persisted `subgroupByPropertyId` agrees
 * with what `resolveWorkspaceKanbanSubgroup` would resolve to. Both the
 * kanban board's own window request and the route loader's preload derive
 * `includeAssignees` from this one function, so a preloaded fetch and the
 * component's own request can never disagree and force a refetch.
 */
export const windowIncludesAssignees = (view: WorkspaceView): boolean =>
  view.layout.type === "kanban" &&
  view.layout.subgroupByPropertyId === getInternalPropertyId("assignee");

const personGroupValue = (content: {
  userId: string | null;
  name: string;
}): string =>
  content.userId === null
    ? `unlinked-person:${content.name}`
    : `workspace-user:${content.userId}`;

const authorGroupValue = ({
  createdByUserId,
}: WorkspaceEntity): string | null =>
  createdByUserId === null ? null : `workspace-user:${createdByUserId}`;

const WORKSPACE_USER_LANE_PREFIX = "workspace-user:";

const assigneeGroupValue = (userId: string): string =>
  `${WORKSPACE_USER_LANE_PREFIX}${userId}`;

/** The user id behind an assignee lane value, or `null` for Unassigned. */
const parseAssigneeLaneUserId = (value: string | null): string | null =>
  value?.startsWith(WORKSPACE_USER_LANE_PREFIX)
    ? value.slice(WORKSPACE_USER_LANE_PREFIX.length)
    : null;

export type AssigneeLaneDropIntent = {
  removeUserId: string | null;
  addUserId: string | null;
};

/**
 * The assignee mutations a card's move between assignee lanes calls for:
 * lane X to lane Y removes X and adds Y, Unassigned to Y only adds Y, X to
 * Unassigned only removes X, and staying in the same lane calls for nothing.
 */
export const resolveAssigneeLaneDropIntent = (
  sourceLaneValue: string | null,
  targetLaneValue: string | null,
): AssigneeLaneDropIntent => {
  if (sourceLaneValue === targetLaneValue) {
    return { removeUserId: null, addUserId: null };
  }
  return {
    removeUserId: parseAssigneeLaneUserId(sourceLaneValue),
    addUserId: parseAssigneeLaneUserId(targetLaneValue),
  };
};

/**
 * Every assignee lane value a row belongs to (fan-out), `[]` when the task
 * carries no assignees (the Unassigned lane). Order follows the row's
 * `assignees` array, which the API returns grouped per entity with no
 * particular ordering guarantee across rows.
 */
export const resolveWorkspaceKanbanAssigneeLaneValues = (
  entity: WorkspaceEntity,
): string[] =>
  entity.assignees.map((assignee) => assigneeGroupValue(assignee.userId));

/** Person and author lanes come from the loaded rows rather than a fixed
 * schema option list. Each identity keeps its real avatar with the lane. */
export const resolveWorkspaceKanbanDynamicSubgroup = (
  subgroup: WorkspaceKanbanGrouping,
  rows: readonly WorkspaceEntity[],
): WorkspaceKanbanGrouping => {
  const optionsByValue = new Map<string, KanbanGroupOption>();

  if (
    subgroup.type === "built-in" &&
    subgroup.group.id === getInternalPropertyId("created-by")
  ) {
    for (const row of rows) {
      const value = authorGroupValue(row);
      if (value === null || row.createdBy === null) {
        continue;
      }
      optionsByValue.set(value, {
        value,
        label: row.createdBy,
        image: row.createdByImage,
      });
    }
    return {
      type: "built-in",
      propertyId: subgroup.propertyId,
      group: { ...subgroup.group, options: [...optionsByValue.values()] },
    };
  }

  if (
    subgroup.type === "built-in" &&
    subgroup.group.id === getInternalPropertyId("assignee")
  ) {
    for (const row of rows) {
      for (const assignee of row.assignees) {
        if (assignee.name === null) {
          continue;
        }
        optionsByValue.set(assigneeGroupValue(assignee.userId), {
          value: assigneeGroupValue(assignee.userId),
          label: assignee.name,
          image: assignee.image,
        });
      }
    }
    // Lanes order by label, same as the fixed Unassigned bucket that always
    // lands last (appended by `getKanbanGroups`, never sorted into place).
    const compareLabels = compareByLocale(getFormattingLocale());
    const options = [...optionsByValue.values()].toSorted((a, b) =>
      compareLabels(a.label, b.label),
    );
    return {
      type: "built-in",
      propertyId: subgroup.propertyId,
      group: { ...subgroup.group, options },
    };
  }

  if (
    subgroup.type !== "property" ||
    subgroup.property.content.type !== "person"
  ) {
    return subgroup;
  }

  for (const row of rows) {
    const content = row.fields[subgroup.property.id]?.content;
    if (content?.type !== "person") {
      continue;
    }
    const value = personGroupValue(content);
    optionsByValue.set(value, {
      value,
      label: content.name,
      image: content.image,
    });
  }
  return {
    type: "property",
    propertyId: subgroup.propertyId,
    property: subgroup.property,
    options: [...optionsByValue.values()],
  };
};

/** Resolve the stored value that places an entity on either board axis. */
export const resolveWorkspaceKanbanGroupValue = (
  grouping: WorkspaceKanbanGrouping,
  entity: WorkspaceEntity,
): string | null => {
  if (grouping.type === "none") {
    return null;
  }
  if (grouping.type === "property") {
    const content = entity.fields[grouping.property.id]?.content;
    if (content?.type === "single-select") {
      return content.value;
    }
    return content?.type === "person" ? personGroupValue(content) : null;
  }

  switch (grouping.group.id) {
    case "_status":
      return entity.status;
    case "_kind":
      return entity.kind;
    case "_created-by":
      return authorGroupValue(entity);
    case "_assignee": {
      // A row can carry several assignees, so no single value can represent
      // every lane it belongs to; this keeps the single-valued contract the
      // generic matrix relies on by reporting the first. The real fan-out
      // across every assignee lane happens in `buildKanbanAssigneeMatrix`.
      const first = entity.assignees.at(0);
      return first === undefined ? null : assigneeGroupValue(first.userId);
    }
    default:
      return null;
  }
};

type CanMoveCardToSubgroupLaneOptions = {
  subgroup: WorkspaceKanbanGrouping;
  entity: WorkspaceEntity;
  targetLaneValue: string | null;
};

/** Writable property lanes may change, as does the assignee sub-group
 * (subject to the task's own read-only state, mirroring the assignees-add
 * and assignees-remove handler guards). Every other read-only lane accepts
 * primary-axis moves only when the card stays in its current lane. */
export const canMoveCardToSubgroupLane = ({
  subgroup,
  entity,
  targetLaneValue,
}: CanMoveCardToSubgroupLaneOptions): boolean => {
  if (subgroup.type === "property") {
    return true;
  }
  if (
    subgroup.type === "built-in" &&
    subgroup.group.id === getInternalPropertyId("assignee")
  ) {
    // The assignee sub-group is offered only on a view provably restricted to
    // tasks (view-toolbar.tsx's `allowAssigneeGrouping`), and the underlying
    // assignees-add/assignees-remove/assignees-move endpoints only ever
    // accept a task entity. A persisted or hand-edited layout could still
    // hand this branch a non-task row (the view's filters changed after the
    // layout was saved); refuse the move rather than let it reach those
    // task-only endpoints.
    return entity.kind === "task" && !entity.readOnly;
  }
  return resolveWorkspaceKanbanGroupValue(subgroup, entity) === targetLaneValue;
};

export type BuildKanbanAssigneeMatrixParams = {
  /** The vertical board columns (e.g. status); unaffected by the fan-out. */
  group: WorkspaceKanbanGrouping;
  /** The assignee sub-group, already resolved dynamically over `rows`. */
  assigneeSubgroup: WorkspaceKanbanGrouping;
  rows: readonly WorkspaceEntity[];
  uncategorizedLabel: (propertyId: string) => string;
};

/**
 * `buildKanbanBoardMatrix` places every row in exactly one cell — a row
 * outside that invariant makes it panic. A task can carry several
 * assignees, so it belongs in several lanes at once; this sibling builder
 * produces the identical `KanbanBoardMatrix` shape but pushes a row into
 * `cell.rows` once per lane it matches (its lane values from
 * `resolveWorkspaceKanbanAssigneeLaneValues`, or the Unassigned lane alone
 * when that list is empty), instead of enforcing one placement.
 *
 * `cell.rows` is the per-cell source of truth every renderer and lane count
 * reads; the top-level `rows` field stays the board's deduplicated scoped
 * rows (one entry per row, exactly what `buildKanbanBoardMatrix` means by
 * it), since nothing reads that top-level list for a per-lane total — a
 * row's repeated appearances only ever live inside `cell.rows`. Assignee
 * lanes are task-only (mirrors `canMoveCardToSubgroupLane` above), so a
 * non-task row — reachable only from a persisted or hand-edited layout that
 * no longer restricts the view to tasks — is filtered out of `scopedRows`
 * before either `cell.rows` or the top-level `rows` is built: it has no
 * valid lane, not even Unassigned, and must not surface anywhere a drag
 * could reach the task-only assignee endpoints.
 */
export const buildKanbanAssigneeMatrix = ({
  group,
  assigneeSubgroup,
  rows,
  uncategorizedLabel,
}: BuildKanbanAssigneeMatrixParams): KanbanBoardMatrix<WorkspaceEntity> => {
  if (group.type === "none" || !isKanbanGroupingRenderable(group)) {
    return { cells: [], columns: [], lanes: [], rows: [] };
  }

  const columnGroups = getKanbanGroups(
    resolveKanbanGroupOptions(group),
    uncategorizedLabel(group.propertyId),
  );
  const columns: KanbanBoardColumn[] = columnGroups.map((columnGroup) => ({
    group: columnGroup,
    type: "group",
  }));

  const laneGroups =
    assigneeSubgroup.type !== "none" &&
    isKanbanGroupingRenderable(assigneeSubgroup)
      ? getKanbanGroups(
          resolveKanbanGroupOptions(assigneeSubgroup),
          uncategorizedLabel(assigneeSubgroup.propertyId),
        )
      : [];
  const lanes: KanbanBoardLane[] = laneGroups.map((laneGroup) => ({
    group: laneGroup,
    type: "group",
  }));

  const cells: KanbanBoardCell<WorkspaceEntity>[] = [];
  const cellsByKey = new Map<string, KanbanBoardCell<WorkspaceEntity>>();
  for (const lane of lanes) {
    for (const column of columns) {
      const cell: KanbanBoardCell<WorkspaceEntity> = {
        coordinate: { column, lane },
        rows: [],
      };
      cells.push(cell);
      cellsByKey.set(
        `${getKanbanBoardColumnIdentity(column)}|${getKanbanBoardLaneIdentity(lane)}`,
        cell,
      );
    }
  }

  const scopedRows = selectKanbanRows(rows, group).filter(
    (row) => row.kind === "task",
  );
  const columnByValue = new Map<
    string | null,
    Extract<KanbanBoardColumn, { type: "group" }>
  >();
  for (const candidate of columns) {
    if (
      candidate.type === "group" &&
      !columnByValue.has(candidate.group.value)
    ) {
      columnByValue.set(candidate.group.value, candidate);
    }
  }
  const laneByValue = new Map<
    string | null,
    Extract<KanbanBoardLane, { type: "group" }>
  >();
  for (const candidate of lanes) {
    if (candidate.type === "group" && !laneByValue.has(candidate.group.value)) {
      laneByValue.set(candidate.group.value, candidate);
    }
  }

  const fallbackColumn = columnByValue.get(null);
  const fallbackLane = laneByValue.get(null);
  for (const row of scopedRows) {
    const rawColumnValue = resolveWorkspaceKanbanGroupValue(group, row);
    const column = columnByValue.get(rawColumnValue) ?? fallbackColumn;
    if (column === undefined) {
      continue;
    }

    const rowLaneValues = resolveWorkspaceKanbanAssigneeLaneValues(row);
    const targetLaneValues =
      rowLaneValues.length === 0 ? [null] : rowLaneValues;
    for (const rawLaneValue of targetLaneValues) {
      const lane = laneByValue.get(rawLaneValue) ?? fallbackLane;
      if (lane === undefined) {
        continue;
      }
      const cell = cellsByKey.get(
        `${getKanbanBoardColumnIdentity(column)}|${getKanbanBoardLaneIdentity(lane)}`,
      );
      cell?.rows.push(row);
    }
  }

  return { cells, columns, lanes, rows: scopedRows };
};
