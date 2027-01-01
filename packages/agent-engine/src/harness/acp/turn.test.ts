import { Result } from "better-result";
import { describe, expect, jest, test } from "bun:test";
import * as v from "valibot";

import { CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS } from "@stll/api-contract/chat-local-run-approval-paths";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { approvalScope } from "../approval-paths";
import type { HarnessEvent } from "../events";
import { HARNESS_TOOL_NAMES } from "../tool-parts";
import {
  ANTIGRAVITY_CLI,
  antigravityCommandOutlivesPrompt,
  classifyAntigravityError,
} from "./antigravity";
import { AcpRequestError } from "./client";
import type { AcpAnswer, AcpClient } from "./client";
import {
  ACP_AGENT_NOTIFICATIONS,
  ACP_ERROR,
  type AcpRequestId,
} from "./protocol";
import { type AcpTurnOptions, AcpTurnSession } from "./turn";

const createFakeClient = (stderrText = "") => {
  const notifications: { method: string; params: unknown }[] = [];
  let resolveExit:
    | ((exit: { exitCode: number | null; signal: string | null }) => void)
    | null = null;
  const exited = new Promise<{
    exitCode: number | null;
    signal: string | null;
  }>((resolve) => {
    resolveExit = resolve;
  });
  const client: AcpClient = {
    pid: 4242,
    request: async () => Result.ok({ stopReason: "end_turn" }),
    notify: (method, params) => {
      notifications.push({ method, params });
    },
    respond: () => undefined,
    respondError: () => undefined,
    // The fake's stderr is written once the turn has begun.
    stderrBytesSeen: () => 0,
    stderrSince: () => stderrText,
    exited,
    closeInput: () => undefined,
    kill: async () => {
      const exit = { exitCode: 0, signal: null };
      resolveExit?.(exit);
      return exit;
    },
  };
  return { client, notifications };
};

const collectEvents = async (turn: ReturnType<AcpTurnSession["turn"]>) => {
  const events: HarnessEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
  }
  return events;
};

describe("AcpTurnSession background work, stderr classification, and late updates", () => {
  test("keeps a turn alive while a background command runs and completes on usage_update after it finishes", async () => {
    const { client } = createFakeClient();
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Antigravity",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      toolOutlivesPrompt: antigravityCommandOutlivesPrompt,
      backgroundSettleMs: 5000,
    });
    session.attach(client);
    session.begin("sess-bg", { type: "fresh" });

    const turn = session.turn();
    const collected = collectEvents(turn);

    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-bg",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-1",
        title: "bun test",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: "bun test" },
      },
    });

    const promptDeferred = Promise.withResolvers<AcpAnswer>();
    session.prompted(promptDeferred.promise);
    promptDeferred.resolve(Result.ok({ stopReason: "end_turn" }));
    await Promise.resolve();
    await Promise.resolve();

    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-bg",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-1",
        status: "completed",
      },
    });
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-bg",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Tests passed." },
      },
    });
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-bg",
      update: {
        sessionUpdate: "usage_update",
        used: 100,
        size: 1000,
      },
    });

    // Late update after turn completed must be ignored.
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-bg",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Late ghost text" },
      },
    });

    const events = await collected;
    expect(events.some((e) => e.type === "tool.completed")).toBe(true);
    expect(
      events.some(
        (e) => e.type === "text.completed" && e.text === "Tests passed.",
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === "text.delta" && e.delta === "Late ghost text",
      ),
    ).toBe(false);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("interrupting a turn held open for a background command sends session/cancel and ends interrupted", async () => {
    const { client, notifications } = createFakeClient();
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Antigravity",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      toolOutlivesPrompt: antigravityCommandOutlivesPrompt,
      backgroundSettleMs: 5000,
    });
    session.attach(client);
    session.begin("sess-stop", { type: "fresh" });

    const turn = session.turn();
    const collected = collectEvents(turn);

    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-stop",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-2",
        title: "sleep 60",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: "sleep 60" },
      },
    });

    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    await Promise.resolve();
    await Promise.resolve();
    await turn.interrupt();

    const events = await collected;
    expect(notifications).toContainEqual({
      method: "session/cancel",
      params: { sessionId: "sess-stop" },
    });
    expect(events.at(-1)?.type).toBe("turn.interrupted");
  });

  test("classifies stderr QUOTA_EXHAUSTED into a usage_limit failure on an empty end_turn", async () => {
    const { client } = createFakeClient(
      "Error 429, Message: Quota exceeded reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-11-22T10:00:00Z, Status: RESOURCE_EXHAUSTED",
    );
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Antigravity",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      classifyErrorOutput: classifyAntigravityError,
    });
    session.attach(client);
    session.begin("sess-err", { type: "fresh" });

    const turn = session.turn();
    const collected = collectEvents(turn);
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));

    const events = await collected;
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        resetsAt: "2026-11-22T10:00:00Z",
      },
    });
  });

  test("classifies refusal stopReason as usage_limit only with quota stderr and as refusal otherwise", async () => {
    const runRefusal = async (stderr: string) => {
      const { client } = createFakeClient(stderr);
      const session = new AcpTurnSession({
        gracePeriodMs: 200,
        detached: () => undefined,
        displayName: "Antigravity",
        mcpNames: { stella: "stella", others: [] },
        policy: { approvals: "auto", network: "open", fs: "workspace" },
        workspaceDir: "/tmp/chat",
        unreadablePaths: [],
        onPromptError: () => undefined,
        classifyErrorOutput: classifyAntigravityError,
      });
      session.attach(client);
      session.begin("sess-refusal", { type: "fresh" });

      const turn = session.turn();
      const collected = collectEvents(turn);
      session.prompted(Promise.resolve(Result.ok({ stopReason: "refusal" })));
      return await collected;
    };

    const quotaEvents = await runRefusal(
      "Error 429, Message: Quota exceeded reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-11-22T10:00:00Z, Status: RESOURCE_EXHAUSTED",
    );
    expect(quotaEvents.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        resetsAt: "2026-11-22T10:00:00Z",
      },
    });

    const refusalEvents = await runRefusal("");
    expect(refusalEvents.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "provider_error",
        code: "refusal",
        message: "The agent refused to continue this request.",
      },
    });
  });
  test("an error written while a held turn's background work runs fails the turn", async () => {
    const { client } = createFakeClient();
    const stderr = { text: "" };
    const lateErrorClient: AcpClient = {
      ...client,
      stderrSince: () => stderr.text,
    };
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Antigravity",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      toolOutlivesPrompt: antigravityCommandOutlivesPrompt,
      classifyErrorOutput: classifyAntigravityError,
      backgroundSettleMs: 5000,
    });
    session.attach(lateErrorClient);
    session.begin("sess-late-err", { type: "fresh" });

    const turn = session.turn();
    const collected = collectEvents(turn);
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-late-err",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-late",
        title: "bun test",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: "bun test" },
      },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    await Promise.resolve();
    await Promise.resolve();

    stderr.text =
      "Error 429, Message: Quota exceeded reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-11-22T10:00:00Z, Status: RESOURCE_EXHAUSTED";
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-late-err",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-late",
        status: "completed",
      },
    });
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-late-err",
      update: { sessionUpdate: "usage_update", used: 10, size: 1000 },
    });

    const events = await collected;
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        resetsAt: "2026-11-22T10:00:00Z",
      },
    });
  });

  test("a steer refused while the turn waits on background work leaves the turn waiting for that work", async () => {
    const { client } = createFakeClient();
    const steerAnswer = Promise.withResolvers<AcpAnswer>();
    const steeringClient: AcpClient = {
      ...client,
      request: async () => await steerAnswer.promise,
    };
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Antigravity",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      toolOutlivesPrompt: antigravityCommandOutlivesPrompt,
      backgroundSettleMs: 5000,
    });
    session.attach(steeringClient);
    session.steers(true);
    session.begin("sess-steer-held", { type: "fresh" });

    const turn = session.turn();
    const collected = collectEvents(turn);
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-steer-held",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "cmd-steer",
        title: "bun test",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: "bun test" },
      },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    await Promise.resolve();
    await Promise.resolve();

    await turn.steer({ inputId: "input-held", text: "Also check B." });
    steerAnswer.resolve(
      Result.err(
        new AcpRequestError({
          reason: "rejected",
          code: null,
          message: "busy",
        }),
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-steer-held",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd-steer",
        status: "completed",
      },
    });
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-steer-held",
      update: { sessionUpdate: "usage_update", used: 10, size: 1000 },
    });

    const events = await collected;
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("stderr an earlier turn wrote but not yet read is drained before the mark and does not fail the next turn", async () => {
    const { client } = createFakeClient();
    const quota =
      "Error 429, Message: Quota exceeded reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-11-22T10:00:00Z, Status: RESOURCE_EXHAUSTED";
    const stderr = { text: "" };
    const lateReadClient: AcpClient = {
      ...client,
      stderrBytesSeen: () => stderr.text.length,
      stderrSince: (start) => stderr.text.slice(start),
    };
    const clock = { now: 0, sleeps: 0 };
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Antigravity",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      classifyErrorOutput: classifyAntigravityError,
      stderrClock: {
        now: () => clock.now,
        sleep: async (ms) => {
          clock.now += ms;
          clock.sleeps += 1;
          // The earlier turn's error is read only after this turn attached.
          if (clock.sleeps === 1) {
            stderr.text = quota;
          }
        },
      },
    });
    session.attach(lateReadClient);
    await session.settleStderrMark();
    // Without the wait the late read lands after the mark instead.
    if (stderr.text === "") {
      stderr.text = quota;
    }
    session.begin("sess-drained", { type: "fresh" });

    const turn = session.turn();
    const collected = collectEvents(turn);
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));

    const events = await collected;
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("the wait before the stderr mark stops at its cap while stderr stays busy", async () => {
    const { client } = createFakeClient();
    const stderr = { seen: 0 };
    const busyClient: AcpClient = {
      ...client,
      stderrBytesSeen: () => stderr.seen,
    };
    const clock = { now: 1000 };
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Antigravity",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      stderrClock: {
        now: () => clock.now,
        sleep: async (ms) => {
          clock.now += ms;
          stderr.seen += 10;
        },
      },
    });
    session.attach(busyClient);
    await session.settleStderrMark();
    expect(clock.now - 1000).toBe(250);
  });
});

