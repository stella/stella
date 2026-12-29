import type { MouseEvent } from "react";

import { isPlainPrimaryClick } from "@stll/decision-reader/citation-click";

import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

type TaskTarget = {
  workspaceId: string;
  taskId: string;
  commentId?: string | null;
};

export const openTaskTarget = ({
  workspaceId,
  taskId,
  commentId,
}: TaskTarget) => {
  useInspectorTabsStore.getState().openTask({ workspaceId, taskId });
  if (commentId) {
    useInspectorCommandStore
      .getState()
      .requestCommentFocus({ tabId: taskId, commentId });
  }
};

export const taskLocation = ({
  workspaceId,
  taskId,
  commentId,
}: TaskTarget) => ({
  to: "/workspaces/$workspaceId" as const,
  params: { workspaceId },
  search: { task: taskId, ...(commentId && { comment: commentId }) },
});

// A copied address opens the same task over its matter. Only an ordinary
// click belongs to the inspector in the current tab.
export const taskLink = (target: TaskTarget, inspect: () => void) => ({
  ...taskLocation(target),
  preload: false as const,
  onClick(event: MouseEvent<HTMLAnchorElement>) {
    if (!event.defaultPrevented && isPlainPrimaryClick(event)) {
      event.preventDefault();
      inspect();
    }
  },
});
