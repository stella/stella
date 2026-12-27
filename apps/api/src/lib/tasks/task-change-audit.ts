/**
 * The `metadata.change` a task's audit row carries when the change is not one
 * of the task's own fields. The handlers write it and the matter activity feed
 * narrates it, so both read these values.
 */
export const TASK_ASSIGNEE_AUDIT_CHANGE = {
  ADDED: "assignee-added",
  REMOVED: "assignee-removed",
} as const;

export const TASK_COMMENT_AUDIT_CHANGE = {
  ADDED: "comment-added",
  EDITED: "comment-edited",
  DELETED: "comment-deleted",
} as const;
