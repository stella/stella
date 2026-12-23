import * as v from "valibot";

import type { ApiOk } from "../../helpers/route-mock";
import { identifier, responseId, type WorkflowArea } from "./area";

const tags = {
  visibility: "@core-matter-visibility",
  taskName: "@core-task-name-on-close",
  overviewTask: "@core-overview-create",
  listItem: "@core-list-item",
  searchTask: "@core-search-task",
} as const;

const task = ["update-task", "task", "navigation"] as const;

const onlyTask = v.object({
  nextCursor: v.null(),
  items: v.strictTuple([v.object({ id: v.string() })]),
});

const showsOnlyTask = (value: unknown, taskId: string | undefined) => {
  const page = v.safeParse(onlyTask, value);
  return page.success && page.output.items[0].id === taskId;
};

export const mattersArea = {
  tags,
  required: {
    [tags.visibility]: [
      "update-matter",
      "matter",
      "update-matter",
      "matter",
      "update-matter",
      "matter",
      "navigation",
    ],
    [tags.taskName]: task,
    [tags.searchTask]: ["create-task", ...task, "tasks"],
    [tags.overviewTask]: ["create-task", "navigation", "tasks"],
    [tags.listItem]: [
      "create-list",
      "create-task",
      "navigation",
      "lists",
      "list-items",
    ],
  },
  writes: {
    "update-matter": {
      pattern: /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u,
      domain: "matters",
    },
    "create-list": {
      pattern: /^PUT \/v1\/lists\/(?<workspaceId>[^/]+)$/u,
      domain: "lists",
      creates: {
        target: "listId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/lists/:workspaceId", "put">,
        ),
      },
    },
    "create-task": {
      pattern: /^PUT \/v1\/tasks\/(?<workspaceId>[^/]+)$/u,
      domain: "tasks",
      body: v.object({ listId: v.optional(identifier) }),
      creates: {
        target: "taskId",
        id: responseId(
          "entityId" satisfies keyof ApiOk<"v1/tasks/:workspaceId", "put">,
        ),
      },
    },
    "update-task": {
      pattern: /^PATCH \/v1\/tasks\/(?<workspaceId>[^/]+)$/u,
      domain: "tasks",
      body: v.object({ taskId: identifier }),
    },
  },
  asks: {},
  reads: {
    matter: { pattern: /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u },
    task: {
      pattern: /^GET \/v1\/tasks\/(?<workspaceId>[^/]+)\/(?<taskId>[^/]+)$/u,
    },
    // A filtered agenda can hide a duplicate task. Require the whole matter,
    // including completed tasks and other assignees.
    tasks: {
      pattern: /^GET \/v1\/tasks$/u,
      accepts: ({ value, query, targets }) =>
        showsOnlyTask(value, targets.get("taskId")) &&
        query.size === 3 &&
        query.get("matterId") === targets.get("workspaceId") &&
        query.get("assignee") === "any" &&
        query.get("openOnly") === "false",
    },
    lists: { pattern: /^GET \/v1\/lists\/(?<workspaceId>[^/]+)$/u },
    "list-items": {
      pattern:
        /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/(?<listId>[^/]+)\/items$/u,
      accepts: ({ value, targets }) =>
        showsOnlyTask(value, targets.get("taskId")) && targets.has("listId"),
    },
  },
} as const satisfies WorkflowArea<typeof tags>;
