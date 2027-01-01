import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { parseChatLocalRunToolResult } from "@stll/api-contract/chat-local-run-tool";
import { assertProperty } from "@stll/property-testing";

import { harnessBoundary, type HarnessEvent } from "../events";
import { HARNESS_TOOL_NAMES } from "../tool-parts";
import { CodexItemSchema, isCodexItemType } from "./protocol";
import { CodexTurnSession } from "./turn";

const MAIN_THREAD = "thread-main";
const MAIN_TURN = "turn-main";
const SUBAGENT_THREAD = "thread-subagent";
const SPAWN_CALL = "call-spawn";

/** One well-formed item of each kind, as the app server reports it. */
const WELL_FORMED = {
  collabAgentToolCall: {
    id: "item-1",
    tool: "wait",
    status: "completed",
    senderThreadId: MAIN_THREAD,
    receiverThreadIds: ["thread-other"],
    agentsStates: { "thread-other": { status: "running" } },
  },
  subAgentActivity: {
    id: "item-1",
    kind: "started",
    agentThreadId: "thread-other",
    agentPath: "/root/worker",
  },
  imageView: { id: "item-1", path: "/workspace/scans/page-1.png" },
  commandExecution: {
    id: "item-1",
    command: "ls",
    status: "completed",
    aggregatedOutput: "",
    exitCode: 0,
  },
  fileChange: {
    id: "item-1",
    changes: [{ path: "notes.md", kind: { type: "update" }, diff: "+x" }],
    status: "completed",
  },
  mcpToolCall: {
    id: "item-1",
    server: "docs",
    tool: "search",
    status: "completed",
    arguments: { query: "lease" },
  },
  webSearch: { id: "item-1", query: "civil code lease" },
  // A kind newer than the pinned protocol.
  holographicCall: { id: "item-1", payload: "x" },
} as const;

type Kind = keyof typeof WELL_FORMED;

/** A finished command whose exit status is no whole number. */
const FRACTIONAL_EXIT = {
  type: "commandExecution",
  ...WELL_FORMED.commandExecution,
  exitCode: -Number.MIN_VALUE,
} as const;

/** The kinds that only add to what chat shows of the main thread. */
const presentationOnly = fc.constantFrom(
  "collabAgentToolCall",
  "subAgentActivity",
  "imageView",
);

/** What a subagent's own thread may report: steps of any kind. */
const ofSubagent = fc.constantFrom(
  "collabAgentToolCall",
  "subAgentActivity",
  "imageView",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "webSearch",
  "holographicCall",
);

/**
 * An item of `kind` with any of its fields missing or holding anything
 * else, the id among them: the shapes a CLI of another version may send.
 */
const itemOf = (kind: Kind) => {
  const fields = Object.keys(WELL_FORMED[kind]);
  return fc
    .record({
      missing: fc.subarray(fields),
      replaced: fc.dictionary(fc.constantFrom(...fields), fc.jsonValue()),
    })
    .map(({ missing, replaced }) => ({
      type: kind,
      ...Object.fromEntries(
        Object.entries({ ...WELL_FORMED[kind], ...replaced }).filter(
          ([field]) => !missing.includes(field),
        ),
      ),
    }));
};

const notificationsOn = (kinds: fc.Arbitrary<Kind>) =>
  fc.array(
    kinds.chain((kind) =>
      fc.record({
        kind: fc.constant(kind),
        method: fc.constantFrom("item/started", "item/completed"),
        item: itemOf(kind),
      }),
    ),
    { maxLength: 6 },
  );

/** A turn of the adapter fed `feed`, then completed: every event it emits. */
const eventsOf = async (
  feed: (notify: (method: string, params: unknown) => void) => void,
): Promise<HarnessEvent[]> => {
  const session = new CodexTurnSession({
    workspaceDir: "/tmp/chat",
    gracePeriodMs: 10,
    detached: () => undefined,
    stellaServer: "stella",
    browserServers: new Set(["stella_browser"]),
    capacityRetry: {
      maxAttempts: 0,
      baseDelayMs: 0,
      maxDelayMs: 0,
      sleep: async () => {
        await Promise.resolve();
      },
    },
    background: {
      keep: async () => await Promise.resolve(null),
      stopBackground: async () => {
        await Promise.resolve();
      },
    },
  });
  session.begin({
    threadId: MAIN_THREAD,
    turnId: MAIN_TURN,
    startedAt: 1,
    continuation: { type: "fresh" },
  });
  feed((method, params) => {
    session.handlers.notification(method, params);
  });
  session.handlers.notification("turn/completed", {
    threadId: MAIN_THREAD,
    turn: { id: MAIN_TURN, status: "completed" },
  });
  const events: HarnessEvent[] = [];
  for await (const event of session.turn().events) {
    events.push(event);
  }
  return events;
};