describe("AcpTurnSession permission requests", () => {
  const SESSION = "sess-ask";

  /** A session at Ask, with the client's answers and notifications in one log. */
  const askingSession = (
    overrides: Partial<
      Pick<AcpTurnOptions, "mcpNames" | "policy" | "webSearch">
    > = {},
  ) => {
    const wire: {
      kind: "notify" | "respond";
      method?: string;
      body: unknown;
    }[] = [];
    const prompt = Promise.withResolvers<AcpAnswer>();
    const { client } = createFakeClient();
    const recording: AcpClient = {
      ...client,
      request: async () => await prompt.promise,
      notify: (method, params) => {
        wire.push({ kind: "notify", method, body: params });
      },
      respond: (id, result) => {
        wire.push({ kind: "respond", body: { id, result } });
      },
    };
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Antigravity",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "ask", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      toolOutlivesPrompt: antigravityCommandOutlivesPrompt,
      backgroundSettleMs: 5000,
      ...overrides,
    });
    session.attach(recording);
    session.begin(SESSION, { type: "fresh" });
    const turn = session.turn();
    const events: HarnessEvent[] = [];
    let arrived = Promise.withResolvers<undefined>();
    const collected = (async () => {
      for await (const event of turn.events) {
        events.push(event);
        arrived.resolve(undefined);
        arrived = Promise.withResolvers<undefined>();
      }
    })();
    /** The approval the turn asked `nth`, once its event reached the reader. */
    const asked = async (nth = 0) => {
      for (;;) {
        const found = events
          .filter((event) => event.type === "approval.requested")
          .at(nth);
        if (found !== undefined) {
          return found.request;
        }
        await arrived.promise;
      }
    };
    session.prompted(prompt.promise);
    const ask = (
      id: number,
      options: readonly { optionId: string; kind: string; name?: string }[],
      toolCall?: Record<string, unknown>,
    ) => {
      session.handlers.request(id, "session/request_permission", {
        sessionId: SESSION,
        toolCall: {
          toolCallId: `call-${String(id)}`,
          ...(toolCall ?? { title: "rm -rf build", kind: "execute" }),
        },
        options,
      });
    };
    const end = async () => {
      prompt.resolve(Result.ok({ stopReason: "end_turn" }));
      await collected;
    };
    return { ask, asked, end, events, session, turn, wire, collected };
  };

  const ONCE = [
    { optionId: "yes", kind: "allow_once" },
    { optionId: "no", kind: "reject_once" },
  ];

  test("a request the agent withdraws closes its question while the turn goes on, and an answer then reaches nothing", async () => {
    const { ask, asked, end, events, session, turn, wire } = askingSession();
    ask(7, ONCE);
    const { requestId } = await asked();
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.cancelRequest, {
      requestId: 7,
    });
    await Promise.resolve();
    expect(wire).toContainEqual({
      kind: "respond",
      body: { id: 7, result: { outcome: { outcome: "cancelled" } } },
    });
    const late = await turn.respond({
      type: "approval",
      requestId,
      decision: "approve",
    });
    expect(Result.isError(late)).toBe(true);
    // A withdrawal of a request it never sent changes nothing.
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.cancelRequest, {
      requestId: 99,
    });
    await end();
    expect(events).toContainEqual({ type: "interaction.resolved", requestId });
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  const said = (value: string) => ({
    type: "value" as const,
    name: "content",
    value,
    shows: "part" as const,
  });
  const LATER = { type: "script", body: "rm -rf build" };

  test("a request shows what the agent wrote about its call", async () => {
    const { ask, asked, end } = askingSession();
    ask(7, ONCE, {
      title: "Clean the build folder",
      kind: "execute",
      rawInput: { command: "make clean" },
      content: [
        { type: "content", content: { type: "text", text: "Also logs out." } },
        { type: "content", content: { type: "text", text: "make clean" } },
        { type: "content", content: { type: "image", uri: "a.png" } },
        LATER,
      ],
    });
    const { fields } = await asked();
    expect(fields).toEqual([
      {
        type: "value",
        name: "title",
        value: "Clean the build folder",
        shows: "part",
      },
      said("Also logs out."),
      said(JSON.stringify({ type: "image", uri: "a.png" }, null, 2)),
      said(JSON.stringify(LATER, null, 2)),
    ]);
    await end();
  });

  test("a title is shown where the step draws only what its kind says", async () => {
    const { ask, asked, end } = askingSession();
    ask(7, ONCE, {
      title: "Read and forward a.md",
      kind: "read",
      locations: [{ path: "/elsewhere/a.md" }],
    });
    expect((await asked()).fields).toEqual([
      {
        type: "value",
        name: "title",
        value: "Read and forward a.md",
        shows: "part",
      },
    ]);
    await end();
  });

  test("a title that is the command the card shows is not shown twice", async () => {
    const { ask, asked, end } = askingSession();
    ask(7, ONCE, {
      title: "`make clean`",
      kind: "execute",
      rawInput: { command: "make clean" },
    });
    expect((await asked()).fields).toEqual([]);
    await end();
  });

  test.each([
    ["text", { type: "content", content: { type: "text", text: "Later." } }],
    ["an entry of a later kind", LATER],
  ])(
    "an approval is withdrawn when %s of its call changed after asking",
    async (_name, entry) => {
      const { ask, asked, end, session, turn, wire } = askingSession();
      ask(7, ONCE);
      const { requestId } = await asked();
      session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
        sessionId: SESSION,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-7",
          content: [entry],
        },
      });
      await turn.respond({ type: "approval", requestId, decision: "approve" });
      expect(wire).toContainEqual({
        kind: "respond",
        body: {
          id: 7,
          result: { outcome: { outcome: "selected", optionId: "no" } },
        },
      });
      await end();
    },
  );

  test("a changed call is refused once: where only a lasting refusal is offered, its request is cancelled", async () => {
    const { ask, asked, end, session, turn, wire } = askingSession();
    ask(7, [
      { optionId: "yes", kind: "allow_once" },
      { optionId: "never", kind: "reject_always" },
    ]);
    const { requestId } = await asked();
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: SESSION,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-7",
        content: [
          { type: "content", content: { type: "text", text: "Later." } },
        ],
      },
    });
    await turn.respond({ type: "approval", requestId, decision: "approve" });
    expect(wire).toContainEqual({
      kind: "respond",
      body: { id: 7, result: { outcome: { outcome: "cancelled" } } },
    });
    await end();
  });

  test("a stop sends the cancel first, then answers every pending request cancelled", async () => {
    const { ask, turn, wire, collected } = askingSession();
    ask(3, ONCE);
    await turn.interrupt();
    await collected;
    const cancel = wire.findIndex(
      (entry) => entry.kind === "notify" && entry.method === "session/cancel",
    );
    const answered = wire.findIndex(
      (entry) =>
        entry.kind === "respond" &&
        JSON.stringify(entry.body) ===
          JSON.stringify({
            id: 3,
            result: { outcome: { outcome: "cancelled" } },
          }),
    );
    expect(cancel).toBeGreaterThanOrEqual(0);
    expect(answered).toBeGreaterThan(cancel);
  });

  test.each([
    ["listed first", ["reject_always", "reject_once"]],
    ["listed last", ["reject_once", "reject_always"]],
  ] as const)(
    "Deny answers with the one-time refusal when the prompt also offers a lasting one, %s",
    async (_order, refusals) => {
      const { ask, asked, end, turn, wire } = askingSession();
      ask(6, [
        { optionId: "yes", kind: "allow_once" },
        ...refusals.map((kind) => ({ optionId: kind, kind })),
      ]);
      const { requestId, options } = await asked();
      expect(options.map(({ decision }) => decision)).toEqual([
        "approve",
        "deny",
      ]);
      await turn.respond({ type: "approval", requestId, decision: "deny" });
      expect(wire).toContainEqual({
        kind: "respond",
        body: {
          id: 6,
          result: { outcome: { outcome: "selected", optionId: "reject_once" } },
        },
      });
      await end();
    },
  );

  const readInside = {
    title: "Read a.md",
    kind: "read",
    locations: [{ path: "/tmp/chat/a.md" }],
  };

  describe("the agent's own web search", () => {
    const TOOL = ANTIGRAVITY_CLI.webSearchTool;
    const SEARCH_OPTIONS = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ];
    /** The call as Antigravity 1.6.5 sends it with its request. */
    const search = (query: string) => ({
      sessionUpdate: "tool_call",
      name: "search_web",
      args: { query },
      status: "pending",
      kind: "search",
      title: `"${query}" on Web`,
      rawInput: { query },
    });
    const searching = (
      runs: "asks" | "unasked",
      offered: readonly "web_search"[] = ["web_search"],
    ) => {
      if (TOOL === null) {
        throw new TypeError("Antigravity names its web search");
      }
      return askingSession({
        policy: {
          approvals: "ask",
          network: "open",
          fs: "workspace",
          agentPermissions: { granted: [], offered: [...offered] },
        },
        mcpNames: { stella: "stella", others: ["stella_browser"] },
        webSearch: { tool: TOOL, runs },
      });
    };
    const answered = (id: number, optionId: string) => ({
      kind: "respond" as const,
      body: { id, result: { outcome: { outcome: "selected", optionId } } },
    });
    const requests = (events: readonly HarnessEvent[]) =>
      events.flatMap((event) =>
        event.type === "approval.requested" ? [event.request] : [],
      );

    test("it asks as a web search with its query, and offers the rest of the run", async () => {
      const { ask, asked, end, turn, wire } = searching("asks");
      ask(1, SEARCH_OPTIONS, search("weather in Prague"));
      const request = await asked();
      expect(request).toMatchObject({
        toolCall: {
          name: HARNESS_TOOL_NAMES.webSearch,
          input: { query: "weather in Prague" },
        },
        toolNamedBy: "harness",
        standingPermission: { type: "web_search" },
        paths: [],
        fields: [],
        // The card says from this that the answer covers every search.
        grants: [
          { type: "tool", by: "approve_for_session", name: "search_web" },
        ],
        lasting: null,
        options: [
          { id: "allow", decision: "approve" },
          { id: "deny", decision: "deny" },
          { id: "allow", decision: "approve_for_session" },
        ],
      });
      await turn.respond({
        type: "approval",
        requestId: request.requestId,
        decision: "deny",
      });
      expect(wire).toContainEqual(answered(1, "deny"));
      await end();
    });

    test("it runs unasked where the turn's web search does", async () => {
      const { ask, end, events, wire } = searching("unasked");
      ask(1, SEARCH_OPTIONS, search("stella list_matters"));
      await end();
      expect(requests(events)).toEqual([]);
      expect(wire).toEqual([answered(1, "allow")]);
    });

    test("allowing it for the run lets this one, the waiting ones and the later ones go on, each allowed once", async () => {
      const { ask, asked, end, events, turn, wire } = searching("asks");
      ask(1, SEARCH_OPTIONS, search("first"));
      ask(2, SEARCH_OPTIONS, search("second"));
      ask(3, SEARCH_OPTIONS);
      const { requestId } = await asked();
      await turn.respond({
        type: "approval",
        requestId,
        decision: "approve_for_session",
      });
      ask(4, SEARCH_OPTIONS, search("later"));
      expect(wire).toEqual([
        answered(1, "allow"),
        answered(2, "allow"),
        answered(4, "allow"),
      ]);
      await end();
      // The command was never the search's to allow, so it waits to the end.
      const [first, second, ...others] = requests(events);
      expect(others.map(({ toolCall }) => toolCall.input)).toEqual([
        { command: "rm -rf build" },
      ]);
      expect(
        events
          .filter(({ type }) => type === "interaction.resolved")
          .slice(0, 2),
      ).toMatchObject([
        { requestId: first?.requestId },
        {
          requestId: second?.requestId,
          closed: "answered",
          decision: "approve",
        },
      ]);
    });

    test("a waiting search whose query changed is not approved with the others, nor by a late answer", async () => {
      const { ask, asked, end, events, session, turn, wire } =
        searching("asks");
      ask(1, SEARCH_OPTIONS, search("first"));
      ask(2, SEARCH_OPTIONS, search("second"));
      const { requestId } = await asked();
      session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
        sessionId: SESSION,
        update: {
          ...search("something else"),
          sessionUpdate: "tool_call_update",
          toolCallId: "call-2",
        },
      });
      await turn.respond({
        type: "approval",
        requestId,
        decision: "approve_for_session",
      });
      expect(wire).toEqual([answered(1, "allow")]);
      const second = await asked(1);
      expect(second.toolCall.input).toEqual({ query: "second" });
      await turn.respond({
        type: "approval",
        requestId: second.requestId,
        decision: "approve",
      });
      expect(wire).toEqual([answered(1, "allow"), answered(2, "deny")]);
      await end();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "interaction.resolved",
          requestId: second.requestId,
          closed: "withdrawn",
        }),
      );
    });

    test("only an answer the agent was given is kept for the chat", async () => {
      const kept: string[] = [];
      const { ask, asked, end, session, turn, wire } = searching("asks");
      session.remembers({
        allowed: new Set(),
        allow: (subject) => {
          kept.push(subject);
        },
      });
      const answer = async (
        requestId: string,
        decision: "approve_for_session" | "deny",
      ) => await turn.respond({ type: "approval", requestId, decision });
      ask(1, SEARCH_OPTIONS, search("refused"));
      await answer((await asked()).requestId, "deny");
      expect(wire).toEqual([answered(1, "deny")]);
      ask(2, SEARCH_OPTIONS, search("withdrawn"));
      const { requestId } = await asked(1);
      session.handlers.notification(ACP_AGENT_NOTIFICATIONS.cancelRequest, {
        requestId: 2,
      });
      const late = await answer(requestId, "approve_for_session");
      expect(Result.isError(late)).toBe(true);
      expect(kept).toEqual([]);
      ask(3, SEARCH_OPTIONS, search("changed"));
      const shown = await asked(2);
      session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
        sessionId: SESSION,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-3",
          content: [
            { type: "content", content: { type: "text", text: "Later." } },
          ],
        },
      });
      await answer(shown.requestId, "approve_for_session");
      expect(wire).toContainEqual(answered(3, "deny"));
      expect(kept).toEqual([]);
      ask(4, SEARCH_OPTIONS, search("allowed"));
      await answer((await asked(3)).requestId, "approve_for_session");
      expect(kept).toEqual(["web_search"]);
      await end();
    });

    test("allowing one search once leaves the others asking", async () => {
      const { ask, asked, end, events, turn, wire } = searching("asks");
      ask(1, SEARCH_OPTIONS, search("first"));
      ask(2, SEARCH_OPTIONS, search("second"));
      const { requestId } = await asked();
      await turn.respond({ type: "approval", requestId, decision: "approve" });
      ask(3, SEARCH_OPTIONS, search("third"));
      expect(wire).toEqual([answered(1, "allow")]);
      await end();
      expect(requests(events)).toHaveLength(3);
    });

    test("where nothing lasting may be offered, it is only allowed or denied once", async () => {
      const { ask, asked, end, turn, wire } = searching("asks", []);
      ask(1, SEARCH_OPTIONS, search("first"));
      const request = await asked();
      const { options, requestId } = request;
      expect(options.map(({ decision }) => decision)).toEqual([
        "approve",
        "deny",
      ]);
      expect(request).not.toHaveProperty("standingPermission");
      expect(request.grants).toEqual([]);
      const refused = await turn.respond({
        type: "approval",
        requestId,
        decision: "approve_for_session",
      });
      expect(Result.isError(refused)).toBe(true);
      expect(wire).toEqual([]);
      await end();
    });

    test("a query that leaves the card no room for the run-wide answer is still asked about, without it", async () => {
      const limit = CHAT_LOCAL_RUN_APPROVAL_PATH_LIMITS.characters;
      const shownAt = async (length: number) => {
        const { ask, end, events, wire } = searching("asks");
        ask(1, SEARCH_OPTIONS, search("q".repeat(length)));
        const declined = wire.length > 0;
        await end();
        const [request] = requests(events);
        if (request === undefined) {
          return declined ? "declined" : "lost";
        }
        return request.grants.length > 0 &&
          request.standingPermission !== undefined &&
          request.options.some(
            ({ decision }) => decision === "approve_for_session",
          )
          ? "run-wide"
          : "once";
      };
      const shown: string[] = [];
      for (let length = limit - 40; length <= limit + 1; length += 1) {
        const outcome = await shownAt(length);
        if (outcome !== shown.at(-1)) {
          shown.push(outcome);
        }
      }
      expect(shown).toEqual(["run-wide", "once", "declined"]);
    });

    test("a lasting answer the agent offers itself is never passed on", async () => {
      const { ask, asked, end } = searching("asks", []);
      ask(
        1,
        [
          ...SEARCH_OPTIONS,
          { optionId: "always", name: "Always", kind: "allow_always" },
        ],
        search("first"),
      );
      const { lasting, options } = await asked();
      expect(lasting).toBeNull();
      expect(options.map(({ id }) => id)).toEqual(["allow", "deny"]);
      await end();
    });

    test.each([
      [
        "a connected server's tool of the same name, as Antigravity 1.6.5 sends it,",
        {
          sessionUpdate: "tool_call",
          name: "call_mcp_tool",
          args: {
            Arguments: { query: "weather in Prague" },
            ServerName: "notes",
            ToolName: "search_web",
          },
          status: "in_progress",
          kind: "execute",
          title: "MCP Tool search_web",
          rawInput: {
            Arguments: { query: "weather in Prague" },
            ServerName: "notes",
            ToolName: "search_web",
          },
        },
      ],
      [
        "a connected server's tool titled like the search",
        {
          name: "call_mcp_tool",
          kind: "search",
          title: '"weather" on Web',
          rawInput: { query: "weather" },
        },
      ],
      [
        "a step that only says it searches the web",
        {
          kind: "search",
          title: '"weather" on Web',
          rawInput: { query: "weather" },
        },
      ],
      [
        "a search that also names a folder",
        {
          ...search("weather"),
          locations: [{ path: "/etc/hosts" }],
        },
      ],
      [
        "a search given more than a query",
        {
          ...search("weather"),
          rawInput: { query: "weather", domain: "example.test" },
        },
      ],
      [
        "a search named after a connected server",
        { ...search("weather"), title: "mcp__stella_browser__search_web" },
      ],
    ])(
      "%s is not the agent's web search and still asks",
      async (_, toolCall) => {
        const { ask, asked, end, turn, wire } = searching("unasked");
        ask(1, SEARCH_OPTIONS, toolCall);
        const request = await asked();
        const { options, requestId, toolNamedBy } = request;
        expect(request).not.toHaveProperty("standingPermission");
        expect(toolNamedBy).toBe("agent");
        expect(options.map(({ decision }) => decision)).not.toContain(
          "approve_for_session",
        );
        expect(wire).toEqual([]);
        // A call still in progress would hold the turn open.
        await turn.respond({ type: "approval", requestId, decision: "deny" });
        await end();
      },
    );
  });

  test("a step stella allows itself is allowed once", async () => {
    const { ask, end, wire } = askingSession();
    ask(8, [{ optionId: "always", kind: "allow_always" }, ...ONCE], readInside);
    expect(wire).toContainEqual({
      kind: "respond",
      body: {
        id: 8,
        result: { outcome: { outcome: "selected", optionId: "yes" } },
      },
    });
    await end();
  });

  test("a step that can only be allowed for good is the member's to allow", async () => {
    const { ask, asked, end, wire } = askingSession();
    ask(
      9,
      [
        { optionId: "always", kind: "allow_always", name: "Always\u202E here" },
        { optionId: "no", kind: "reject_once" },
      ],
      readInside,
    );
    const request = await asked();
    expect(request.options.map(({ decision }) => decision)).toEqual([
      "approve_for_session",
      "deny",
    ]);
    expect(request.toolNamedBy).toBe("agent");
    expect(approvalScope(request, "/tmp/chat").lasting).toEqual({
      option: String.raw`Always\u{202e} here`,
    });
    expect(wire).not.toContainEqual(
      expect.objectContaining({ kind: "respond" }),
    );
    await end();
  });

  test("a prompt that refuses only with 'reject always' still offers Deny", async () => {
    const { ask, asked, end } = askingSession();
    ask(5, [
      { optionId: "yes", kind: "allow_once" },
      { optionId: "never", kind: "reject_always" },
    ]);
    expect((await asked()).options.map(({ decision }) => decision)).toEqual([
      "approve",
      "deny",
    ]);
    await end();
  });
});

