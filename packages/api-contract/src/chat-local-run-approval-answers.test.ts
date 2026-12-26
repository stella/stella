import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  localRunAnswersSent,
  localRunApprovalAnswers,
  localRunApprovalOffers,
  localRunGrantScopes,
} from "./chat-local-run-approval-answers";
import { CHAT_TOOL_GRANT_SCOPES } from "./chat-tool-grants";
import { DESKTOP_RUNNER_APPROVAL_DECISIONS } from "./desktop-runner-answers";

describe("the answers an approval's card offers", () => {
  test("a run's approval offers only what the run takes, and a denial", async () => {
    await assertProperty(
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

  const ask = {
    decisions: [...DESKTOP_RUNNER_APPROVAL_DECISIONS],
    toolName: "mcp__files__change",
    toolNamedBy: "harness" as const,
  };
  const lastingOnly: (typeof ask)["decisions"] = ["approve_for_session"];

  test("stores an approval of a tool the harness names", () => {
    const offers = localRunApprovalOffers(ask, CHAT_TOOL_GRANT_SCOPES);
    expect(offers).toEqual({ once: true, conversation: "grant", always: true });
    expect(localRunAnswersSent(offers)).toEqual(["approve"]);
  });

  test("leaves the conversation to the run where nothing may be stored", () => {
    for (const asked of [
      { ...ask, toolNamedBy: "agent" as const },
      { ...ask, toolName: "command_execution" },
    ]) {
      const offers = localRunApprovalOffers(asked, CHAT_TOOL_GRANT_SCOPES);
      expect(offers).toEqual({
        once: true,
        conversation: "run",
        always: false,
      });
      expect(localRunAnswersSent(offers)).toEqual([
        "approve",
        "approve_for_session",
      ]);
    }
    expect(localRunApprovalOffers(ask, []).conversation).toBe("run");
  });

  test.each([
    { ...ask, toolNamedBy: "agent" as const },
    { ...ask, toolName: null },
    { ...ask, toolName: "use_connector_secret" },
    { ...ask, toolName: "suggest_changes" },
    { ...ask, decisions: lastingOnly },
  ])(
    "lets no stored approval stand for $toolName named by $toolNamedBy",
    (asked) => {
      expect(localRunGrantScopes(asked)).toEqual([]);
    },
  );
});
