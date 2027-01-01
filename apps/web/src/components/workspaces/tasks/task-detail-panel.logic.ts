import { panic } from "better-result";
import * as v from "valibot";

import type { TaskStatus } from "@stll/api-contract";

import { toSafeId } from "@/lib/safe-id";

import { WORK_TYPES } from "./task-detail-constants";
import type { ListItemType, TaskPriority } from "./task-detail-constants";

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
    expectedUpdatedAt?: string;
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

/** An edit with the version the person saw; null when the read named none. */
export type SeenTaskUpdate = TaskUpdate & { seenVersion: string | null };

/** A save the server took, and the version it answered with. */
export type TaskSave = { taskId: string; from: string; to: string };

/**
 * The version an edit made on `version` is sent with after the person's own
 * saves, in the order they were answered. A version none of them replaced is
 * sent as it is, so a change made elsewhere still refuses the edit.
 */
export const versionAfterSaves = (
  saves: readonly TaskSave[],
  { taskId, version }: { taskId: string; version: string },
): string => {
  let current = version;
  for (const save of saves) {
    if (save.taskId === taskId && save.from === current) {
      current = save.to;
    }
  }
  return current;
};

const workflowUpdateSchema = v.variant("type", [
  v.object({
    type: v.literal("hardDeadline"),
    value: v.object({
      hardDeadlineDate: v.nullable(v.string()),
      reason: v.exactOptional(v.string()),
    }),
  }),
  v.object({
    type: v.literal("owner"),
    value: v.object({
      ownerUserId: v.nullable(v.string()),
      reason: v.exactOptional(v.string()),
    }),
  }),
  v.object({ type: v.literal("type"), value: v.picklist(WORK_TYPES) }),
  v.object({
    type: v.literal("workingTargetDate"),
    value: v.nullable(v.string()),
  }),
]);

export type WorkflowUpdate = v.InferOutput<typeof workflowUpdateSchema>;

/** Reads an update back from the mutation cache, whose variables are untyped. */
export const isWorkflowUpdate = (
  variables: unknown,
): variables is WorkflowUpdate => v.is(workflowUpdateSchema, variables);

type ChosenWorkflowValues = {
  [Type in WorkflowUpdate["type"]]?: Extract<
    WorkflowUpdate,
    { type: Type }
  >["value"];
};

/** What the unfinished updates chose, the later one winning per field. */
export const chosenWorkflowValues = (
  unfinished: readonly WorkflowUpdate[],
): ChosenWorkflowValues => {
  const chosen: ChosenWorkflowValues = {};
  for (const update of unfinished) {
    switch (update.type) {
      case "hardDeadline":
        chosen.hardDeadline = update.value;
        break;
      case "owner":
        chosen.owner = update.value;
        break;
      case "type":
        chosen.type = update.value;
        break;
      case "workingTargetDate":
        chosen.workingTargetDate = update.value;
        break;
      default: {
        update satisfies never;
        return panic(`Unhandled update: ${String(update)}`);
      }
    }
  }
  return chosen;
};

type ShownOwner = { id: string; name: string | null; image: string | null };

/** The owner to show: the chosen one, none if it was cleared, or the saved one. */
export const shownOwner = (
  chosen: ChosenWorkflowValues["owner"],
  saved: ShownOwner | null,
): ShownOwner | null => {
  if (chosen === undefined) {
    return saved;
  }
  return chosen.ownerUserId === null
    ? null
    : { id: chosen.ownerUserId, name: null, image: null };
};

type HardDeadlineUpdateOptions = {
  saved: string | null;
  /** The deadline a save still under way chose; undefined without one. */
  chosen: ChosenWorkflowValues["hardDeadline"];
  next: string | null;
  reason: string;
};

/**
 * Revising a deadline needs the reason; setting the first one does not. The
 * server compares with the deadline it holds when this change arrives: the
 * chosen one, or the saved one if the save under way is refused.
 */
export const hardDeadlineUpdate = ({
  saved,
  chosen,
  next,
  reason,
}: HardDeadlineUpdateOptions): WorkflowUpdate => {
  const revises = saved !== null || (chosen?.hardDeadlineDate ?? null) !== null;
  const given = reason.trim();
  return {
    type: "hardDeadline",
    value: {
      hardDeadlineDate: next,
      ...(revises && given ? { reason: given } : {}),
    },
  };
};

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