/** The steps that say the harness did something stella cannot show. */
/** Each unsupported step: its input, and the subagent step it names. */
const unsupportedSteps = (events: readonly HarnessEvent[]) =>
  events.flatMap((event): Record<string, unknown>[] =>
    event.type === "tool.completed" &&
    event.toolCall.name === HARNESS_TOOL_NAMES.unsupportedItem
      ? [
          {
            ...(typeof event.toolCall.input === "object"
              ? event.toolCall.input
              : {}),
            ...(event.toolCall.parentCallId === undefined
              ? {}
              : { parentCallId: event.toolCall.parentCallId }),
          },
        ]
      : [],
  );

/** Whether the adapter can read `item` as its kind. */
const isReadable = (kind: Kind, item: unknown) =>
  isCodexItemType(kind) && v.is(CodexItemSchema, item);

describe("Codex items that only add to what chat shows", () => {
  test("a subagent or image item of any shape is its step or an unsupported step once it completes, and the turn completes", async () => {
    await assertProperty(
      "a subagent or image item of any shape is its step or an unsupported step once it completes, and the turn completes",
      fc.property(notificationsOn(presentationOnly), async (sent) => {
        const events = await eventsOf((notify) => {
          for (const { method, item } of sent) {
            notify(method, {
              threadId: MAIN_THREAD,
              turnId: MAIN_TURN,
              item,
            });
          }
        });
        expect(events.map(({ type }) => type)).not.toContain("turn.failed");
        expect(events.at(-1)).toEqual({
          type: "turn.completed",
          usage: null,
          boundary: harnessBoundary(MAIN_TURN),
        });
        // Exactly the completed items the adapter cannot read are shown as
        // unsupported, by their kind; none is dropped and none read twice.
        expect(unsupportedSteps(events)).toEqual(
          sent
            .filter(
              ({ kind, method, item }) =>
                method === "item/completed" && !isReadable(kind, item),
            )
            .map(({ kind }) => ({ itemType: kind })),
        );
      }),
    );
  });

  test("an item of any kind and shape on a subagent's thread is a step of the subagent or an unsupported one, and the turn completes", async () => {
    await assertProperty(
      "an item of any kind and shape on a subagent's thread is a step of the subagent or an unsupported one, and the turn completes",
      fc.property(notificationsOn(ofSubagent), async (sent) => {
        const events = await eventsOf((notify) => {
          notify("item/completed", {
            threadId: MAIN_THREAD,
            turnId: MAIN_TURN,
            item: {
              type: "collabAgentToolCall",
              id: SPAWN_CALL,
              tool: "spawnAgent",
              status: "completed",
              senderThreadId: MAIN_THREAD,
              receiverThreadIds: [SUBAGENT_THREAD],
              agentsStates: {},
            },
          });
          for (const { method, item } of sent) {
            notify(method, {
              threadId: SUBAGENT_THREAD,
              turnId: "turn-subagent",
              item,
            });
          }
        });
        expect(events.map(({ type }) => type)).not.toContain("turn.failed");
        expect(events.at(-1)).toEqual({
          type: "turn.completed",
          usage: null,
          boundary: harnessBoundary(MAIN_TURN),
        });
        expect(unsupportedSteps(events)).toEqual(
          sent
            .filter(
              ({ kind, method, item }) =>
                method === "item/completed" && !isReadable(kind, item),
            )
            .map(({ kind }) => ({ itemType: kind, parentCallId: SPAWN_CALL })),
        );
        // Nothing a subagent wrote or thought is the turn's.
        expect(
          events.filter(
            ({ type }) =>
              type.startsWith("text.") || type.startsWith("reasoning."),
          ),
        ).toEqual([]);
      }),
      {
        examples: [
          [
            [
              {
                kind: "commandExecution",
                method: "item/completed",
                item: FRACTIONAL_EXIT,
              },
            ],
          ],
        ],
      },
    );
  });

  test.each([
    null,
    0,
    -1,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER - 1,
    -Number.MIN_VALUE,
    1.5,
  ])(
    "a command completion with exit code %s respects the local step contract",
    async (exitCode) => {
      const events = await eventsOf((notify) => {
        notify("item/completed", {
          threadId: MAIN_THREAD,
          turnId: MAIN_TURN,
          item: {
            type: "commandExecution",
            ...WELL_FORMED.commandExecution,
            exitCode,
          },
        });
      });
      if (exitCode !== null && !Number.isSafeInteger(exitCode)) {
        expect(events.at(-1)).toMatchObject({
          type: "turn.failed",
          failure: { type: "protocol_violation" },
        });
        return;
      }
      const results = events.flatMap((event) =>
        event.type === "tool.completed" &&
        event.toolCall.name === HARNESS_TOOL_NAMES.commandExecution
          ? [
              parseChatLocalRunToolResult(
                HARNESS_TOOL_NAMES.commandExecution,
                event.result.content,
              )?.result,
            ]
          : [],
      );
      expect(results).toEqual([
        {
          ...(exitCode === null ? {} : { exit_code: exitCode }),
          status: "completed",
        },
      ]);
      expect(events.at(-1)?.type).toBe("turn.completed");
    },
  );

  test("a main-thread item the turn depends on still ends it when it cannot be read", async () => {
    const events = await eventsOf((notify) => {
      notify("item/completed", {
        threadId: MAIN_THREAD,
        turnId: MAIN_TURN,
        item: { type: "commandExecution", id: "item-1", command: 42 },
      });
    });
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "protocol_violation" },
    });
  });
});

