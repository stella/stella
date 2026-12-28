import { describe, expect, test } from "bun:test";

import { canRunAIAction } from "./organization-ai-availability";
import type { ComputerAIAvailability } from "./organization-ai-availability";
import { OWNED_COMPLETION_KINDS } from "./owned-completion-kinds";

/** What the member's computer says, and whether it takes the kinds it runs. */
const COMPUTER_ANSWERS = {
  ready: { computer: { status: "ready" }, runs: true },
  needs_login: { computer: { status: "needs_login" }, runs: false },
  limited: { computer: { status: "limited", resetsAt: null }, runs: false },
  harness_unavailable: {
    computer: { status: "harness_unavailable" },
    runs: false,
  },
  offline: { computer: { status: "offline" }, runs: false },
  none: { computer: { status: "none" }, runs: false },
  organization_off: { computer: { status: "organization_off" }, runs: false },
  feature_off: { computer: { status: "feature_off" }, runs: false },
  not_permitted: { computer: { status: "not_permitted" }, runs: false },
  unreadable: { computer: { status: "unreadable" }, runs: false },
} as const satisfies {
  [TStatus in ComputerAIAvailability["status"]]: {
    computer: Extract<ComputerAIAvailability, { status: TStatus }>;
    runs: boolean;
  };
};

describe("an AI action", () => {
  for (const { computer, runs } of Object.values(COMPUTER_ANSWERS)) {
    test(`without a cloud model, by a computer that is ${computer.status}: ${runs ? "runs" : "waits"}`, () => {
      const availability = {
        available: false,
        computer,
        computerActionKinds: OWNED_COMPLETION_KINDS,
      };
      for (const kind of OWNED_COMPLETION_KINDS) {
        expect(canRunAIAction(availability, kind)).toBe(runs);
      }
      expect(canRunAIAction(availability, "workflow.start")).toBe(false);
      // The server names the kinds a computer runs; the client does not guess.
      expect(
        canRunAIAction(
          { ...availability, computerActionKinds: ["workflow.start"] },
          "workflow.start",
        ),
      ).toBe(runs);
    });

    test(`a cloud model runs it whatever the computer: ${computer.status}`, () => {
      const availability = {
        available: true,
        computer,
        computerActionKinds: OWNED_COMPLETION_KINDS,
      };
      expect(canRunAIAction(availability, "workflow.start")).toBe(true);
      expect(canRunAIAction(availability, "versions.summarize")).toBe(true);
    });
  }
});
