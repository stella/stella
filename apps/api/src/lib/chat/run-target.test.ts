import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatLocalRunTarget,
} from "@stll/api-contract/chat-run-target";
import { CHAT_RUN_MODE } from "@stll/api-contract/chat-turn-request";
import { DESKTOP_RUNNER_APPROVAL_MODES } from "@stll/api-contract/desktop-runner";

import {
  chatRunTargetOf,
  hasStoredRunTarget,
  localRunContextUsage,
  NO_STORED_CHAT_RUN_TARGET,
  storedChatRunTarget,
  turnRunTarget,
} from "@/api/lib/chat/run-target";

const LOCAL: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const answer = (localRunContext?: unknown) => ({
  role: "assistant",
  ...(localRunContext === undefined ? {} : { metadata: { localRunContext } }),
});

test("a stored place reads back as chosen, the cloud at Ask included", () => {
  for (const target of [
    LOCAL,
    CHAT_CLOUD_RUN_TARGET,
    chatCloudRunTarget("plan"),
  ]) {
    const stored = storedChatRunTarget(target);
    expect(chatRunTargetOf(stored)).toEqual(target);
    expect(hasStoredRunTarget(stored)).toBe(true);
  }
  expect(hasStoredRunTarget(NO_STORED_CHAT_RUN_TARGET)).toBe(false);
});

describe("the context meter of a thread on the member's computer", () => {
  test("is the latest answer's report, for a thread that runs there", () => {
    const messages = [
      { role: "user" },
      answer({ usedTokens: 10_000, windowTokens: 200_000 }),
      { role: "user" },
      answer({ usedTokens: 48_200, windowTokens: 200_000 }),
      { role: "user" },
    ];
    expect(localRunContextUsage({ target: LOCAL, messages })).toEqual({
      source: "harness",
      reported: { usedTokens: 48_200, windowTokens: 200_000 },
    });
    // A thread back on stella's own models shows stella's estimate.
    expect(
      localRunContextUsage({ target: CHAT_CLOUD_RUN_TARGET, messages }),
    ).toBeUndefined();
  });

  test("reports nothing, never the estimate, before its harness reported", () => {
    // The first turn still running: no answer has a report yet.
    expect(
      localRunContextUsage({
        target: LOCAL,
        messages: [{ role: "user" }, answer()],
      }),
    ).toEqual({ source: "harness", reported: null });
    expect(
      localRunContextUsage({ target: LOCAL, messages: [{ role: "user" }] }),
    ).toEqual({ source: "harness", reported: null });
  });

  test("reports nothing when the latest answer reported none, even if an earlier one did", () => {
    expect(
      localRunContextUsage({
        target: LOCAL,
        messages: [
          answer({ usedTokens: 10_000, windowTokens: 200_000 }),
          answer(),
        ],
      }),
    ).toEqual({ source: "harness", reported: null });
    expect(
      localRunContextUsage({
        target: LOCAL,
        messages: [answer({ usedTokens: 10_000, windowTokens: 0 })],
      }),
    ).toEqual({ source: "harness", reported: null });
  });
});

describe("TurnPlacement.matchesThread", () => {
  const place = async (
    send: Parameters<typeof turnRunTarget>[0]["send"],
    thread: Parameters<typeof turnRunTarget>[0]["thread"],
    ceiling: "ask" | "full_auto" = "full_auto",
  ) => {
    const result = await turnRunTarget({
      readApprovalCeiling: async () =>
        await Promise.resolve(Result.ok(ceiling)),
      send,
      thread,
    });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return panic("turnRunTarget failed in test");
    }
    return result.value;
  };

  test("rejects when a thread-derived placement moves between cloud and local or narrows approvals", async () => {
    const fromCloud = await place({}, CHAT_CLOUD_RUN_TARGET);
    expect(fromCloud.matchesThread(CHAT_CLOUD_RUN_TARGET)).toBe(true);
    expect(fromCloud.matchesThread(LOCAL)).toBe(false);

    const fromLocal = await place({}, LOCAL);
    expect(fromLocal.matchesThread(LOCAL)).toBe(true);
    expect(fromLocal.matchesThread(CHAT_CLOUD_RUN_TARGET)).toBe(false);

    const fromFullAuto = await place({}, chatCloudRunTarget("full_auto"));
    expect(fromFullAuto.matchesThread(chatCloudRunTarget("ask"))).toBe(false);
    expect(fromFullAuto.matchesThread(chatCloudRunTarget("full_auto"))).toBe(
      true,
    );

    const fromAsk = await place({}, chatCloudRunTarget("ask"));
    expect(fromAsk.matchesThread(chatCloudRunTarget("full_auto"))).toBe(true);

    const clamped = await place({}, chatCloudRunTarget("full_auto"), "ask");
    expect(clamped.matchesThread(chatCloudRunTarget("full_auto"))).toBe(true);
    expect(clamped.matchesThread(chatCloudRunTarget("ask"))).toBe(true);
  });

  test("allows a level the send names in any thread, and one its thread gave within the thread's, wherever it runs", async () => {
    const taken = await place({}, chatCloudRunTarget("auto"));
    const sandboxed = await place(
      { runMode: CHAT_RUN_MODE.agent },
      chatCloudRunTarget("auto"),
    );
    const named = await place(
      { runTarget: chatCloudRunTarget("auto") },
      chatCloudRunTarget("auto"),
    );
    for (const approvals of DESKTOP_RUNNER_APPROVAL_MODES) {
      const isWithin = approvals === "auto" || approvals === "full_auto";
      const cloud = chatCloudRunTarget(approvals);
      const local = { ...LOCAL, approvals };
      expect(named.isLevelWithin(cloud)).toBe(true);
      expect(named.isLevelWithin(local)).toBe(true);
      expect(taken.isLevelWithin(cloud)).toBe(isWithin);
      expect(taken.isLevelWithin(local)).toBe(isWithin);
      expect(sandboxed.isLevelWithin(cloud)).toBe(isWithin);
      // Beside a computer the sandbox asks at least.
      expect(sandboxed.isLevelWithin(local)).toBe(false);
    }
  });

  test("accepts a moved thread that ends up in the same place, and ignores moves for named targets", async () => {
    const agentFromLocal = await place(
      { runMode: CHAT_RUN_MODE.agent },
      { ...LOCAL, approvals: "full_auto" },
    );
    expect(agentFromLocal.matchesThread(chatCloudRunTarget("ask"))).toBe(true);
    expect(agentFromLocal.matchesThread(chatCloudRunTarget("plan"))).toBe(
      false,
    );

    const namedLocal = await place({ runTarget: LOCAL }, LOCAL);
    expect(namedLocal.matchesThread(CHAT_CLOUD_RUN_TARGET)).toBe(true);
  });
});
