import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/lib/safe-id";

import {
  acknowledgeReasonDraft,
  captureReasonDraft,
  chosenWorkflowValues,
  getTaskDetailInstanceKey,
  getTaskStatusUpdate,
  hardDeadlineUpdate,
  shownOwner,
  taskUpdateBody,
  workflowUpdateBody,
} from "./task-detail-panel.logic";

describe("task detail compatibility updates", () => {
  test("includes a trimmed workflow reason only when cancelling", () => {
    expect(
      getTaskStatusUpdate("task-1", "cancelled", "  No longer needed  "),
    ).toEqual({
      taskId: "task-1",
      type: "status",
      value: {
        status: "cancelled",
        workflowReason: "No longer needed",
      },
    });
    expect(
      getTaskStatusUpdate("task-1", "in_review", "Keep this draft"),
    ).toEqual({
      taskId: "task-1",
      type: "status",
      value: { status: "in_review" },
    });
  });

  test("maps every task command to one API update", () => {
    expect([
      taskUpdateBody({ taskId: "task-1", type: "name", value: "Review" }),
      taskUpdateBody({ taskId: "task-1", type: "priority", value: "high" }),
      taskUpdateBody({ taskId: "task-1", type: "dueDate", value: null }),
      taskUpdateBody({
        taskId: "task-1",
        type: "listItemType",
        value: "task",
      }),
      taskUpdateBody({
        taskId: "task-1",
        type: "status",
        value: { status: "cancelled", workflowReason: "Superseded" },
      }),
    ]).toEqual([
      { name: "Review" },
      { priority: "high" },
      { dueDate: null },
      { listItemType: "task" },
      { status: "cancelled", workflowReason: "Superseded" },
    ]);
  });

  test("maps every workflow command to one API update", () => {
    const ownerUserId = toSafeId<"user">("user-1");
    expect([
      workflowUpdateBody({
        type: "owner",
        value: { ownerUserId, reason: "Delegated" },
      }),
      workflowUpdateBody({ type: "workingTargetDate", value: null }),
      workflowUpdateBody({
        type: "hardDeadline",
        value: { hardDeadlineDate: "2026-08-20", reason: "Court order" },
      }),
      workflowUpdateBody({ type: "type", value: "deadline" }),
    ]).toEqual([
      { ownerUserId, reason: "Delegated" },
      { workingTargetDate: null },
      { hardDeadlineDate: "2026-08-20", reason: "Court order" },
      { type: "deadline" },
    ]);
  });
});

describe("task detail local state scope", () => {
  test("changes the component instance key when the task changes", () => {
    expect(
      getTaskDetailInstanceKey({ workspaceId: "workspace-1", taskId: "a" }),
    ).not.toBe(
      getTaskDetailInstanceKey({ workspaceId: "workspace-1", taskId: "b" }),
    );
  });
});

test("only the exact submitted reason is consumed when a task update finishes", () => {
  const reason = "Court order";
  const draft = { text: "  Court order  " };
  for (const update of [
    getTaskStatusUpdate("task-1", "cancelled", reason),
    { type: "owner", value: { ownerUserId: null, reason } },
    { type: "hardDeadline", value: { hardDeadlineDate: "2026-08-20", reason } },
  ] as const) {
    const apply = acknowledgeReasonDraft(captureReasonDraft(update, draft));
    expect(apply(draft).text).toBe("");
    for (const text of [draft.text, "New filing deadline", ""]) {
      const newer = { text };
      expect(apply(newer)).toBe(newer);
    }
  }
  for (const update of [
    getTaskStatusUpdate("task-1", "in_review", reason),
    { type: "owner", value: { ownerUserId: null } },
  ] as const) {
    expect(
      acknowledgeReasonDraft(captureReasonDraft(update, draft))(draft),
    ).toBe(draft);
  }
});

test.each([
  { saved: null, chosen: undefined, sends: false },
  { saved: "2026-08-20", chosen: undefined, sends: true },
  { saved: null, chosen: "2026-08-20", sends: true },
  { saved: "2026-08-20", chosen: null, sends: true },
  { saved: null, chosen: null, sends: false },
])(
  "a new hard deadline carries the reason when it revises one ($saved, $chosen)",
  ({ saved, chosen, sends }) => {
    expect(
      hardDeadlineUpdate({
        saved,
        chosen: chosen === undefined ? undefined : { hardDeadlineDate: chosen },
        next: "2026-08-25",
        reason: " Court order ",
      }),
    ).toEqual({
      type: "hardDeadline",
      value: {
        hardDeadlineDate: "2026-08-25",
        ...(sends ? { reason: "Court order" } : {}),
      },
    });
  },
);

test("the owner shown while it is saved is the chosen one, also when that is nobody", () => {
  const saved = { id: "user-1", name: "Ada", image: null };
  const chosen = (ownerUserId: string | null) =>
    chosenWorkflowValues([{ type: "owner", value: { ownerUserId } }]).owner;
  expect(shownOwner(chosenWorkflowValues([]).owner, saved)).toEqual(saved);
  expect(shownOwner(chosen(null), saved)).toBeNull();
  expect(shownOwner(chosen("user-2"), saved)).toEqual({
    id: "user-2",
    name: null,
    image: null,
  });
});