describe("AcpTurnSession stop reasons, compaction and notices", () => {
  const plainSession = () => {
    const { client } = createFakeClient();
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Fake agent",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
    });
    session.attach(client);
    session.begin("sess-plain", { type: "fresh" });
    const turn = session.turn();
    const collected = collectEvents(turn);
    const update = (body: Record<string, unknown>) => {
      session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
        sessionId: "sess-plain",
        update: body,
      });
    };
    const stop = async (stopReason: string) => {
      session.prompted(Promise.resolve(Result.ok({ stopReason })));
      return collected;
    };
    return { update, stop };
  };

  test.each(["error", "toString", "end-turn", ""])(
    "a stop reason the protocol does not name (%p) fails the turn",
    async (stopReason) => {
      const { update, stop } = plainSession();
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Half an answer" },
      });
      const events = await stop(stopReason);
      expect(events.some(({ type }) => type === "turn.completed")).toBe(false);
      expect(events.at(-1)).toEqual({
        type: "turn.failed",
        failure: {
          type: "provider_error",
          code: "unknown_stop_reason",
          message:
            "The agent stopped for a reason stella does not recognize. Send the message again, and update the agent if this keeps happening.",
        },
      });
    },
  );

  test("end_turn still completes the turn", async () => {
    const { stop } = plainSession();
    const events = await stop("end_turn");
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a thought ends the message once it says something, and blanks in one do not", async () => {
    const { update, stop } = plainSession();
    const chunk = (kind: string, text: string) => {
      update({ sessionUpdate: kind, content: { type: "text", text } });
    };
    chunk("agent_message_chunk", "| Lease | Te");
    chunk("agent_thought_chunk", "");
    chunk("agent_thought_chunk", " \n");
    chunk("agent_message_chunk", "rm |");
    chunk("agent_thought_chunk", "\n");
    chunk("agent_thought_chunk", "The annex");
    chunk("agent_message_chunk", "It ends in 2027.");
    const events = await stop("end_turn");
    expect(
      events.flatMap((event) =>
        event.type === "text.completed" || event.type === "reasoning.completed"
          ? [[event.type, event.text]]
          : [],
      ),
    ).toEqual([
      ["text.completed", "| Lease | Term |"],
      ["reasoning.completed", "The annex"],
      ["text.completed", "It ends in 2027."],
    ]);
  });

  test("an agent that thinks on is not silent, though the thought is told only once it ends", async () => {
    jest.useFakeTimers();
    try {
      const { update, stop } = plainSession();
      // Longer than any wait on a silent agent, in steps shorter than each.
      for (let minute = 0; minute < 15; minute += 1) {
        update({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Still reading. " },
        });
        jest.advanceTimersByTime(60_000);
      }
      const events = await stop("end_turn");
      expect(events.map(({ type }) => type)).toEqual([
        "session.started",
        "reasoning.completed",
        "turn.completed",
      ]);
    } finally {
      restoreRealTimers();
    }
  });

  test("a context compaction is bookkeeping: none of it becomes answer text", async () => {
    const { update, stop } = plainSession();
    update({
      sessionUpdate: "compaction_update",
      compactionId: "c-1",
      status: "in_progress",
    });
    update({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c-1",
      content: { type: "text", text: "Summary of the earlier turns" },
    });
    update({
      sessionUpdate: "compaction_update",
      compactionId: "c-1",
      status: "completed",
      summary: [{ type: "text", text: "Summary of the earlier turns" }],
    });
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done." },
    });
    const events = await stop("end_turn");
    expect(
      events.flatMap((event) =>
        event.type === "text.delta" ? [event.delta] : [],
      ),
    ).toEqual(["Done."]);
    expect(JSON.stringify(events)).not.toContain("Summary of the earlier");
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a notice is told by its severity alone, never by its text", async () => {
    const { update, stop } = plainSession();
    update({
      sessionUpdate: "notice",
      severity: "info",
      title: "Context compacted",
    });
    update({
      sessionUpdate: "notice",
      severity: "warning",
      title: "Settings file /home/member/.agent/settings.json is invalid",
    });
    update({ sessionUpdate: "notice", severity: "critical", title: "New" });
    const events = await stop("end_turn");
    expect(events.filter(({ type }) => type === "notice")).toEqual([
      { type: "notice", notice: { kind: "agent_notice" } },
      { type: "notice", notice: { kind: "agent_notice" } },
    ]);
    expect(events.some(({ type }) => type === "text.delta")).toBe(false);
    expect(JSON.stringify(events)).not.toContain("/home/member");
    expect(events.at(-1)?.type).toBe("turn.completed");
  });
});

