import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { localRunApprovalAnswers } from "./chat-local-run-approval-answers";
import { DESKTOP_RUNNER_APPROVAL_DECISIONS } from "./desktop-runner-answers";

describe("the answers an approval's card offers", () => {
  test("a run's approval offers only what the run takes, and a denial", () => {
    assertProperty(
      "a run's approval offers only what the run takes, and a denial",
      fc.property(
        fc.subarray([...DESKTOP_RUNNER_APPROVAL_DECISIONS]),
        fc.constantFrom(
          null,
          "command_execution",
          "harness_native_tool",
          "mcp__files__change",
          "web_search",
          "suggest_changes",
        ),
        (decisions, toolName) => {
          const offered = localRunApprovalAnswers({ decisions, toolName });
          expect(offered).toContain("deny");
          for (const answer of offered) {
            expect([...decisions, "deny"]).toContain(answer);
          }
          expect(offered.includes("approve")).toBe(
            decisions.includes("approve"),
          );
          expect(offered.includes("approve_for_session")).toBe(
            decisions.includes("approve_for_session") &&
              toolName !== "suggest_changes",
          );
        },
      ),
    );
  });
});
