import {
  defineTextFieldSpec,
  deriveTextFieldPaths,
} from "@/api/mcp/text-field-spec";
import type { McpTextFieldSpec } from "@/api/mcp/tool-types";

// --- list_tasks text-field specs -----------------------------------------

/**
 * Shape `list_tasks` redacts on every row. Rows can span matters, so each
 * field is scoped to the row's own matter.
 */
type TaskListTextItem = {
  name: string;
  matterId: string;
  matterName: string;
  matterReference: string;
};
type TaskListTextPayload = { tasks: readonly TaskListTextItem[] };

export const TASK_LIST_TEXT_FIELD_SPECS: readonly McpTextFieldSpec<TaskListTextPayload>[] =
  [
    defineTextFieldSpec({
      path: "tasks[].name",
      items: (payload: TaskListTextPayload) => payload.tasks,
      scope: (item: TaskListTextItem) => item.matterId,
      read: (item: TaskListTextItem) => item.name,
      apply: (item: TaskListTextItem, value) => {
        item.name = value;
      },
    }),
    defineTextFieldSpec({
      path: "tasks[].matterName",
      items: (payload: TaskListTextPayload) => payload.tasks,
      scope: (item: TaskListTextItem) => item.matterId,
      read: (item: TaskListTextItem) => item.matterName,
      apply: (item: TaskListTextItem, value) => {
        item.matterName = value;
      },
    }),
    defineTextFieldSpec({
      path: "tasks[].matterReference",
      items: (payload: TaskListTextPayload) => payload.tasks,
      scope: (item: TaskListTextItem) => item.matterId,
      read: (item: TaskListTextItem) => item.matterReference,
      apply: (item: TaskListTextItem, value) => {
        item.matterReference = value;
      },
    }),
  ];

type TaskAssigneeTextItem = { name: string | null };
type TaskLinkTextItem = { entity: { name: string | null } };

/** What a full read's `detail` carries that is redacted, one task deep. */
type TaskDetailText = {
  name: string;
  location: string | null;
  assignees: readonly TaskAssigneeTextItem[];
  links: readonly TaskLinkTextItem[];
};
type TaskDetailTextPayload = {
  tasks: readonly { matterId: string; detail?: TaskDetailText | undefined }[];
};

/** A value inside one task's `detail`, with the matter it is scoped to. */
type Scoped<TItem> = { item: TItem; matterId: string };

const scopedDetails = <TItem>(
  payload: TaskDetailTextPayload,
  select: (detail: TaskDetailText) => readonly TItem[],
): Scoped<TItem>[] =>
  payload.tasks.flatMap((task) =>
    task.detail === undefined
      ? []
      : select(task.detail).map((item) => ({ item, matterId: task.matterId })),
  );

/**
 * Every redactable field of a task's `detail`: the task's own name and
 * location, plus its assignees' names and linked entities' names, each under
 * the task's own matter.
 */
export const TASK_DETAIL_TEXT_FIELD_SPECS: readonly McpTextFieldSpec<TaskDetailTextPayload>[] =
  [
    defineTextFieldSpec({
      path: "tasks[].detail.name",
      items: (payload: TaskDetailTextPayload) =>
        scopedDetails(payload, (detail) => [detail]),
      scope: (scoped: Scoped<TaskDetailText>) => scoped.matterId,
      read: (scoped: Scoped<TaskDetailText>) => scoped.item.name,
      apply: (scoped: Scoped<TaskDetailText>, value) => {
        scoped.item.name = value;
      },
    }),
    defineTextFieldSpec({
      path: "tasks[].detail.location",
      items: (payload: TaskDetailTextPayload) =>
        scopedDetails(payload, (detail) => [detail]),
      scope: (scoped: Scoped<TaskDetailText>) => scoped.matterId,
      read: (scoped: Scoped<TaskDetailText>) => scoped.item.location,
      apply: (scoped: Scoped<TaskDetailText>, value) => {
        scoped.item.location = value;
      },
    }),
    defineTextFieldSpec({
      path: "tasks[].detail.assignees[].name",
      items: (payload: TaskDetailTextPayload) =>
        scopedDetails(payload, (detail) => detail.assignees),
      scope: (scoped: Scoped<TaskAssigneeTextItem>) => scoped.matterId,
      read: (scoped: Scoped<TaskAssigneeTextItem>) => scoped.item.name,
      apply: (scoped: Scoped<TaskAssigneeTextItem>, value) => {
        scoped.item.name = value;
      },
    }),
    defineTextFieldSpec({
      path: "tasks[].detail.links[].entity.name",
      items: (payload: TaskDetailTextPayload) =>
        scopedDetails(payload, (detail) => detail.links),
      scope: (scoped: Scoped<TaskLinkTextItem>) => scoped.matterId,
      read: (scoped: Scoped<TaskLinkTextItem>) => scoped.item.entity.name,
      apply: (scoped: Scoped<TaskLinkTextItem>, value) => {
        scoped.item.entity.name = value;
      },
    }),
  ];

export const TASK_DETAIL_TEXT_FIELD_PATHS = deriveTextFieldPaths(
  TASK_DETAIL_TEXT_FIELD_SPECS,
);