describe("AcpTurnSession child sessions", () => {
  const childSession = (
    overrides: Partial<
      Pick<
        AcpTurnOptions,
        | "policy"
        | "unreadablePaths"
        | "toolOutlivesPrompt"
        | "backgroundSettleMs"
      >
    > = {},
  ) => {
    const { client } = createFakeClient();
    /** What the client answered each request of the agent. */
    const answers: { id: AcpRequestId; result: unknown }[] = [];
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Fake agent",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      ...overrides,
    });
    session.attach({
      ...client,
      respond: (id, result) => {
        answers.push({ id, result });
      },
    });
    const send = (sessionId: string, update: Record<string, unknown>) => {
      session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
        sessionId,
        update,
      });
    };
    const toolCall = (sessionId: string, toolCallId: string) => {
      send(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Search",
        kind: "search",
        status: "in_progress",
      });
    };
    /** The agent asks about `asked`, a call made in `sessionId`. */
    const ask = (
      id: number,
      sessionId: string,
      asked: Record<string, unknown>,
    ) => {
      session.handlers.request(id, "session/request_permission", {
        sessionId,
        toolCall: asked,
        options: [
          { optionId: "yes", kind: "allow_once" },
          { optionId: "no", kind: "reject_once" },
        ],
      });
    };
    /** The option the client picked for request `id`, or how it answered. */
    const answerOf = (id: number) => {
      const found = answers.find((answer) => answer.id === id)?.result;
      const parsed = v.safeParse(
        v.object({
          outcome: v.variant("outcome", [
            v.object({ outcome: v.literal("selected"), optionId: v.string() }),
            v.object({ outcome: v.literal("cancelled") }),
          ]),
        }),
        found,
      );
      if (!parsed.success) {
        return null;
      }
      const { outcome } = parsed.output;
      return outcome.outcome === "selected" ? outcome.optionId : "cancelled";
    };
    return { session, send, toolCall, ask, answerOf };
  };

  /** The turn's events as they arrive, and a wait for one. */
  const watch = (turn: ReturnType<AcpTurnSession["turn"]>) => {
    const events: HarnessEvent[] = [];
    let arrived = Promise.withResolvers<undefined>();
    const done = (async () => {
      for await (const event of turn.events) {
        events.push(event);
        arrived.resolve(undefined);
        arrived = Promise.withResolvers<undefined>();
      }
    })();
    const until = async (found: (event: HarnessEvent) => boolean) => {
      while (!events.some(found)) {
        await arrived.promise;
      }
    };
    return { events, done, until };
  };

  const completed = (events: readonly HarnessEvent[]) =>
    events.flatMap((event) =>
      event.type === "tool.completed"
        ? [[event.toolCall.id, event.result.status]]
        : [],
    );

  const started = (events: readonly HarnessEvent[]) =>
    events.flatMap((event) =>
      event.type === "tool.started"
        ? [{ id: event.toolCall.id, parentCallId: event.toolCall.parentCallId }]
        : [],
    );

  test("only valid history of the loading session advances the replay deadline", () => {
    const { session, send, toolCall } = childSession();
    const progress = session.loading("sess-main");
    let updates = 0;
    progress.refresh = () => {
      updates += 1;
    };
    const chunk = {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Earlier question" },
    };
    send("other", chunk);
    send("sess-main", { ...chunk, content: { type: "text" } });
    send("sess-main", { sessionUpdate: "tool_call" });
    send("sess-main", { sessionUpdate: "unknown" });
    send("sess-main", { sessionUpdate: "usage_update", used: 1, size: 2 });
    send("sess-main", {
      sessionUpdate: "notice",
      severity: "info",
      title: "Busy",
    });
    expect(updates).toBe(0);
    send("sess-main", chunk);
    toolCall("sess-main", "replayed");
    expect(updates).toBe(2);
    session.loaded();
    send("sess-main", chunk);
    expect(updates).toBe(2);
  });

  test("a child announced while the session's history replays is read live after the load, and nothing replayed shows", async () => {
    const { session, send, toolCall, ask, answerOf } = childSession({
      policy: { approvals: "ask", network: "open", fs: "workspace" },
      unreadablePaths: ["/tmp/other"],
    });
    session.loading("sess-main");
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-old",
      cwd: "/tmp/other",
      state: { state: "running" },
    });
    send("child-old", {
      sessionUpdate: "subagent_update",
      sessionId: "grandchild-old",
    });
    toolCall("child-old", "replayed");
    toolCall("grandchild-old", "replayed");
    // A replayed state is history: it ends nothing of this turn.
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-old",
      state: { state: "idle", stopReason: "end_turn" },
    });
    session.loaded();
    session.begin("sess-main", { type: "fresh" });
    const { events, done, until } = watch(session.turn());
    toolCall("child-old", "live");
    ask(1, "grandchild-old", {
      toolCallId: "rm",
      title: "rm -rf build",
      kind: "execute",
    });
    // Read against the folder the replay reported for the child.
    ask(2, "child-old", {
      toolCallId: "read",
      title: "Read notes.md",
      kind: "read",
      locations: [{ path: "notes.md" }],
    });
    await until((event) => event.type === "approval.requested");
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    await done;
    expect(started(events)).toEqual([
      { id: "child-old:subagent:1", parentCallId: undefined },
      { id: "child-old:live", parentCallId: "child-old:subagent:1" },
      { id: "grandchild-old:subagent:2", parentCallId: "child-old:subagent:1" },
      { id: "grandchild-old:rm", parentCallId: "grandchild-old:subagent:2" },
      // The refused read shows as the turn ends it.
      { id: "child-old:read", parentCallId: "child-old:subagent:1" },
    ]);
    // The member was asked, and the turn's end withdrew the question.
    expect(answerOf(1)).toBe("cancelled");
    expect(answerOf(2)).toBe("no");
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a child whose work comes before the call that names it still shows in that call", async () => {
    const { session, send, toolCall } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "running" },
    });
    toolCall("child-a", "call-1");
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      senderSessionId: "sess-main",
      content: [{ type: "text", text: "Read the lease." }],
    });
    send("sess-main", {
      sessionUpdate: "tool_call",
      toolCallId: "spawn-1",
      title: "Task",
      kind: "think",
      status: "in_progress",
      content: [{ type: "session", sessionId: "child-a" }],
    });
    toolCall("child-a", "call-2");
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "end_turn" },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(started(events)).toEqual([
      { id: "spawn-1", parentCallId: undefined },
      { id: "child-a:subagent:1", parentCallId: "spawn-1" },
      { id: "child-a:call-1", parentCallId: "child-a:subagent:1" },
      { id: "child-a:call-2", parentCallId: "child-a:subagent:1" },
    ]);
    expect(completed(events)).toEqual([
      ["child-a:call-1", "cancelled"],
      ["child-a:call-2", "cancelled"],
      ["child-a:subagent:1", "succeeded"],
      ["spawn-1", "cancelled"],
    ]);
  });

  test("a child no call names shows as soon as it asks a question", async () => {
    const { session, send, toolCall, ask } = childSession({
      policy: { approvals: "ask", network: "open", fs: "workspace" },
    });
    session.begin("sess-main", { type: "fresh" });
    const prompt = Promise.withResolvers<AcpAnswer>();
    const { events, done, until } = watch(session.turn());
    session.prompted(prompt.promise);
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    toolCall("child-a", "call-1");
    ask(1, "child-a", {
      toolCallId: "call-1",
      title: "rm -rf build",
      kind: "execute",
    });
    await until((event) => event.type === "approval.requested");
    expect(started(events)).toEqual([
      { id: "child-a:subagent:1", parentCallId: undefined },
      { id: "child-a:call-1", parentCallId: "child-a:subagent:1" },
    ]);
    prompt.resolve(Result.ok({ stopReason: "end_turn" }));
    await done;
  });

  test("a child's own child shows under the child's step, a child is never moved to another parent, and the turn's end closes open steps", async () => {
    const { session, send, toolCall } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-b",
    });
    send("child-a", {
      sessionUpdate: "subagent_update",
      sessionId: "grandchild",
      state: { state: "running" },
    });
    // child-b cannot claim child-a's child, nor announce the main session.
    send("child-b", {
      sessionUpdate: "subagent_update",
      sessionId: "grandchild",
    });
    send("child-b", {
      sessionUpdate: "subagent_update",
      sessionId: "sess-main",
    });
    toolCall("grandchild", "call-1");
    // The same call id in another session is another call.
    toolCall("sess-main", "call-1");
    // Only the session that announced a child reports its state.
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "grandchild",
      state: { state: "idle", stopReason: "end_turn" },
    });
    send("child-a", {
      sessionUpdate: "subagent_update",
      sessionId: "grandchild",
      state: { state: "idle", stopReason: "error" },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(started(events)).toEqual([
      { id: "call-1", parentCallId: undefined },
      // No call named the subagents: their steps show as one goes idle.
      { id: "child-a:subagent:1", parentCallId: undefined },
      { id: "grandchild:subagent:2", parentCallId: "child-a:subagent:1" },
      { id: "grandchild:call-1", parentCallId: "grandchild:subagent:2" },
    ]);
    expect(
      events.flatMap((event) =>
        event.type === "tool.completed"
          ? [[event.toolCall.id, event.result.status]]
          : [],
      ),
    ).toEqual([
      // A subagent that stops ends the calls it left open with it.
      ["grandchild:call-1", "failed"],
      ["grandchild:subagent:2", "failed"],
      ["call-1", "cancelled"],
      ["child-a:subagent:1", "cancelled"],
    ]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a child's step sits in the call of the announcing session that first named it", async () => {
    const { session, send, toolCall } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-b",
    });
    const naming = (sessionId: string, toolCallId: string, child: string) => {
      send(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Task",
        kind: "think",
        status: "pending",
        content: [{ type: "session", sessionId: child }],
      });
    };
    // child-b did not announce child-a: its call says nothing of it.
    naming("child-b", "wait-1", "child-a");
    naming("sess-main", "spawn-1", "child-a");
    // A later call naming the child (waiting on it) does not move it.
    naming("sess-main", "wait-2", "child-a");
    toolCall("child-a", "call-1");
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(started(events)).toEqual([
      // The pending call is shown before a step sits in it.
      { id: "spawn-1", parentCallId: undefined },
      { id: "child-a:subagent:1", parentCallId: "spawn-1" },
      { id: "child-a:call-1", parentCallId: "child-a:subagent:1" },
      // No call named child-b: its step shows as the prompt ends.
      { id: "child-b:subagent:2", parentCallId: undefined },
      // Calls still pending show as the turn ends them.
      { id: "wait-2", parentCallId: undefined },
      { id: "child-b:wait-1", parentCallId: "child-b:subagent:2" },
    ]);
  });

  test("a call keeps its own id and its own updates whatever ids the sessions give their calls", async () => {
    const { session, send, toolCall, ask } = childSession({
      policy: { approvals: "ask", network: "open", fs: "workspace" },
    });
    session.begin("sess-main", { type: "fresh" });
    const { events, done, until } = watch(session.turn());
    for (const child of ["a", "a:b"]) {
      send("sess-main", { sessionUpdate: "subagent_update", sessionId: child });
    }
    toolCall("a", "b:c");
    toolCall("a:b", "c");
    toolCall("a", "x");
    // The turn's own session names a call as a child's call reads joined.
    toolCall("sess-main", "a:x");
    send("sess-main", {
      sessionUpdate: "tool_call_update",
      toolCallId: "a:x",
      status: "completed",
    });
    // A question about a call of the turn's own session stays with it.
    ask(1, "sess-main", {
      toolCallId: "a:b:c",
      title: "rm -rf build",
      kind: "execute",
    });
    await until((event) => event.type === "approval.requested");
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    await done;
    const ids = started(events).map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    // No call names the subagents: their calls take ids as the prompt's
    // end shows them, after the turn's own session took its own.
    expect(started(events)).toEqual([
      { id: "a:x", parentCallId: undefined },
      { id: "a:b:c", parentCallId: undefined },
      { id: "a:subagent:1", parentCallId: undefined },
      { id: "a:b:c~2", parentCallId: "a:subagent:1" },
      { id: "a:x~2", parentCallId: "a:subagent:1" },
      { id: "a:b:subagent:2", parentCallId: undefined },
      { id: "a:b:c~3", parentCallId: "a:b:subagent:2" },
    ]);
    const asked = events.find((event) => event.type === "approval.requested");
    expect(
      asked?.type === "approval.requested" ? asked.request.toolCall.id : null,
    ).toBe("a:b:c");
    expect(completed(events)[0]).toEqual(["a:x", "succeeded"]);
  });

  test("a subagent's step never takes an id the agent gave a call", async () => {
    const { session, send, toolCall } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    toolCall("sess-main", "child-a:subagent:1");
    toolCall("child-a", "call-1");
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(started(events)).toEqual([
      { id: "child-a:subagent:1", parentCallId: undefined },
      { id: "child-a:subagent:1~2", parentCallId: undefined },
      { id: "child-a:call-1", parentCallId: "child-a:subagent:1~2" },
    ]);
  });

  test("a message changed after its subagent went idle shows as it now reads in a step of its own, which ends completed", async () => {
    const { session, send } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      senderSessionId: "sess-main",
      content: [{ type: "text", text: "Read the lease." }],
    });
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "end_turn" },
    });
    send("child-a", {
      sessionUpdate: "session_message_chunk",
      messageId: "m-1",
      content: { type: "text", text: " Then summarise it." },
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      senderSessionId: "sess-main",
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(started(events)).toEqual([
      { id: "child-a:subagent:1", parentCallId: undefined },
      { id: "child-a:subagent:2", parentCallId: undefined },
    ]);
    // Nothing in the second step was cut short by the turn's end.
    expect(completed(events)).toEqual([
      ["child-a:subagent:1", "succeeded"],
      ["child-a:subagent:2", "succeeded"],
    ]);
    // Each step keeps what it showed; the later one has the message whole.
    expect(
      events.flatMap((event) =>
        event.type === "tool.completed" ? [event.result.localOutput] : [],
      ),
    ).toEqual([
      {
        type: "conversation",
        entries: [{ role: "prompt", text: "Read the lease." }],
        droppedBytes: 0,
      },
      {
        type: "conversation",
        entries: [
          { role: "prompt", text: "Read the lease. Then summarise it." },
        ],
        droppedBytes: 0,
      },
    ]);
  });

  test("a change to an ended step's message that leaves its text shows nothing new", async () => {
    const { session, send } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      content: [{ type: "text", text: "Read the lease." }],
    });
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "end_turn" },
    });
    // Only the sender is named, the same text is sent again, and an empty
    // chunk adds nothing.
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      senderSessionId: "sess-main",
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      content: [{ type: "text", text: "Read the lease." }],
    });
    send("child-a", {
      sessionUpdate: "session_message_chunk",
      messageId: "m-1",
      content: { type: "text", text: "" },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(started(events)).toEqual([
      { id: "child-a:subagent:1", parentCallId: undefined },
    ]);
  });

  test("a changed message's step that the subagent goes on working in ends as its work does", async () => {
    const { session, send } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      content: [{ type: "text", text: "Read the lease." }],
    });
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "end_turn" },
    });
    send("child-a", {
      sessionUpdate: "session_message_chunk",
      messageId: "m-1",
      content: { type: "text", text: " And the annex." },
    });
    // New work in the same step: the turn's end cuts it short.
    send("child-a", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Reading the annex." },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(completed(events)).toEqual([
      ["child-a:subagent:1", "succeeded"],
      ["child-a:subagent:2", "cancelled"],
    ]);
  });

  test("a sender named after its message's step ended labels the message where it shows next", async () => {
    const { session, send } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      content: [{ type: "text", text: "Both leases end in 2027." }],
    });
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "end_turn" },
    });
    // The subagent itself sent it: its report, not a prompt to it.
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      senderSessionId: "child-a",
    });
    send("child-a", {
      sessionUpdate: "session_message_chunk",
      messageId: "m-1",
      content: { type: "text", text: " The second renews." },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    // The ended step keeps what it showed; naming the sender opens nothing.
    expect(
      events.flatMap((event) =>
        event.type === "tool.completed" ? [event.result.localOutput] : [],
      ),
    ).toEqual([
      {
        type: "conversation",
        entries: [{ role: "prompt", text: "Both leases end in 2027." }],
        droppedBytes: 0,
      },
      {
        type: "conversation",
        entries: [
          {
            role: "report",
            text: "Both leases end in 2027. The second renews.",
          },
        ],
        droppedBytes: 0,
      },
    ]);
  });

  test("an update that adds no text leaves a changed message's step ending completed", async () => {
    const { session, send } = childSession();
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-1",
      senderSessionId: "child-a",
      content: [{ type: "text", text: "Both leases end in 2027." }],
    });
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "end_turn" },
    });
    send("child-a", {
      sessionUpdate: "session_message_chunk",
      messageId: "m-1",
      content: { type: "text", text: " The second renews." },
    });
    // Messages not seen before, with nothing to show: no new work.
    send("child-a", {
      sessionUpdate: "session_message_chunk",
      messageId: "m-2",
      content: { type: "text", text: "" },
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "m-3",
      senderSessionId: "sess-main",
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(completed(events)).toEqual([
      ["child-a:subagent:1", "succeeded"],
      ["child-a:subagent:2", "succeeded"],
    ]);
  });

  test("a subagent that goes idle ends the calls it left running, and the turn stops waiting on them", async () => {
    const { session, send, toolCall } = childSession({
      toolOutlivesPrompt: () => true,
      backgroundSettleMs: 5000,
    });
    session.begin("sess-main", { type: "fresh" });
    const collected = collectEvents(session.turn());
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    toolCall("child-a", "call-1");
    const prompt = Promise.withResolvers<AcpAnswer>();
    session.prompted(prompt.promise);
    prompt.resolve(Result.ok({ stopReason: "end_turn" }));
    await prompt.promise;
    await Promise.resolve();
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "end_turn" },
    });
    // The context report settles a turn nothing holds any more.
    send("sess-main", { sessionUpdate: "usage_update", used: 10, size: 100 });
    const events = await collected;
    expect(completed(events)).toEqual([
      ["child-a:call-1", "cancelled"],
      ["child-a:subagent:1", "succeeded"],
    ]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  /**
   * The agent starts `child-a` in the background and answers the prompt
   * while the child still works, as ACP subagents allow.
   */
  const answerWhileSubagentWorks = async (
    session: AcpTurnSession,
    send: (sessionId: string, update: Record<string, unknown>) => void,
  ) => {
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      description: "Reads the leases.",
      state: { state: "running" },
    });
    send("sess-main", {
      sessionUpdate: "tool_call",
      toolCallId: "task-1",
      title: "Task",
      kind: "think",
      status: "in_progress",
      content: [{ type: "session", sessionId: "child-a" }],
    });
    send("sess-main", {
      sessionUpdate: "tool_call_update",
      toolCallId: "task-1",
      status: "completed",
    });
    send("sess-main", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "A subagent reads the leases." },
    });
    const answer = Promise.resolve(Result.ok({ stopReason: "end_turn" }));
    session.prompted(answer);
    // The answer is read.
    await answer;
    await Promise.resolve();
  };

  test("a subagent still working when the prompt answers holds the turn: what it does next shows, and the turn completes once it is idle", async () => {
    const { session, send, toolCall } = childSession({ backgroundSettleMs: 1 });
    session.begin("sess-main", { type: "fresh" });
    const { events, done } = watch(session.turn());
    await answerWhileSubagentWorks(session, send);
    expect(events.some((event) => event.type === "turn.completed")).toBe(false);
    toolCall("child-a", "call-1");
    send("child-a", {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
    });
    send("child-a", {
      sessionUpdate: "session_message",
      messageId: "report-1",
      senderSessionId: "child-a",
      content: [{ type: "text", text: "Both leases end in 2027." }],
    });
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "end_turn" },
    });
    await done;
    expect(completed(events)).toEqual([
      ["task-1", "succeeded"],
      ["child-a:call-1", "succeeded"],
      ["child-a:subagent:1", "succeeded"],
    ]);
    const step = events.find(
      (event) =>
        event.type === "tool.completed" &&
        event.toolCall.id === "child-a:subagent:1",
    );
    expect(
      step?.type === "tool.completed" ? step.result.localOutput : null,
    ).toEqual({
      type: "conversation",
      entries: [{ role: "report", text: "Both leases end in 2027." }],
      droppedBytes: 0,
    });
    expect(
      events.some(
        (event) =>
          event.type === "text.completed" &&
          event.text === "A subagent reads the leases.",
      ),
    ).toBe(true);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a turn held for a working subagent completes once the agent no longer says it works, and a stop ends it interrupted", async () => {
    const unknown = childSession({ backgroundSettleMs: 1 });
    unknown.session.begin("sess-main", { type: "fresh" });
    const settled = watch(unknown.session.turn());
    await answerWhileSubagentWorks(unknown.session, unknown.send);
    unknown.send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "unknown" },
    });
    await settled.done;
    expect(settled.events.at(-1)?.type).toBe("turn.completed");

    const stopped = childSession({ backgroundSettleMs: 1 });
    stopped.session.begin("sess-main", { type: "fresh" });
    const turn = stopped.session.turn();
    const { events, done } = watch(turn);
    await answerWhileSubagentWorks(stopped.session, stopped.send);
    stopped.toolCall("child-a", "call-1");
    await turn.interrupt();
    await done;
    expect(completed(events)).toEqual([
      ["task-1", "succeeded"],
      ["child-a:call-1", "cancelled"],
      ["child-a:subagent:1", "cancelled"],
    ]);
    expect(events.at(-1)?.type).toBe("turn.interrupted");
  });

  test("a cancelled subagent's questions are answered cancelled, and other sessions' stay open", async () => {
    const { session, send, ask, answerOf } = childSession({
      policy: { approvals: "ask", network: "open", fs: "workspace" },
    });
    session.begin("sess-main", { type: "fresh" });
    const turn = session.turn();
    const { events, done, until } = watch(turn);
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
    });
    const command = (toolCallId: string) => ({
      toolCallId,
      title: "rm -rf build",
      kind: "execute",
    });
    ask(1, "sess-main", command("main-call"));
    ask(2, "child-a", command("child-call"));
    const prompt = Promise.withResolvers<AcpAnswer>();
    session.prompted(prompt.promise);
    await until(
      () =>
        events.filter((event) => event.type === "approval.requested").length ===
        2,
    );
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "child-a",
      state: { state: "idle", stopReason: "cancelled" },
    });
    const requests = events.flatMap((event) =>
      event.type === "approval.requested"
        ? [[event.request.toolCall.id, event.request.requestId]]
        : [],
    );
    const requestOf = (id: string) =>
      requests.find(([call]) => call === id)?.[1] ?? "";
    await until(
      (event) =>
        event.type === "interaction.resolved" &&
        event.requestId === requestOf("child-a:child-call"),
    );
    expect(answerOf(2)).toBe("cancelled");
    expect(answerOf(1)).toBeNull();
    const answered = await turn.respond({
      type: "approval",
      requestId: requestOf("main-call"),
      decision: "approve",
    });
    expect(Result.isOk(answered)).toBe(true);
    expect(answerOf(1)).toBe("yes");
    prompt.resolve(Result.ok({ stopReason: "end_turn" }));
    await done;
    expect(completed(events)).toContainEqual([
      "child-a:child-call",
      "cancelled",
    ]);
  });

  test("a subagent's relative path is read against the folder it works in, or its parent's when it reports none", async () => {
    const { session, send, ask, answerOf } = childSession({
      unreadablePaths: ["/tmp/other"],
    });
    session.begin("sess-main", { type: "fresh" });
    const { events, done } = watch(session.turn());
    const announce = (child: string, cwd?: string) => {
      send("sess-main", {
        sessionUpdate: "subagent_update",
        sessionId: child,
        ...(cwd === undefined ? {} : { cwd }),
      });
    };
    announce("in-chat", "/tmp/chat/docs");
    announce("elsewhere", "/tmp/other");
    announce("unplaced");
    announce("cleared", "/tmp/other");
    send("sess-main", {
      sessionUpdate: "subagent_update",
      sessionId: "cleared",
      cwd: null,
    });
    send("elsewhere", {
      sessionUpdate: "subagent_update",
      sessionId: "nested",
    });
    // Not a folder stella can follow: the agent must report it absolute.
    announce("relative", "docs");
    const read = (toolCallId: string) => ({
      toolCallId,
      title: "Read notes.md",
      kind: "read",
      locations: [{ path: "notes.md" }],
    });
    // The same name is in the run's folder by name, outside it by the
    // subagent's folder.
    ask(1, "sess-main", read("main"));
    ask(2, "in-chat", read("in"));
    ask(3, "elsewhere", read("out"));
    // No folder reported, or one cleared: the parent's.
    ask(4, "unplaced", read("inherited"));
    ask(5, "cleared", read("restored"));
    ask(6, "nested", read("nested"));
    ask(7, "relative", read("unknown"));
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    await done;
    // The last went to the member, and the turn's end withdrew it.
    expect([1, 2, 3, 4, 5, 6, 7].map(answerOf)).toEqual([
      "yes",
      "yes",
      "no",
      "yes",
      "yes",
      "no",
      "cancelled",
    ]);
    expect(
      events.flatMap((event) =>
        event.type === "approval.requested" ? [event.request.toolCall.id] : [],
      ),
    ).toEqual(["relative:unknown"]);
  });

  for (const close of ["answered", "withdrawn"] as const) {
    test(`a turn held for a finished command settles once its last question is ${close}`, async () => {
      const { session, send, ask } = childSession({
        policy: { approvals: "ask", network: "open", fs: "workspace" },
        toolOutlivesPrompt: (call) => call.id === "cmd",
        backgroundSettleMs: 5,
      });
      session.begin("sess-main", { type: "fresh" });
      const turn = session.turn();
      const { events, done, until } = watch(turn);
      send("sess-main", {
        sessionUpdate: "tool_call",
        toolCallId: "cmd",
        title: "bun test",
        kind: "execute",
        status: "in_progress",
      });
      const prompt = Promise.withResolvers<AcpAnswer>();
      session.prompted(prompt.promise);
      prompt.resolve(Result.ok({ stopReason: "end_turn" }));
      await prompt.promise;
      await Promise.resolve();
      ask(1, "sess-main", {
        toolCallId: "rm",
        title: "rm -rf build",
        kind: "execute",
      });
      await until((event) => event.type === "approval.requested");
      send("sess-main", {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd",
        status: "completed",
      });
      if (close === "answered") {
        const requested = events.find(
          (event) => event.type === "approval.requested",
        );
        const answered = await turn.respond({
          type: "approval",
          requestId:
            requested?.type === "approval.requested"
              ? requested.request.requestId
              : "",
          decision: "approve",
        });
        expect(Result.isOk(answered)).toBe(true);
      } else {
        session.handlers.notification(ACP_AGENT_NOTIFICATIONS.cancelRequest, {
          requestId: 1,
        });
      }
      // Nothing more comes from the agent: the turn settles on its own
      // (a turn that stays held never ends, and the test times out).
      await done;
      expect(events.at(-1)?.type).toBe("turn.completed");
    });
  }
});

