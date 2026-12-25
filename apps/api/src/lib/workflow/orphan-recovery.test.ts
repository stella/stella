import { describe, expect, test } from "bun:test";

import {
  isCurrentWorkflowRequestState,
  pendingCellRecovery,
} from "@/api/lib/workflow/orphan-recovery";

describe("pendingCellRecovery", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");

  test("only leaves a current owner before its deadline alone", () => {
    expect(
      pendingCellRecovery(
        {
          ownerRunId: "current",
          deadlineAt: new Date(now.getTime() + 1),
          attempt: 0,
        },
        "current",
        now,
      ),
    ).toEqual({ type: "leave-owned" });
    expect(
      pendingCellRecovery(
        { ownerRunId: "current", deadlineAt: now, attempt: 0 },
        "current",
        now,
      ),
    ).toEqual({ type: "retry", attempt: 1, delayMs: 1000 });
  });

  test("retries a superseded first owner once and terminals every other orphan", () => {
    expect(
      pendingCellRecovery(
        { ownerRunId: "old", deadlineAt: null, attempt: 0 },
        "current",
        now,
      ),
    ).toEqual({ type: "retry", attempt: 1, delayMs: 1000 });
    expect(
      pendingCellRecovery(
        { ownerRunId: null, deadlineAt: null, attempt: null },
        "current",
        now,
      ),
    ).toEqual({ type: "retry", attempt: 1, delayMs: 1000 });
    expect(
      pendingCellRecovery(
        { ownerRunId: "old", deadlineAt: null, attempt: 1 },
        "current",
        now,
      ),
    ).toEqual({ type: "error", retry: "manual" });
  });
});

const TRANSITIONAL_RUNNING_LOCK_VALUE = "1";

describe("isCurrentWorkflowRequestState", () => {
  test("accepts the request-owned running lock", () => {
    expect(
      isCurrentWorkflowRequestState({
        currentRequestId: "request-a",
        requestId: "request-a",
        runningValue: "request-a",
        transitionalRunningLockValue: TRANSITIONAL_RUNNING_LOCK_VALUE,
      }),
    ).toBe(true);
  });

  test("accepts transitional constant-valued running locks", () => {
    expect(
      isCurrentWorkflowRequestState({
        currentRequestId: "request-a",
        requestId: "request-a",
        runningValue: TRANSITIONAL_RUNNING_LOCK_VALUE,
        transitionalRunningLockValue: TRANSITIONAL_RUNNING_LOCK_VALUE,
      }),
    ).toBe(true);
  });

  test("a lock another request holds is not current", () => {
    expect(
      isCurrentWorkflowRequestState({
        currentRequestId: "request-a",
        requestId: "request-a",
        runningValue: "request-b",
        transitionalRunningLockValue: TRANSITIONAL_RUNNING_LOCK_VALUE,
      }),
    ).toBe(false);
  });
});
