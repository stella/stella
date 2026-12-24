import { describe, expect, test } from "bun:test";

import { canRunAIAction } from "./organization-ai-availability";
import type { ComputerAIAvailability } from "./organization-ai-availability";
import { OWNED_COMPLETION_KINDS } from "./owned-completion-kinds";

const COMPUTER_STATES = {
  ready: { status: "ready" },
  needs_login: { status: "needs_login" },
  limited: { status: "limited", resetsAt: null },
  harness_unavailable: { status: "harness_unavailable" },
  offline: { status: "offline" },
  none: { status: "none" },
  organization_off: { status: "organization_off" },
  feature_off: { status: "feature_off" },
  not_permitted: { status: "not_permitted" },
  unreadable: { status: "unreadable" },
} as const satisfies {
  [TStatus in ComputerAIAvailability["status"]]: Extract<
    ComputerAIAvailability,
    { status: TStatus }
  >;
};

describe("an AI action", () => {
  for (const computer of Object.values(COMPUTER_STATES)) {
    test(`without a cloud model, by a computer that is ${computer.status}`, () => {
      const availability = {
        available: false,
        computer,
        computerActionKinds: OWNED_COMPLETION_KINDS,
      };
      for (const kind of OWNED_COMPLETION_KINDS) {
        expect(canRunAIAction(availability, kind)).toBe(
          computer.status === "ready",
        );
      }
      expect(canRunAIAction(availability, "workflow.start")).toBe(false);
      // The server names the kinds a computer runs; the client does not guess.
      expect(
        canRunAIAction(
          { ...availability, computerActionKinds: ["workflow.start"] },
          "workflow.start",
        ),
      ).toBe(computer.status === "ready");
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