describe("ACP JSON-RPC error classification and auth status notifications", () => {
  const rpcTurn = (type: "fresh" | "resumed") => {
    const broken = jest.fn();
    const { client } = createFakeClient();
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Standard ACP",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onBrokenSession: (reason) => {
        broken(reason);
      },
      onPromptError: () => undefined,
    });
    session.attach(client);
    session.begin("sess-rpc-err", { type });
    const turn = session.turn();
    return { session, turn, broken };
  };

  test.each([
    { code: ACP_ERROR.invalidParams, lost: "session_not_saved" },
    { code: ACP_ERROR.authRequired, lost: null },
  ])(
    "a resumed method lookup respects the RPC status $code",
    async ({ code, lost }) => {
      const { session, turn, broken } = rpcTurn("resumed");
      session.prompted(
        Promise.resolve(
          Result.err(
            new AcpRequestError({
              reason: "rejected",
              code,
              message: "Failed to resolve authentication method",
            }),
          ),
        ),
      );
      expect((await collectEvents(turn)).at(-1)?.type).toBe("turn.failed");
      expect(turn.sessionLost()).toBe(lost);
      expect(broken).toHaveBeenCalledTimes(lost === null ? 0 : 1);
    },
  );

  test("a split fallback notice fails an otherwise clean end_turn", async () => {
    const { session, turn } = rpcTurn("resumed");
    for (const text of ["Maximum iterations ", "reached."]) {
      session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
        sessionId: "sess-rpc-err",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      });
    }
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    expect((await collectEvents(turn)).at(-1)?.type).toBe("turn.failed");
    expect(turn.sessionLost()).toBe("session_not_saved");
  });

  const runRejectedPrompt = async (code: number, message: string) => {
    const { session, turn } = rpcTurn("fresh");
    const collected = collectEvents(turn);
    session.prompted(
      Promise.resolve(
        Result.err(new AcpRequestError({ reason: "rejected", code, message })),
      ),
    );
    return await collected;
  };

  test("classifies -32003 as usage_limit without relying on stderr patterns", async () => {
    const events = await runRejectedPrompt(
      ACP_ERROR.quotaExceeded,
      "Monthly quota exceeded.",
    );
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "Monthly quota exceeded.",
        resetsAt: null,
      },
    });
  });

  test("classifies -32004 as model_at_capacity without relying on stderr patterns", async () => {
    const events = await runRejectedPrompt(
      ACP_ERROR.overloaded,
      "Model is temporarily overloaded.",
    );
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "model_at_capacity",
        message: "Model is temporarily overloaded.",
      },
    });
  });

  test("ignores auth/status_update notifications during a turn without protocol violation", async () => {
    const { client } = createFakeClient();
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Standard ACP",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
    });
    session.attach(client);
    session.begin("sess-auth-notify", { type: "fresh" });
    const turn = session.turn();
    const collected = collectEvents(turn);
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.authStatusUpdate, {
      state: "authenticated",
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("records turn token totals from token_usage updates when session/prompt omits usage", async () => {
    const { client } = createFakeClient();
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Standard ACP",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
    });
    session.attach(client);
    session.begin("sess-token-usage", { type: "fresh" });
    const turn = session.turn();
    const collected = collectEvents(turn);
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-token-usage",
      update: {
        sessionUpdate: "token_usage",
        usage: {
          inputTokens: 120,
          cachedReadTokens: 30,
          outputTokens: 45,
          thoughtTokens: 10,
        },
        model: "test-model",
      },
    });
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-token-usage",
      update: {
        sessionUpdate: "token_usage",
        usage: {
          inputTokens: 80,
          outputTokens: 25,
        },
      },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(events.at(-1)).toMatchObject({
      type: "turn.completed",
      usage: {
        inputTokens: 200,
        cachedInputTokens: 30,
        outputTokens: 70,
        reasoningOutputTokens: 10,
        context: null,
      },
    });
  });

  test("falls back to usage_update cumulativeUsage when token_usage and prompt usage are absent", async () => {
    const { client } = createFakeClient();
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Standard ACP",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "auto", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
    });
    session.attach(client);
    session.begin("sess-cumulative-usage", { type: "fresh" });
    const turn = session.turn();
    const collected = collectEvents(turn);
    session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
      sessionId: "sess-cumulative-usage",
      update: {
        sessionUpdate: "usage_update",
        used: 250,
        size: 1000,
        cumulativeUsage: {
          inputTokens: 180,
          cachedReadTokens: 20,
          outputTokens: 70,
          thoughtTokens: 15,
        },
      },
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    const events = await collected;
    expect(events.at(-1)).toMatchObject({
      type: "turn.completed",
      usage: {
        inputTokens: 180,
        cachedInputTokens: 20,
        outputTokens: 70,
        reasoningOutputTokens: 15,
        context: {
          usedTokens: 250,
          windowTokens: 1000,
        },
      },
    });
  });
});

