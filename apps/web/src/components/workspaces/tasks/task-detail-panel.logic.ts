import { panic } from "better-result";

import type { TaskStatus } from "@stll/api-contract";

import { toSafeId } from "@/lib/safe-id";

import type {
  ListItemType,
  TaskPriority,
  WorkType,
} from "./task-detail-constants";

type TaskDetailIdentity = {
  workspaceId: string;
  taskId: string;
};

export const getTaskDetailInstanceKey = ({
  workspaceId,
  taskId,
}: TaskDetailIdentity) => `${workspaceId}:${taskId}`;

type TaskUpdateValueByType = {
  dueDate: string | null;
  listItemType: ListItemType;
  name: string;
  priority: TaskPriority;
  status: {
    status: TaskStatus;
    workflowReason?: string;
  };
};

type TaskUpdateType = keyof TaskUpdateValueByType;

export type TaskUpdate = {
  [Type in TaskUpdateType]: {
    taskId: string;
    type: Type;
    value: TaskUpdateValueByType[Type];
  };
}[TaskUpdateType];

export const taskUpdateBody = (update: TaskUpdate) => {
  switch (update.type) {
    case "dueDate":
      return { dueDate: update.value };
    case "listItemType":
      return { listItemType: update.value };
    case "name":
      return { name: update.value };
    case "priority":
      return { priority: update.value };
    case "status":
      return update.value;
    default: {
      update satisfies never;
      return panic(`Unhandled update: ${String(update)}`);
    }
  }
};

type WorkflowUpdateValueByType = {
  hardDeadline: {
    hardDeadlineDate: string | null;
    reason?: string;
  };
  owner: {
    ownerUserId: string | null;
    reason?: string;
  };
  type: WorkType;
  workingTargetDate: string | null;
};

type WorkflowUpdateType = keyof WorkflowUpdateValueByType;

export type WorkflowUpdate = {
  [Type in WorkflowUpdateType]: {
    type: Type;
    value: WorkflowUpdateValueByType[Type];
  };
}[WorkflowUpdateType];

export const workflowUpdateBody = (update: WorkflowUpdate) => {
  switch (update.type) {
    case "hardDeadline":
      return update.value;
    case "owner":
      return {
        ...update.value,
        ownerUserId:
          update.value.ownerUserId === null
            ? null
            : toSafeId<"user">(update.value.ownerUserId),
      };
    case "type":
      return { type: update.value };
    case "workingTargetDate":
      return { workingTargetDate: update.value };
    default: {
      update satisfies never;
      return panic(`Unhandled update: ${String(update)}`);
    }
  }
};

type ReasonDraft = { text: string };

// The same reason may be entered again for another action while a request
// is pending. Only the exact submitted revision belongs to its response.
export const captureReasonDraft = (
  update: TaskUpdate | WorkflowUpdate,
  draft: ReasonDraft,
) => {
  switch (update.type) {
    case "status":
      return update.value.workflowReason === draft.text.trim()
        ? draft
        : undefined;
    case "owner":
    case "hardDeadline":
      return update.value.reason === draft.text.trim() ? draft : undefined;
    case "dueDate":
    case "listItemType":
    case "name":
    case "priority":
    case "type":
    case "workingTargetDate":
      return undefined;
    default:
      update satisfies never;
      return panic("Unhandled task draft update");
  }
};

export const acknowledgeReasonDraft =
  (submitted: ReasonDraft | undefined) => (current: ReasonDraft) =>
    current === submitted ? { text: "" } : current;

export const getTaskStatusUpdate = (
  taskId: string,
  status: TaskStatus,
  workflowReason: string,
): TaskUpdate => {
  const reason = workflowReason.trim();
  return {
    taskId,
    type: "status",
    value: {
      status,
      ...(status === "cancelled" && reason ? { workflowReason: reason } : {}),
    },
  };
};