describe("the model a Codex turn ran on", () => {
  test("a reroute of this turn names the model it moved to; one of another turn is not this turn's", async () => {
    const events = await eventsOf((notify) => {
      notify("model/rerouted", {
        threadId: MAIN_THREAD,
        turnId: "turn-earlier",
        fromModel: "gpt-asked",
        toModel: "gpt-other-turn",
        reason: "highRiskCyberActivity",
      });
      notify("model/rerouted", {
        threadId: MAIN_THREAD,
        turnId: MAIN_TURN,
        fromModel: "gpt-asked",
        toModel: "gpt-rerouted",
        reason: "highRiskCyberActivity",
      });
    });
    expect(events.filter(({ type }) => type === "model.rerouted")).toEqual([
      { type: "model.rerouted", model: "gpt-rerouted" },
    ]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });
});

describe("errors Codex says it will retry", () => {
  const retrying = (message: string) => ({
    threadId: MAIN_THREAD,
    turnId: MAIN_TURN,
    willRetry: true,
    error: { message, codexErrorInfo: null },
  });

  test("a refused credential ends the turn at once as a sign-in to renew", async () => {
    const message =
      "unexpected status 401 Unauthorized: Missing bearer or basic authentication";
    const events = await eventsOf((notify) => {
      notify("error", retrying(message));
    });
    expect(events.map(({ type }) => type)).not.toContain("notice");
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: { type: "auth_required", message },
    });
  });

  test("any other error is a retry, counted until the turn makes progress, and the turn goes on", async () => {
    const events = await eventsOf((notify) => {
      notify(
        "error",
        retrying("Reconnecting... 1/5 (stream disconnected before completion)"),
      );
      notify("error", retrying("Reconnecting... 2/5"));
      notify("item/agentMessage/delta", {
        threadId: MAIN_THREAD,
        turnId: MAIN_TURN,
        itemId: "m-1",
        delta: "Back.",
      });
      notify("error", retrying("stream error: connection reset"));
    });
    const attempt = (count: number): HarnessEvent => ({
      type: "notice",
      notice: { kind: "retrying", attempt: count, maxAttempts: null },
    });
    expect(events.filter(({ type }) => type === "notice")).toEqual([
      attempt(1),
      attempt(2),
      // A retry after progress is a new one.
      attempt(1),
    ]);
    // The provider's own text is not part of the notice.
    expect(JSON.stringify(events)).not.toContain("stream disconnected");
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a newer non-blank unphased answer after a retry is not overridden by an earlier final_answer, while commentary or blank trailing items keep the final_answer", async () => {
    const earlierFinal = {
      type: "agentMessage",
      id: "m-earlier",
      text: "Draft before retry.",
      phase: "final_answer",
    };
    const retriedUnphased = {
      type: "agentMessage",
      id: "m-retried",
      text: "Recovered answer after retry.",
    };

    const afterRetry = await eventsOf((notify) => {
      notify("error", retrying("Reconnecting... 1/5"));
      notify("turn/completed", {
        threadId: MAIN_THREAD,
        turn: {
          id: MAIN_TURN,
          status: "completed",
          items: [earlierFinal, retriedUnphased],
        },
      });
    });
    expect(
      afterRetry.flatMap((event) =>
        event.type === "text.completed"
          ? [{ messageId: event.messageId, text: event.text }]
          : [],
      ),
    ).toEqual([
      { messageId: "m-retried", text: "Recovered answer after retry." },
    ]);

    const withTrailingNoise = await eventsOf((notify) => {
      notify("error", retrying("Reconnecting... 1/5"));
      notify("turn/completed", {
        threadId: MAIN_THREAD,
        turn: {
          id: MAIN_TURN,
          status: "completed",
          items: [
            earlierFinal,
            {
              type: "agentMessage",
              id: "m-commentary",
              text: "Wrapping up.",
              phase: "commentary",
            },
            {
              type: "agentMessage",
              id: "m-blank",
              text: "   ",
            },
          ],
        },
      });
    });
    expect(
      withTrailingNoise.flatMap((event) =>
        event.type === "text.completed"
          ? [{ messageId: event.messageId, text: event.text }]
          : [],
      ),
    ).toEqual([{ messageId: "m-earlier", text: "Draft before retry." }]);
  });
});