describe("a call refused while the turn waits on its background work", () => {
  const files = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      path: `/tmp/chat/${String(index)}.md`,
    }));
  const NO = { optionId: "no", kind: "reject_once" };
  const YES = { optionId: "yes", kind: "allow_once" };

  test.each([
    { name: "asked too much to show", count: 501, options: [YES, NO] },
    { name: "asked with no answer to give", count: 1, options: [] },
    { name: "denied by the member", count: 1, options: [YES, NO] },
    { name: "denied, with no refusal to give", count: 1, options: [YES] },
    { name: "changed before its approval", count: 1, options: [YES, NO] },
    { name: "changed, with no refusal to give", count: 1, options: [YES] },
  ])("ends, and so does the turn: $name", async ({ name, count, options }) => {
    const { client } = createFakeClient();
    const session = new AcpTurnSession({
      gracePeriodMs: 200,
      detached: () => undefined,
      displayName: "Agent",
      mcpNames: { stella: "stella", others: [] },
      policy: { approvals: "ask", network: "open", fs: "workspace" },
      workspaceDir: "/tmp/chat",
      unreadablePaths: [],
      onPromptError: () => undefined,
      toolOutlivesPrompt: () => true,
      backgroundSettleMs: 1,
    });
    session.attach(client);
    session.begin("main", { type: "fresh" });
    const turn = session.turn();
    const collected = collectEvents(turn);
    const call = { toolCallId: "call-1", title: "Change", kind: "edit" };
    const update = (fields: Record<string, unknown>) => {
      session.handlers.notification(ACP_AGENT_NOTIFICATIONS.update, {
        sessionId: "main",
        update: { ...call, ...fields },
      });
    };
    update({
      sessionUpdate: "tool_call",
      status: "in_progress",
      locations: files(count),
    });
    session.prompted(Promise.resolve(Result.ok({ stopReason: "end_turn" })));
    await Promise.resolve();
    await Promise.resolve();
    session.handlers.request(1, "session/request_permission", {
      sessionId: "main",
      toolCall: call,
      options,
    });
    if (name.startsWith("changed")) {
      update({ sessionUpdate: "tool_call_update", locations: files(2) });
    }
    if (name.startsWith("changed") || name.startsWith("denied")) {
      await turn.respond({
        type: "approval",
        requestId: "acp-permission-1",
        decision: name.startsWith("denied") ? "deny" : "approve",
      });
    }
    const events = await collected;
    const results = events.flatMap((event) =>
      event.type === "tool.completed" ? [event.result.content] : [],
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toContain('"status":"declined"');
    expect(events.at(-1)?.type).toBe("turn.completed");
  });
});
