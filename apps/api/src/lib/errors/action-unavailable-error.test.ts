import { describe, expect, test } from "bun:test";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/refusal-constants";
import { SWITCHED_OFF_ON_COMPUTER } from "@stll/api-contract/report-export-error";
import { Temporal } from "@stll/time";

import {
  aiErrorStatusBody,
  aiHandlerError,
  isUnanticipatedAIFailure,
} from "@/api/lib/ai-error";
import type { ComputerGap } from "@/api/lib/ai-execution/action-place";
import {
  refusedByCloud,
  refusedByComputer,
} from "@/api/lib/errors/action-unavailable-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const CLOUD_REFUSAL = new HandlerError({
  status: 403,
  code: AI_FAILURE_CODES.role_not_configured,
  message: "AI is not configured",
});

const NOW = Temporal.Instant.from("2026-12-01T00:00:00.000Z");
const RESETS_AT = "2026-12-01T02:00:00.000Z";

/** What the member's computer says for itself, by gap. */
const COMPUTER_GAPS = {
  organization_off: { type: "organization_off" },
  feature_off: { type: "feature_off" },
  policy_unreadable: { type: "policy_unreadable" },
  computers_unreadable: { type: "computers_unreadable" },
  not_connected: { type: "not_connected" },
  busy: { type: "busy" },
  needs_login: { type: "needs_login" },
  limited: { type: "limited", resetsAt: RESETS_AT },
  harness_unavailable: { type: "harness_unavailable" },
  went_away: { type: "went_away" },
  not_reached: { type: "not_reached" },
  lost: { type: "lost" },
  stopped_by_member: { type: "stopped_by_member" },
  failed: { type: "failed" },
  too_large: { type: "too_large" },
  disk_full: { type: "disk_full" },
  timed_out: { type: "timed_out" },
  invalid_answer: { type: "invalid_answer" },
} as const satisfies {
  [
    K in Exclude<
      ComputerGap["type"],
      "no_desktop_path" | "no_acting_member" | "not_text"
    >
  ]: Extract<ComputerGap, { type: K }>;
};

const FALLBACK = { status: 502, message: "Rewrite failed" } as const;

describe("what a member reads when nothing can run an AI action", () => {
  test("every state of the computer answers for itself, and only one switched off by the member as missing AI", () => {
    for (const gap of Object.values(COMPUTER_GAPS)) {
      const refusal = refusedByComputer(gap, CLOUD_REFUSAL, NOW);
      expect(refusal.code === AI_FAILURE_CODES.role_not_configured).toBe(
        gap.type === "feature_off",
      );
      expect(refusal.message).not.toContain("not configured");
      // It tells them what to do next, and a client never sends it again by
      // itself for a state only the member can change.
      expect(refusal.message).toMatch(
        /try again|Check it in stella desktop|Ask an organization admin/iu,
      );
      expect(refusal.status === 503).toBe(gap.type.endsWith("_unreadable"));
      expect(isUnanticipatedAIFailure(refusal)).toBe(false);
    }
  });

  test("no caller's fallback replaces it", () => {
    for (const gap of Object.values(COMPUTER_GAPS)) {
      const refusal = refusedByComputer(gap, CLOUD_REFUSAL, NOW);
      expect(aiHandlerError(refusal, FALLBACK)).toBe(refusal);
      expect(aiErrorStatusBody(refusal, FALLBACK)).toMatchObject({
        status: refusal.status,
        body: { code: refusal.code, message: refusal.message },
      });
    }
  });

  test("a reached limit says when it resets, and for how long to wait", () => {
    const limited = refusedByComputer(
      COMPUTER_GAPS.limited,
      CLOUD_REFUSAL,
      NOW,
    );
    expect(limited).toMatchObject({
      code: AI_FAILURE_CODES.local_runner_limit_reached,
      retryable: true,
      retryAfterMs: 2 * 60 * 60 * 1000,
      hint: `The limit resets at ${RESETS_AT}.`,
    });
    const unknown = refusedByComputer(
      { type: "limited", resetsAt: null },
      CLOUD_REFUSAL,
      NOW,
    );
    expect(unknown.retryAfterMs).toBeUndefined();
    expect(unknown.hint).toBeUndefined();
  });

  test("whoever keeps AI off the computer is named as the reason", () => {
    expect(
      refusedByComputer(COMPUTER_GAPS.organization_off, CLOUD_REFUSAL, NOW),
    ).toMatchObject({
      status: 403,
      code: CHAT_LOCAL_RUN_REFUSAL.organizationOff,
    });
    expect(
      refusedByComputer(COMPUTER_GAPS.feature_off, CLOUD_REFUSAL, NOW),
    ).toMatchObject({
      status: 403,
      code: AI_FAILURE_CODES.role_not_configured,
      message: expect.stringContaining("Turn it on in Settings"),
    });
    expect(
      refusedByComputer(COMPUTER_GAPS.stopped_by_member, CLOUD_REFUSAL, NOW),
    ).toMatchObject({
      status: 409,
      code: AI_FAILURE_CODES.local_runner_turned_off,
      message:
        SWITCHED_OFF_ON_COMPUTER[AI_FAILURE_CODES.local_runner_turned_off],
    });
  });

  test("an action no computer runs keeps the cloud's refusal, past any fallback", () => {
    const refusal = refusedByCloud({ type: "barred" }, CLOUD_REFUSAL);
    expect(aiHandlerError(refusal, FALLBACK)).toMatchObject({
      status: CLOUD_REFUSAL.status,
      code: CLOUD_REFUSAL.code,
      message: CLOUD_REFUSAL.message,
    });
    expect(
      refusedByComputer({ type: "not_text" }, CLOUD_REFUSAL, NOW).code,
    ).toBe(AI_FAILURE_CODES.role_not_configured);
  });
});