describe("what Codex says about the turn's setup", () => {
  const startupStatus = (name: string, status: string) => ({
    name,
    status,
    error: "connection refused",
  });

  test("a configuration warning is a notice without its text", async () => {
    const events = await eventsOf((notify) => {
      notify("configWarning", {
        summary: "Unknown key in /opt/agent-settings/settings.toml",
        details: "line 3",
      });
    });
    expect(events.filter(({ type }) => type === "notice")).toEqual([
      { type: "notice", notice: { kind: "config_warning" } },
    ]);
    expect(JSON.stringify(events)).not.toContain("agent-settings");
  });

  test("the browser server failing to start is a notice, and the turn goes on", async () => {
    const events = await eventsOf((notify) => {
      notify(
        "mcpServer/startupStatus/updated",
        startupStatus("stella_browser", "starting"),
      );
      notify(
        "mcpServer/startupStatus/updated",
        startupStatus("stella_browser", "failed"),
      );
      notify(
        "mcpServer/startupStatus/updated",
        startupStatus("their-notes", "failed"),
      );
    });
    expect(events.filter(({ type }) => type === "notice")).toEqual([
      {
        type: "notice",
        notice: { kind: "capability_unavailable", capability: "browser" },
      },
    ]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });
});

test("a continuation refused after the member interrupts leaves the turn interrupted", async () => {
  const requested = Promise.withResolvers<() => boolean>();
  const refused = Promise.withResolvers<unknown>();
  const session = new CodexTurnSession({
    workspaceDir: "/tmp/chat",
    gracePeriodMs: 10,
    detached: () => undefined,
    stellaServer: "stella",
    browserServers: new Set(),
    capacityRetry: {
      maxAttempts: 1,
      baseDelayMs: 0,
      maxDelayMs: 0,
      sleep: async () => {
        await Promise.resolve();
      },
    },
    background: {
      keep: async () => await Promise.resolve(null),
      stopBackground: async () => {
        await Promise.resolve();
      },
    },
  });
  session.attach({
    request: async () => Result.ok({}),
    requestWhile: async (...[wanted]) => {
      requested.resolve(wanted);
      return Result.ok(await refused.promise);
    },
    notify: () => undefined,
    respond: () => undefined,
    respondError: () => undefined,
    pid: 0,
    exited: Promise.withResolvers<never>().promise,
    missedDeadline: () => false,
    closeInput: () => undefined,
    kill: async () => ({ exitCode: 0, signal: null }),
  });
  session.begin({
    threadId: MAIN_THREAD,
    turnId: MAIN_TURN,
    startedAt: 1,
    continuation: { type: "fresh" },
  });
  session.handlers.notification("turn/completed", {
    threadId: MAIN_THREAD,
    turn: {
      id: MAIN_TURN,
      status: "failed",
      error: {
        message: "Selected model is at capacity.",
        codexErrorInfo: "serverOverloaded",
      },
    },
  });
  const wanted = await requested.promise;
  expect(wanted()).toBe(true);
  const interrupted = session.turn().interrupt();
  expect(wanted()).toBe(false);
  refused.resolve({});
  await interrupted;
  const events: HarnessEvent[] = [];
  for await (const event of session.turn().events) {
    events.push(event);
  }
  expect(events.at(-1)).toEqual({ type: "turn.interrupted" });
});

describe("Codex turn settlement and permission changes", () => {
  const AT_CAPACITY = {
    message: "Selected model is at capacity.",
    codexErrorInfo: "serverOverloaded",
  };

  const sessionWaiting = (sleep: () => Promise<void>) => {
    const session = new CodexTurnSession({
      workspaceDir: "/tmp/chat",
      gracePeriodMs: 10,
      detached: () => undefined,
      stellaServer: "stella",
      browserServers: new Set(),
      capacityRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, sleep },
      background: {
        keep: async () => await Promise.resolve(null),
        stopBackground: async () => {
          await Promise.resolve();
        },
      },
    });
    const begin = () => {
      session.begin({
        threadId: MAIN_THREAD,
        turnId: MAIN_TURN,
        startedAt: 1,
        continuation: { type: "fresh" },
      });
    };
    const says = (text: string) => {
      session.handlers.notification("item/completed", {
        threadId: MAIN_THREAD,
        turnId: MAIN_TURN,
        item: { type: "agentMessage", id: `m-${text}`, text, phase: null },
      });
    };
    const completes = (status: string, error: unknown = null) => {
      session.handlers.notification("turn/completed", {
        threadId: MAIN_THREAD,
        turn: { id: MAIN_TURN, status, error },
      });
    };
    const events = async () => {
      const seen: HarnessEvent[] = [];
      for await (const event of session.turn().events) {
        seen.push(event);
      }
      return seen;
    };
    return { session, begin, says, completes, events };
  };

  const never = async () => {
    await Promise.withResolvers<undefined>().promise;
  };

  test("a canned answer cannot complete or retain the thread", async () => {
    const { session, begin, says, completes, events } = sessionWaiting(never);
    begin();
    says("Context window is full.");
    completes("completed");
    expect((await events()).at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "provider_error" },
    });
    expect(session.turn().sessionLost()).toBe("session_not_saved");
  });

  test("an exit heard before the turn began still leaves what it did", async () => {
    const { session, begin, says, events } = sessionWaiting(never);
    says("Found one.");
    session.handlers.permissionsWidened();
    session.handlers.exit({ exitCode: null, signal: "SIGTERM" });
    begin();
    const seen = await events();
    expect(seen[0]?.type).toBe("session.started");
    expect(
      seen.flatMap((event) =>
        event.type === "text.completed" ? [event.text] : [],
      ),
    ).toEqual(["Found one."]);
    expect(seen.at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "permissions_changed" },
    });
  });

  test("nothing after the change is read, so the session is not lost", async () => {
    const { session, begin, says, completes, events } = sessionWaiting(never);
    session.handlers.permissionsWidened();
    says("Changed it.");
    completes("failed", {
      message: "invalid_encrypted_content: could not decrypt history",
      codexErrorInfo: "other",
    });
    begin();
    const seen = await events();
    expect(seen.map(({ type }) => type)).toEqual([
      "session.started",
      "turn.failed",
    ]);
    expect(session.turn().sessionLost()).toBeNull();
  });

  test("a turn waiting for capacity ends at once", async () => {
    const { session, begin, completes, events } = sessionWaiting(never);
    begin();
    completes("failed", AT_CAPACITY);
    session.handlers.permissionsWidened();
    // The process has not exited: the change alone ends the turn.
    const seen = await events();
    expect(seen.map(({ type }) => type)).toContain("notice");
    expect(seen.at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "permissions_changed" },
    });
  });
});
