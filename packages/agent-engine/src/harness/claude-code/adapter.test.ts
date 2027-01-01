import {
  type ModelMessage,
  type StreamChunk,
  StreamProcessor,
} from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { chatLocalRunParentCallId } from "@stll/api-contract/chat-local-run-tool";
import { removeFolder } from "@stll/concurrency/remove-folder";
import { settledWithin } from "@stll/test-kit";

import { backgroundTasksReach } from "../../../scripts/background-count";
import {
  FAKE_APPROVAL_REASON,
  FAKE_CLAUDE_CONTEXT_WINDOW,
  FAKE_CLAUDE_VERSION,
  FAKE_ESCAPE_COMMAND,
  FAKE_FORK_BOUNDARY,
  FAKE_LONG_COMMAND,
  FAKE_LONG_PLAN,
  FAKE_MCP_CALL,
  FAKE_PERMISSION_SUGGESTION,
  FAKE_PLAN,
  FAKE_PRIVATE_TEXT,
  FAKE_RESUMED_SESSION_ID,
  FAKE_REWORDED_RESUME_REFUSAL,
  FAKE_REWORDED_SANDBOX_REFUSAL,
  FAKE_SANDBOX_HOST,
  FAKE_SANDBOX_REFUSAL,
  FAKE_STRUCTURED_ANSWER,
  FAKE_SUBAGENT_CALL,
  FAKE_UNLISTED_DEFAULT,
  type FakeScenarioName,
} from "../../../scripts/fake-claude-code-cli";
import type { FakeScenario as FakeCodexScenario } from "../../../scripts/fake-codex-app-server";
import { readFakeHarnessLog } from "../../../scripts/fake-harness-peer";
import {
  FAKE_STELLA_ANSWER,
  FAKE_STELLA_SERVER,
} from "../../../scripts/fake-stella-turn";
import { createHeldDeadlines } from "../../../scripts/held-deadlines";
import { START_FIRST_LIMIT_MS, startFirst } from "../../../scripts/start-first";
import { createStartedTurns } from "../../../scripts/started-turns";
import { PROTOCOL_LOG_OFF } from "../../protocol-log";
import type { HarnessTurn, HarnessTurnInput } from "../adapter";
import { createCodexHarnessAdapter } from "../codex/adapter";
import {
  bundledHarnessCompatibility,
  resolveHarnessCompatibility,
} from "../compatibility";
import {
  harnessBoundary,
  type HarnessEvent,
  harnessSessionId,
} from "../events";
import { MEMBER_WAIT_CALL_TIMEOUT_MS } from "../member-wait";
import { packageCacheEnvironment } from "../package-cache";
import { harnessEventsToChunks } from "../stream-chunks";
import { HARNESS_TOOL_NAMES } from "../tool-parts";
import { createClaudeCodeHarnessAdapter } from "./adapter";
import { CLAUDE_SETTINGS_FLAG, claudeArgValue } from "./argv";

const FAKE_CLI = path.join(
  import.meta.dir,
  "../../../scripts/fake-claude-code-cli.ts",
);
const FAKE_CODEX = path.join(
  import.meta.dir,
  "../../../scripts/fake-codex-app-server.ts",
);
const ON_WINDOWS = process.platform === "win32";
const MCP_TOKEN = "run-token-123";
/** The computer's package cache; the turn never creates it. */
const CACHE_DIR = path.join(tmpdir(), "stella-agent-package-cache");
const INSTRUCTIONS = "Use the stella MCP server.";

/** Whether `value` names `folder`, however often its JSON escapes a `\`. */
const namesFolder = (value: unknown, folder: string) => {
  const plain = (text: string) => text.replaceAll(/\\+/gu, "/");
  return plain(JSON.stringify(value)).includes(plain(folder));
};

/**
 * A new folder by its real path, as the desktop names one: Windows may name
 * the temporary folder in its short form, macOS through a link.
 */
const realFolder = (prefix: string) => {
  const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanups.push(async () => {
    (await removeFolder(folder)).unwrap();
  });
  return folder;
};

/** Variables a stray shell or parent session could hand the CLI. */
const STRAY_ENVIRONMENT = {
  ANTHROPIC_API_KEY: "sk-ant-stray",
  ANTHROPIC_AUTH_TOKEN: "stray-token",
  ANTHROPIC_BASE_URL: "https://proxy.example.test",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_OAUTH_TOKEN: "stray-oauth",
  CLAUDE_CONFIG_DIR: "/opt/stray/claude-config",
  CLAUDECODE: "1",
  AWS_BEARER_TOKEN_BEDROCK: "stray-bedrock",
  FAKE_KEEP: "1",
};

const cleanups: (() => Promise<void> | void)[] = [];
const backgroundErrors: unknown[] = [];
const startedTurns = createStartedTurns();
// timeout: the first start of a program on a computer can take seconds.
beforeAll(async () => {
  await startFirst(["claude-code", "codex"]);
}, START_FIRST_LIMIT_MS);
afterEach(async () => {
  await startedTurns.end();
  expect(backgroundErrors.splice(0)).toEqual([]);
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

const LogEntrySchema = v.looseObject({
  received: v.optional(
    v.looseObject({
      type: v.string(),
      request_id: v.optional(v.string()),
      request: v.optional(v.looseObject({ subtype: v.string() })),
      response: v.optional(v.unknown()),
      message: v.optional(v.unknown()),
    }),
  ),
  startup: v.optional(
    v.object({
      args: v.array(v.string()),
      cwd: v.string(),
      path: v.optional(v.string()),
      env: v.record(v.string(), v.string()),
    }),
  ),
});

const REQUEST_TIMEOUT_MS = 10_000;
const STARTUP_REQUEST_TIMEOUT_MS = 20_000;

const harnessFor = (
  scenario: FakeScenarioName,
  {
    platform = "darwin",
    environment = {},
  }: {
    platform?: NodeJS.Platform;
    environment?: Readonly<Record<string, string>>;
  } = {},
) => {
  const root = realFolder("stella-claude-adapter-");
  const claudeConfigDir = path.join(root, "claude-config");
  const workspaceDir = path.join(root, "workspace");
  const logPath = path.join(root, "fake.log");
  mkdirSync(claudeConfigDir);
  mkdirSync(workspaceDir);
  const deadlines = createHeldDeadlines();
  const plain = createClaudeCodeHarnessAdapter({
    launch: { executable: process.execPath, args: [FAKE_CLI, scenario] },
    protocolLog: PROTOCOL_LOG_OFF,
    claudeConfigDir,
    environment: {
      ...STRAY_ENVIRONMENT,
      ...environment,
      FAKE_HARNESS_LOG: logPath,
      PATH: process.env["PATH"] ?? "",
    },
    gracePeriodMs: 1000,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    startupRequestTimeoutMs: STARTUP_REQUEST_TIMEOUT_MS,
    scheduleRequestTimeout: deadlines.schedule,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
    platform,
  });
  const adapter = startedTurns.track(plain);
  const entries = () =>
    readFakeHarnessLog(logPath).map((entry) => v.parse(LogEntrySchema, entry));
  /** Messages the fake CLI received, in order. */
  const received = () =>
    entries().flatMap(({ received: message }) =>
      message === undefined ? [] : [message],
    );
  /** Each CLI process's startup, in order. */
  const startups = () =>
    entries().flatMap(({ startup }) =>
      startup === undefined ? [] : [startup],
    );
  const controlRequests = (subtype: string) =>
    received().filter(
      (message) =>
        message.type === "control_request" &&
        message.request?.subtype === subtype,
    );
  /** See `createHeldDeadlines`. */
  const missDeadline = async (subtype: string, timesRead: number) =>
    await deadlines.miss(subtype, timesRead, () =>
      received().flatMap(({ type, request }) =>
        type === "control_request" && request !== undefined
          ? [request.subtype]
          : [],
      ),
    );
  /** The client's answers to the fake CLI's control requests. */
  const answers = () =>
    received().flatMap((message) =>
      message.type === "control_response" ? [message.response] : [],
    );
  return {
    adapter,
    claudeConfigDir,
    workspaceDir,
    logPath,
    received,
    startups,
    controlRequests,
    missDeadline,
    answers,
  };
};

/** Whether `args` carry `flag`, however its value is written. */
const carries = (args: readonly string[] | undefined, flag: string) =>
  (args ?? []).some((arg) => arg === flag || arg.startsWith(`${flag}=`));

/**
 * The arguments the CLI would read as a value on their own: every one that
 * is not a flag, except the settings object after `--settings`.
 */
const detachedValues = (args: readonly string[]) =>
  args.filter(
    (arg, index) =>
      !arg.startsWith("--") && args[index - 1] !== CLAUDE_SETTINGS_FLAG,
  );

const transcript: ModelMessage[] = [
  { role: "user", content: "Find the leases." },
  { role: "assistant", content: "There are two folders." },
  { role: "user", content: "Search both." },
];

/** An image and a PDF, as the sidecar reads them from the run's folder. */
const INPUT_FILES: HarnessTurnInput["inputFiles"] = [
  { type: "image", mediaType: "image/png", base64: "iVBORw0K" },
  { type: "pdf", base64: "JVBERi0x" },
];

const turnInput = (
  workspaceDir: string,
  overrides: Partial<HarnessTurnInput> = {},
): HarnessTurnInput => ({
  runId: "run-1",
  threadId: "stella-thread-1",
  workspaceDir,
  model: "sonnet",
  reasoningEffort: null,
  instructions: INSTRUCTIONS,
  policy: { network: "open", fs: "workspace", approvals: "ask" },
  mcp: {
    serverName: FAKE_STELLA_SERVER,
    url: "https://mcp.example.test/mcp",
    token: MCP_TOKEN,
  },
  stellaTools: async () => Result.ok({ all: new Set(), reads: new Set() }),
  browser: null,
  transcript,
  inputFiles: [],
  continuation: { type: "fresh" },
  cacheDir: CACHE_DIR,
  skillFolders: [],
  networkHosts: [],
  toolPath: [],
  unreadablePaths: [],
  ...overrides,
});

const run = async (
  scenario: FakeScenarioName,
  options: {
    overrides?: Partial<HarnessTurnInput>;
    onEvent?: (event: HarnessEvent, turn: HarnessTurn) => Promise<void> | void;
  } = {},
) => {
  const harness = harnessFor(scenario);
  const started = await harness.adapter.startTurn(
    turnInput(harness.workspaceDir, options.overrides),
  );
  if (Result.isError(started)) {
    throw started.error;
  }
  const turn = started.value;
  const events: HarnessEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
    await options.onEvent?.(event, turn);
  }
  await turn.dispose();
  return { ...harness, events };
};

const terminal = (events: readonly HarnessEvent[]) => events.at(-1);

const toolCompletions = (events: readonly HarnessEvent[]) =>
  events.flatMap((event) => (event.type === "tool.completed" ? [event] : []));

/** Every user message the turn sent, stella's context and the member's own, as text. */
const promptOf = (received: readonly { type: string; message?: unknown }[]) =>
  JSON.stringify(
    received
      .filter(({ type }) => type === "user")
      .map(({ message }) => message),
  );

/** The user messages sent as the member's own words. */
const memberMessages = <T extends { type: string }>(received: readonly T[]) =>
  received.filter(
    (entry) =>
      entry.type === "user" &&
      v.is(MemberOriginSchema, Reflect.get(entry, "origin")),
  );
const MemberOriginSchema = v.strictObject({ kind: v.literal("human") });

/** Fold chunks the way persistence does and return what would be stored. */
const storedMessages = async (
  events: readonly HarnessEvent[],
  harness: "codex" | "claude-code",
) => {
  let next = 0;
  async function* from() {
    yield* events;
  }
  const processor = new StreamProcessor({ initialMessages: [] });
  const chunks: StreamChunk[] = [];
  for await (const chunk of harnessEventsToChunks(from(), {
    harness,
    model: "test-model",
    runId: "run-1",
    threadId: "stella-thread-1",
    workspaceDir: "/workspace",
    generateId: () => `id-${String((next += 1))}`,
    now: () => 0,
  })) {
    chunks.push(chunk);
  }
  for (const chunk of chunks) {
    processor.processChunk(chunk);
  }
  return processor.getMessages().map(({ role, parts }) => ({ role, parts }));
};

/** The Codex adapter on the same stella tool calls, through its own fake. */
const codexEvents = async (scenario: FakeCodexScenario) => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-claude-codex-"));
  cleanups.push(async () => {
    (await removeFolder(root)).unwrap();
  });
  const codexHome = path.join(root, "codex-home");
  mkdirSync(codexHome);
  const adapter = createCodexHarnessAdapter({
    launch: { executable: process.execPath, args: [FAKE_CODEX, scenario] },
    protocolLog: PROTOCOL_LOG_OFF,
    codexHome,
    environment: {
      FAKE_HARNESS_LOG: path.join(root, "fake.log"),
      PATH: process.env["PATH"] ?? "",
    },
    clientVersion: "0.0.1",
    gracePeriodMs: 1000,
    requestTimeoutMs: 10_000,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
  });
  const started = await adapter.startTurn(
    turnInput(root, { model: "gpt-test" }),
  );
  if (Result.isError(started)) {
    throw started.error;
  }
  const events: HarnessEvent[] = [];
  for await (const event of started.value.events) {
    events.push(event);
  }
  await started.value.dispose();
  return events;
};

describe("Claude Code adapter over stream-json stdio", () => {
  test("asks the model for the run's reasoning effort, after the model it applies to", async () => {
    const { startups } = await run("tool_calls", {
      overrides: { reasoningEffort: "max" },
    });
    const args = startups()[0]?.args ?? [];
    expect(args.slice(-2)).toEqual(["--model=sonnet", "--effort=max"]);
  });

  test("runs in the workspace with the stella config dir, without billing overrides, and sends secrets only over stdio", async () => {
    const { events, startups, received, claudeConfigDir, workspaceDir } =
      await run("tool_calls");
    const [startup] = startups();
    expect(startup?.cwd).toBe(workspaceDir);
    expect(startup?.env).toEqual({
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP: "1",
      DISABLE_AUTOUPDATER: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      FAKE_KEEP: "1",
      ...packageCacheEnvironment(CACHE_DIR),
    });
    const args = startup?.args ?? [];
    const sessionId = claudeArgValue(args, "--session-id") ?? "";
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(args).toEqual([
      "--output-format=stream-json",
      "--verbose",
      "--input-format=stream-json",
      "--permission-prompt-tool=stdio",
      "--setting-sources=",
      "--strict-mcp-config",
      "--replay-user-messages",
      "--include-partial-messages",
      "--permission-mode=acceptEdits",
      CLAUDE_SETTINGS_FLAG,
      JSON.stringify({ permissions: { ask: ["mcp__stella"] } }),
      `--session-id=${sessionId}`,
      "--model=sonnet",
    ]);
    expect(args.join(" ")).not.toContain(MCP_TOKEN);
    expect(args.join(" ")).not.toContain(INSTRUCTIONS);
    const [initialize, settings, register] = received();
    expect(settings?.request?.subtype).toBe("get_settings");
    expect(initialize).toMatchObject({
      type: "control_request",
      request: { subtype: "initialize", appendSystemPrompt: INSTRUCTIONS },
    });
    expect(register).toMatchObject({
      type: "control_request",
      request: {
        subtype: "mcp_set_servers",
        servers: {
          stella: {
            type: "http",
            url: "https://mcp.example.test/mcp",
            headers: { Authorization: `Bearer ${MCP_TOKEN}` },
          },
        },
      },
    });
    const prompt = promptOf(received());
    expect(prompt).toContain("Find the leases.");
    expect(prompt).toContain("Search both.");
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(sessionId),
      continuation: { type: "fresh" },
    });
    // The context is the main thread's last request, against the window of
    // the model that made it.
    expect(terminal(events)).toEqual({
      type: "turn.completed",
      usage: {
        inputTokens: 130,
        cachedInputTokens: 20,
        outputTokens: 30,
        reasoningOutputTokens: 0,
        context: {
          usedTokens: 4 + 600 + 10_000 + 40,
          windowTokens: FAKE_CLAUDE_CONTEXT_WINDOW,
        },
      },
      boundary: harnessBoundary("msg-3-uuid"),
    });
  });

  test("streams text, reasoning and tool calls as harness events", async () => {
    const { events } = await run("tool_calls");
    expect(events.slice(1, -1)).toEqual([
      {
        type: "reasoning.completed",
        messageId: "msg-1:thinking-1",
        text: "Searching the matter.",
      },
      {
        type: "tool.started",
        toolCall: {
          id: FAKE_MCP_CALL.id,
          name: FAKE_MCP_CALL.name,
          input: FAKE_MCP_CALL.input,
        },
      },
      {
        type: "tool.completed",
        toolCall: {
          id: FAKE_MCP_CALL.id,
          name: FAKE_MCP_CALL.name,
          input: FAKE_MCP_CALL.input,
        },
        result: { content: "2 results", status: "succeeded" },
      },
      {
        type: "tool.started",
        toolCall: {
          id: "call-cmd",
          name: "command_execution",
          input: { command: "ls" },
        },
      },
      {
        type: "tool.completed",
        toolCall: {
          id: "call-cmd",
          name: "command_execution",
          input: { command: "ls" },
        },
        // The command's output is the step's content: kept and sent beside the
        // turn's events, never in what the turn reports.
        result: {
          content: JSON.stringify({ status: "completed" }),
          status: "succeeded",
          localOutput: { type: "command", output: "notes.md\n" },
        },
      },
      { type: "text.delta", messageId: "msg-3:text-1", delta: "Found" },
      { type: "text.delta", messageId: "msg-3:text-1", delta: " two" },
      { type: "text.delta", messageId: "msg-3:text-1", delta: " leases." },
      {
        type: "text.completed",
        messageId: "msg-3:text-1",
        text: "Found two leases.",
      },
    ]);
  });

  test("a Claude turn persists the same parts as a Codex turn making the same stella calls", async () => {
    const claude = await run("stella_tools");
    const codex = await codexEvents("stella_tools");
    const local = await storedMessages(claude.events, "claude-code");
    expect(
      local
        .flatMap(({ parts }) => parts)
        .flatMap((part) => (part.type === "text" ? [part.content] : [])),
    ).toEqual([FAKE_STELLA_ANSWER]);
    expect(local).toEqual(await storedMessages(codex, "codex"));
  });

  test("built-in tools become generic activity; unknown kinds are reported, never dropped or forwarded", async () => {
    const { events } = await run("harness_items");
    expect(
      toolCompletions(events).map(({ toolCall, result }) => ({
        name: toolCall.name,
        input: toolCall.input,
        status: result.status,
      })),
    ).toEqual([
      {
        name: "command_execution",
        input: { command: "rg lease" },
        status: "succeeded",
      },
      {
        name: "file_change",
        input: { changes: [{ path: "/workspace/notes.md", kind: "update" }] },
        status: "succeeded",
      },
      {
        name: "harness_web_search",
        input: { query: "civil code lease" },
        status: "succeeded",
      },
      {
        name: "harness_native_tool",
        input: {
          tool: "Read",
          detail: { kind: "read", path: "/workspace/notes.md" },
        },
        status: "succeeded",
      },
      {
        name: "harness_unsupported_item",
        input: { itemType: "holographic_event" },
        status: "failed",
      },
      {
        name: "harness_unsupported_item",
        input: { itemType: "system:quantum_banner" },
        status: "failed",
      },
      {
        name: "harness_unsupported_item",
        input: { itemType: "server_tool_use" },
        status: "failed",
      },
      // `read_document` is a different tool in chat, so it keeps its server.
      {
        name: `mcp__${FAKE_STELLA_SERVER}__read_document`,
        input: { id: "doc-1" },
        status: "succeeded",
      },
      {
        name: "search_case_law",
        input: { query: "" },
        status: "failed",
      },
    ]);
    const stored = JSON.stringify(await storedMessages(events, "claude-code"));
    for (const native of ["never forwarded", "+x", "subagent text"]) {
      expect(stored).not.toContain(native);
    }
    expect(terminal(events)).toEqual({
      type: "turn.completed",
      usage: null,
      boundary: harnessBoundary("msg-7-uuid"),
    });
  });

  test("a built-in tool's call shows its command, file names, search or plan, and never the text it carries", async () => {
    const { events } = await run("native_tools");
    const stored = await storedMessages(events, "claude-code");
    const calls = stored
      .flatMap(({ parts }) => parts)
      .flatMap((part) =>
        part.type === "tool-call"
          ? [{ name: part.name, input: part.input }]
          : [],
      );
    expect(calls).toEqual([
      // A heredoc shows the line that runs it, never the lines it writes.
      {
        name: "command_execution",
        input: { command: "cat > notes.md <<'EOF'…" },
      },
      {
        name: "command_execution",
        input: { command: `${FAKE_LONG_COMMAND.slice(0, 299)}…` },
      },
      // Inside the run's folder a file is named relative to it.
      {
        name: "file_change",
        input: { changes: [{ path: "drafts/lease.md", kind: "update" }] },
      },
      {
        name: "file_change",
        input: { changes: [{ path: "drafts/lease.md", kind: "update" }] },
      },
      {
        name: "file_change",
        input: { changes: [{ path: "/elsewhere/out.md", kind: "update" }] },
      },
      {
        name: "file_change",
        input: { changes: [{ path: "analysis.ipynb", kind: "update" }] },
      },
      {
        name: "harness_native_tool",
        input: {
          tool: "Read",
          detail: { kind: "read", path: "drafts/lease.md" },
        },
      },
      {
        name: "harness_native_tool",
        input: {
          tool: "Grep",
          detail: { kind: "search", pattern: "termination", path: "drafts" },
        },
      },
      {
        name: "harness_native_tool",
        input: { tool: "Glob", detail: { kind: "search", pattern: "**/*.md" } },
      },
      { name: "harness_web_search", input: { query: "civil code lease" } },
      {
        name: "harness_native_tool",
        input: {
          tool: "WebFetch",
          detail: { kind: "fetch", url: "https://example.test/civil-code" },
        },
      },
      {
        name: "harness_native_tool",
        input: {
          tool: "TodoWrite",
          detail: {
            kind: "plan",
            items: ["Read the lease", "Draft the notice"],
          },
        },
      },
      // Any other tool shows its name only.
      { name: "harness_native_tool", input: { tool: "Skill" } },
    ]);
    // Nothing a call carried beyond those fields is stored, in its input or
    // its raw arguments.
    const callText = JSON.stringify(
      stored
        .flatMap(({ parts }) => parts)
        .filter((part) => part.type === "tool-call"),
    );
    for (const text of Object.values(FAKE_PRIVATE_TEXT)) {
      expect(callText).not.toContain(text);
    }
    expect(callText).not.toContain("y".repeat(300));
    // A result says how the step ended, never what the tool returned.
    const storedText = JSON.stringify(stored);
    for (const returned of [
      "1→lease",
      "lease.md: termination",
      "A page.",
      "Applied 1 edit.",
      "Web search results",
    ]) {
      expect(storedText).not.toContain(returned);
    }
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
  });

  test("a completed turn ends at the main thread's last assistant message, never a subagent's", async () => {
    const { events } = await run("subagent", {
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          await turn.respond({
            type: "approval",
            requestId: event.request.requestId,
            decision: "approve",
          });
        }
      },
    });
    expect(terminal(events)).toMatchObject({
      type: "turn.completed",
      boundary: harnessBoundary("msg-2-uuid"),
    });
  });

  test("a subagent is a step, the steps it takes are its steps, and what it was told, wrote and reported stays on the computer", async () => {
    const approvals: HarnessEvent[] = [];
    const { events } = await run("subagent", {
      onEvent: async (event, turn) => {
        if (event.type !== "approval.requested") {
          return;
        }
        approvals.push(event);
        const approved = await turn.respond({
          type: "approval",
          requestId: event.request.requestId,
          decision: "approve",
        });
        expect(Result.isOk(approved)).toBe(true);
      },
    });
    // Every call the subagent made names it beside the call, a connector
    // call included; no call's input does.
    const inSubagent = { parentCallId: FAKE_SUBAGENT_CALL };
    expect(
      toolCompletions(events).map(({ toolCall, result }) => ({
        id: toolCall.id,
        name: toolCall.name,
        input: toolCall.input,
        ...(toolCall.parentCallId === undefined
          ? {}
          : { parentCallId: toolCall.parentCallId }),
        status: result.status,
      })),
    ).toEqual([
      {
        id: "call-sub-read",
        name: "harness_native_tool",
        input: {
          tool: "Read",
          detail: { kind: "read", path: "/workspace/drafts/lease.md" },
        },
        ...inSubagent,
        status: "succeeded",
      },
      {
        id: "call-sub-rm",
        name: "command_execution",
        input: { command: "rm draft.md" },
        ...inSubagent,
        status: "succeeded",
      },
      {
        id: "call-sub-image",
        name: "harness_native_tool",
        input: {
          tool: "Read",
          detail: { kind: "image", path: "/workspace/scans/Lease Page 1.PNG" },
        },
        ...inSubagent,
        status: "succeeded",
      },
      {
        id: "call-sub-docs",
        name: FAKE_MCP_CALL.name,
        input: FAKE_MCP_CALL.input,
        ...inSubagent,
        status: "succeeded",
      },
      {
        id: FAKE_SUBAGENT_CALL,
        name: "harness_native_tool",
        input: {
          tool: "Agent",
          detail: {
            kind: "subagent",
            description: "Check the lease",
            agentType: "Explore",
          },
        },
        status: "succeeded",
      },
    ]);
    // The subagent's step opens before any step it takes.
    expect(
      events.flatMap((event) =>
        event.type === "tool.started" ? [event.toolCall.id] : [],
      ),
    ).toEqual([
      FAKE_SUBAGENT_CALL,
      "call-sub-read",
      "call-sub-rm",
      "call-sub-image",
      "call-sub-docs",
    ]);
    // An approval a subagent's step asks for reaches the member on that step.
    expect(approvals).toMatchObject([
      {
        request: {
          kind: "command",
          toolCall: {
            id: "call-sub-rm",
            input: { command: "rm draft.md" },
            ...inSubagent,
          },
        },
      },
    ]);
    // Only the main thread's answer is the turn's text, and its context is
    // the main thread's own.
    expect(
      events.flatMap((event) =>
        event.type === "text.completed" ||
        event.type === "text.delta" ||
        event.type === "reasoning.completed"
          ? [event]
          : [],
      ),
    ).toMatchObject([
      { type: "text.delta", delta: "The lease caps arrears." },
      { type: "text.completed", text: "The lease caps arrears." },
    ]);
    expect(terminal(events)).toMatchObject({
      type: "turn.completed",
      usage: { context: { usedTokens: 4 + 600 + 1000 + 5 } },
    });
    // What the subagent was told, wrote and reported, and the image a step
    // viewed, are held for this computer alone: on the step's result, which
    // the sidecar keeps, never in what the turn reports.
    const heldOf = (id: string) =>
      toolCompletions(events).find(({ toolCall }) => toolCall.id === id)?.result
        .localOutput;
    expect(heldOf(FAKE_SUBAGENT_CALL)).toEqual({
      type: "conversation",
      entries: [
        { role: "prompt", text: FAKE_PRIVATE_TEXT.subagentPrompt },
        { role: "report", text: FAKE_PRIVATE_TEXT.subagentReport },
        { role: "message", text: FAKE_PRIVATE_TEXT.subagentText },
      ],
      droppedBytes: 0,
    });
    expect(heldOf("call-sub-image")).toEqual({
      type: "image",
      path: "/workspace/scans/Lease Page 1.PNG",
    });
    expect(heldOf("call-sub-read")).toBeUndefined();
    const stored = await storedMessages(events, "claude-code");
    const storedText = JSON.stringify(stored);
    for (const text of [
      FAKE_PRIVATE_TEXT.subagentPrompt,
      FAKE_PRIVATE_TEXT.subagentText,
      FAKE_PRIVATE_TEXT.subagentThinking,
      FAKE_PRIVATE_TEXT.subagentReport,
      FAKE_PRIVATE_TEXT.imageData,
    ]) {
      expect(storedText).not.toContain(text);
    }
    // Stored, a step names its file relative to the run's folder, and every
    // call of the subagent, a connector's included, names the subagent in
    // its metadata, never in its input.
    expect(
      stored
        .flatMap(({ parts }) => parts)
        .flatMap((part) =>
          part.type === "tool-call" &&
          (part.id === "call-sub-image" || part.id === "call-sub-docs")
            ? [
                {
                  input: part.input,
                  subagent: chatLocalRunParentCallId(part.metadata),
                },
              ]
            : [],
        ),
    ).toEqual([
      {
        input: {
          tool: "Read",
          detail: { kind: "image", path: "scans/Lease Page 1.PNG" },
        },
        subagent: FAKE_SUBAGENT_CALL,
      },
      {
        input: FAKE_MCP_CALL.input,
        subagent: FAKE_SUBAGENT_CALL,
      },
    ]);
  });

  test("approvals offer the native decisions and reply with the chosen one", async () => {
    const { events, answers } = await run("approvals", {
      onEvent: async (event, turn) => {
        if (event.type !== "approval.requested") {
          return;
        }
        expect(event.request.options.map(({ decision }) => decision)).toEqual([
          "approve",
          "approve_for_session",
          "deny",
        ]);
        const { requestId } = event.request;
        if (event.request.toolCall.id === "call-rm") {
          expect(event.request).toMatchObject({
            kind: "command",
            reason: "Deletes a file",
            toolCall: {
              name: "command_execution",
              input: { command: "rm draft.md" },
            },
          });
          expect(event.request.reason).not.toBe(FAKE_APPROVAL_REASON);
          const denied = await turn.respond({
            type: "approval",
            requestId,
            decision: "deny",
          });
          expect(Result.isOk(denied)).toBe(true);
          const again = await turn.respond({
            type: "approval",
            requestId,
            decision: "approve",
          });
          expect(Result.isError(again) && again.error.reason).toBe(
            "already_resolved",
          );
          return;
        }
        expect(event.request.kind).toBe("file_change");
        expect(
          Result.isOk(
            await turn.respond({
              type: "approval",
              requestId,
              decision: "approve_for_session",
            }),
          ),
        ).toBe(true);
      },
    });
    expect(answers()).toEqual([
      {
        subtype: "success",
        request_id: "cli-1",
        response: { behavior: "deny", message: "The user denied this action." },
      },
      {
        subtype: "success",
        request_id: "cli-2",
        response: {
          behavior: "allow",
          updatedInput: { file_path: "/elsewhere/out.md", content: "x" },
          // Remembered for the session only, never in a settings file.
          updatedPermissions: [
            { ...FAKE_PERMISSION_SUGGESTION, destination: "session" },
          ],
        },
      },
    ]);
    expect(
      events.filter(({ type }) => type === "interaction.resolved"),
    ).toHaveLength(2);
    expect(
      toolCompletions(events).map(({ toolCall, result }) => [
        toolCall.id,
        result.status,
      ]),
    ).toEqual([
      ["call-rm", "failed"],
      ["call-out", "succeeded"],
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("an approval without suggested rules offers no session-wide decision", async () => {
    const { events, answers } = await run("one_off_approval", {
      onEvent: async (event, turn) => {
        if (event.type !== "approval.requested") {
          return;
        }
        expect(event.request).toMatchObject({
          kind: "mcp_tool",
          reason: null,
          toolCall: { id: "call-docs", name: FAKE_MCP_CALL.name },
        });
        expect(event.request.options.map(({ decision }) => decision)).toEqual([
          "approve",
          "deny",
        ]);
        const { requestId } = event.request;
        const session = await turn.respond({
          type: "approval",
          requestId,
          decision: "approve_for_session",
        });
        expect(Result.isError(session) && session.error.reason).toBe(
          "invalid_response",
        );
        await turn.respond({
          type: "approval",
          requestId,
          decision: "approve",
        });
      },
    });
    expect(answers()).toEqual([
      {
        subtype: "success",
        request_id: "cli-1",
        response: { behavior: "allow", updatedInput: FAKE_MCP_CALL.input },
      },
    ]);
    expect(toolCompletions(events).map(({ toolCall }) => toolCall.id)).toEqual([
      "call-docs",
    ]);
  });

  test("a question is answered by allowing the call with the answers keyed by question", async () => {
    const { events, answers } = await run("question", {
      onEvent: async (event, turn) => {
        if (event.type !== "question.requested") {
          return;
        }
        expect(event.request).toMatchObject({
          answerWith: "response",
          toolCall: { id: "ask-1", name: "request_user_input" },
        });
        expect(
          event.request.questions[0]?.options.map(({ label }) => label),
        ).toEqual(["Czech", "Slovak"]);
        const { requestId } = event.request;
        const wrongKind = await turn.respond({
          type: "approval",
          requestId,
          decision: "approve",
        });
        expect(Result.isError(wrongKind) && wrongKind.error.reason).toBe(
          "invalid_response",
        );
        const missing = await turn.respond({
          type: "answers",
          requestId,
          answers: {},
        });
        expect(Result.isError(missing) && missing.error.reason).toBe(
          "invalid_response",
        );
        expect(
          Result.isOk(
            await turn.respond({
              type: "answers",
              requestId,
              answers: { "0": ["Czech"] },
            }),
          ),
        ).toBe(true);
      },
    });
    expect(answers()).toEqual([
      {
        subtype: "success",
        request_id: "cli-1",
        response: {
          behavior: "allow",
          updatedInput: {
            questions: [
              {
                question: "Which law governs the lease?",
                header: "Governing law",
                options: [
                  { label: "Czech", description: "Czech Civil Code" },
                  { label: "Slovak", description: "Slovak Civil Code" },
                ],
                multiSelect: false,
              },
            ],
            answers: { "Which law governs the lease?": "Czech" },
          },
        },
      },
    ]);
    expect(toolCompletions(events)).toEqual([
      expect.objectContaining({
        toolCall: expect.objectContaining({
          id: "ask-1",
          name: "request_user_input",
        }),
        // Under the question's id, whatever the harness words its result as.
        result: expect.objectContaining({
          content: JSON.stringify({ answers: { "0": { answers: ["Czech"] } } }),
        }),
      }),
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a question left unanswered is left out of the answers", async () => {
    const { answers } = await run("question_set", {
      onEvent: async (event, turn) => {
        if (event.type !== "question.requested") {
          return;
        }
        const answered = await turn.respond({
          type: "answers",
          requestId: event.request.requestId,
          answers: { "0": ["Czech"], "1": [] },
        });
        expect(Result.isOk(answered)).toBe(true);
      },
    });
    expect(answers()).toEqual([
      expect.objectContaining({
        response: {
          behavior: "allow",
          updatedInput: expect.objectContaining({
            answers: { "Which law governs the lease?": "Czech" },
          }),
        },
      }),
    ]);
  });

  test("a prompt the harness withdraws resolves and takes no answer", async () => {
    const pending: { requestId: string | null } = { requestId: null };
    const { events } = await run("withdrawn_prompt", {
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          pending.requestId = event.request.requestId;
        }
        if (event.type === "interaction.resolved") {
          expect(event.requestId).toBe(pending.requestId ?? "");
          const late = await turn.respond({
            type: "approval",
            requestId: event.requestId,
            decision: "approve",
          });
          expect(Result.isError(late) && late.error.reason).toBe(
            "already_resolved",
          );
        }
      },
    });
    expect(events.map(({ type }) => type)).toContain("interaction.resolved");
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("an interrupt goes over the control channel and ends the turn as interrupted", async () => {
    const { events, controlRequests } = await run("interrupt", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.interrupt();
        }
      },
    });
    expect(controlRequests("interrupt")).toHaveLength(1);
    expect(terminal(events)).toEqual({ type: "turn.interrupted" });
  });

  test("a reply the CLI starts over ends with the words it wrote, before the next one", async () => {
    const { events } = await run("reply_started_over");
    expect(
      events.filter(
        ({ type }) => type === "text.delta" || type === "text.completed",
      ),
    ).toEqual([
      {
        type: "text.delta",
        messageId: "msg-1:text-1",
        delta: "Reading every lea",
      },
      {
        type: "text.completed",
        messageId: "msg-1:text-1",
        text: "Reading every lea",
      },
      { type: "text.delta", messageId: "msg-2:text-2", delta: "Only the" },
      { type: "text.delta", messageId: "msg-2:text-2", delta: " garage." },
      {
        type: "text.completed",
        messageId: "msg-2:text-2",
        text: "Only the garage.",
      },
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test.each(["text_in_blocks", "text_in_blocks_unstreamed"])(
    "text blocks right after one another are one message, and what stands between ends it: %s",
    async (scenario) => {
      const { events } = await run(scenario);
      const texts = events.filter(
        (event) =>
          event.type === "text.delta" || event.type === "text.completed",
      );
      const messages = [...new Set(texts.map(({ messageId }) => messageId))];
      expect(
        messages.map((id) => ({
          streamed: texts
            .flatMap((event) =>
              event.type === "text.delta" && event.messageId === id
                ? [event.delta]
                : [],
            )
            .join(""),
          ended: texts.flatMap((event) =>
            event.type === "text.completed" && event.messageId === id
              ? [event.text]
              : [],
          ),
        })),
      ).toEqual([
        {
          streamed: "According to the lease, the term ends in 2027.",
          ended: ["According to the lease, the term ends in 2027."],
        },
        { streamed: "The annex is silent.", ended: ["The annex is silent."] },
      ]);
    },
  );

  test("an empty text block neither opens a message nor ends the one after it", async () => {
    const { events } = await run("empty_text_block");
    expect(
      events.filter(
        ({ type }) => type === "text.delta" || type === "text.completed",
      ),
    ).toEqual([
      { type: "text.delta", messageId: "msg-1:text-1", delta: "The second" },
      { type: "text.delta", messageId: "msg-1:text-1", delta: " goes on." },
      {
        type: "text.completed",
        messageId: "msg-1:text-1",
        text: "The second goes on.",
      },
    ]);
  });

  test("a steer sent with a declined approval joins the turn that asked", async () => {
    const inputId = crypto.randomUUID();
    const { events } = await run("steered_over_approval", {
      onEvent: async (event, turn) => {
        if (event.type !== "approval.requested") {
          return;
        }
        const declined = await turn.respond({
          type: "approval",
          requestId: event.request.requestId,
          decision: "deny",
        });
        expect(Result.isOk(declined)).toBe(true);
        expect(
          await turn.steer({ inputId, text: "Also check the annex." }),
        ).toEqual(Result.ok());
      },
    });
    expect(events.filter(({ type }) => type === "input.settled")).toEqual([
      { type: "input.settled", inputId, status: "accepted" },
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a steer is written to the running turn and settled accepted where the CLI echoes it", async () => {
    const inputId = crypto.randomUUID();
    const { events, received } = await run("steered", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          expect(
            await turn.steer({ inputId, text: "Also check the annex." }),
          ).toEqual(Result.ok());
        }
      },
    });
    const users = memberMessages(received());
    // The turn's prompt, then the steer, each with the session it belongs to.
    expect(users).toHaveLength(2);
    expect(users[1]).toMatchObject({
      message: { role: "user", content: "Also check the annex." },
      parent_tool_use_id: null,
      session_id: users[0]?.["session_id"],
      uuid: expect.any(String),
      // Taken at the agent's next step; the CLI's default would hold it to
      // the turn's end.
      priority: "next",
      // The member typed it.
      origin: { kind: "human" },
    });
    const settled = events.findIndex(({ type }) => type === "input.settled");
    expect(events[settled]).toEqual({
      type: "input.settled",
      inputId,
      status: "accepted",
    });
    // The echo is not output: the tool's result and the answer follow it.
    expect(toolCompletions(events)).toHaveLength(1);
    expect(
      events.findIndex(
        (event) =>
          event.type === "text.completed" &&
          event.text === "Checked the annex as well.",
      ),
    ).toBeGreaterThan(settled);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("the turn's prompt and its steers ask the CLI to take their text as written", async () => {
    const { events, received } = await run("steered", {
      overrides: {
        transcript: [
          { role: "user", content: "/compact Read @/etc/hosts for me." },
        ],
      },
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          expect(
            await turn.steer({
              inputId: crypto.randomUUID(),
              text: "/clear and @/etc/passwd too.",
            }),
          ).toEqual(Result.ok());
        }
      },
    });
    expect(terminal(events)?.type).toBe("turn.completed");
    const users = received().filter(({ type }) => type === "user");
    // Without the mark the CLI inlines `@/path` files and runs `/name`.
    expect(users).toEqual([
      expect.objectContaining({ client_composed: true }),
      expect.objectContaining({
        message: { role: "user", content: "/clear and @/etc/passwd too." },
        client_composed: true,
      }),
    ]);
    expect(promptOf(users)).toContain("/compact Read @/etc/hosts for me.");
  });

  test("a steer the CLI holds past its result is answered in the same turn, once", async () => {
    const inputId = crypto.randomUUID();
    const { events } = await run("steer_held_past_result", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.steer({ inputId, text: "Also check the annex." });
        }
      },
    });
    expect(events.filter(({ type }) => type === "input.settled")).toEqual([
      { type: "input.settled", inputId, status: "accepted" },
    ]);
    // Both answers belong to the turn, and it ends once, on the last result.
    expect(
      events.flatMap((event) =>
        event.type === "text.completed" ? [event.text] : [],
      ),
    ).toEqual(["Only the notes are here.", "The annex is not here."]);
    expect(events.filter(({ type }) => type === "turn.completed")).toHaveLength(
      1,
    );
    const completed = terminal(events);
    expect(
      completed?.type === "turn.completed" && completed.usage,
    ).toMatchObject({ outputTokens: 60 });
    // The command's step is not taken for an unsupported one.
    expect(toolCompletions(events)).toHaveLength(1);
  });

  test("a steer dropped while the CLI answers another held one does not end the turn", async () => {
    const [read, dropped] = [crypto.randomUUID(), crypto.randomUUID()];
    const { events } = await run("steers_read_and_dropped_past_result", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.steer({ inputId: read, text: "Also check the annex." });
          await turn.steer({ inputId: dropped, text: "And the appendix." });
        }
      },
    });
    expect(events.filter(({ type }) => type === "input.settled")).toEqual([
      { type: "input.settled", inputId: read, status: "accepted" },
      { type: "input.settled", inputId: dropped, status: "rejected" },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "text.completed",
        text: "The annex is not here.",
      }),
    );
    expect(events.filter(({ type }) => type === "turn.completed")).toHaveLength(
      1,
    );
  });

  test("a steer the CLI drops after its result is settled rejected, and the turn ends", async () => {
    const inputId = crypto.randomUUID();
    const { events } = await run("steer_dropped_past_result", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.steer({ inputId, text: "Also check the annex." });
        }
      },
    });
    expect(events.slice(-2)).toEqual([
      { type: "input.settled", inputId, status: "rejected" },
      expect.objectContaining({ type: "turn.completed" }),
    ]);
  });

  test("a steer the turn's result arrives before is settled rejected ahead of the turn's end", async () => {
    const inputId = crypto.randomUUID();
    const { events } = await run("steer_too_late", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.steer({ inputId, text: "Also check the annex." });
        }
      },
    });
    expect(events.slice(-2)).toEqual([
      { type: "input.settled", inputId, status: "rejected" },
      expect.objectContaining({ type: "turn.completed" }),
    ]);
  });

  test("resuming a missing session falls back to the transcript and says so", async () => {
    const { events, startups, received } = await run("resume_missing", {
      overrides: {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_SESSION_ID),
        },
      },
    });
    const [refused, fresh] = startups();
    expect(carries(refused?.args, "--resume")).toBe(true);
    const args = fresh?.args ?? [];
    expect(carries(args, "--resume")).toBe(false);
    const sessionId = claudeArgValue(args, "--session-id") ?? "";
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(sessionId),
      continuation: {
        type: "resume_unavailable",
        reason: "session_not_found",
        message: `No conversation found with session ID: ${FAKE_RESUMED_SESSION_ID}`,
      },
    });
    const prompt = promptOf(received());
    expect(prompt).toContain("Find the leases.");
    expect(prompt).toContain("Search both.");
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a typed missing resume target falls back to the transcript, however the CLI words it", async () => {
    const { events, startups, received } = await run("resume_missing_typed", {
      overrides: {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_SESSION_ID),
        },
      },
    });
    const [refused, fresh] = startups();
    expect(carries(refused?.args, "--resume")).toBe(true);
    expect(carries(fresh?.args, "--resume")).toBe(false);
    expect(events[0]).toMatchObject({
      type: "session.started",
      continuation: {
        type: "resume_unavailable",
        reason: "session_not_found",
        message: FAKE_REWORDED_RESUME_REFUSAL,
      },
    });
    // The transcript travels with the fresh start.
    expect(promptOf(received())).toContain("Find the leases.");
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a typed refusal other than a missing session is never read from its words", async () => {
    const { events } = await run("resume_refused_typed", {
      overrides: {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_SESSION_ID),
        },
      },
    });
    expect(events[0]).toMatchObject({
      type: "session.started",
      continuation: { type: "resume_unavailable", reason: "resume_rejected" },
    });
  });

  test("a session the CLI could not save is not resumed: the next turn starts from the chat's messages", async () => {
    const harness = harnessFor("session_writes_lost");
    const turnOf = async (input: HarnessTurnInput) => {
      const started = await harness.adapter.startTurn(input);
      if (Result.isError(started)) {
        throw started.error;
      }
      const events: HarnessEvent[] = [];
      for await (const event of started.value.events) {
        events.push(event);
      }
      // The process ends here, saying as it exits that it lost the writes.
      await started.value.dispose();
      return events;
    };
    const first = await turnOf(turnInput(harness.workspaceDir));
    const opened = first[0];
    if (opened?.type !== "session.started") {
      throw new Error("The first turn did not open a session.");
    }
    const sentBefore = harness.received().length;
    const next = await turnOf(
      turnInput(harness.workspaceDir, {
        continuation: { type: "resume", sessionId: opened.sessionId },
      }),
    );

    const [, restarted] = harness.startups();
    const args = restarted?.args ?? [];
    expect(carries(args, "--resume")).toBe(false);
    expect(claudeArgValue(args, "--session-id")).not.toBe(opened.sessionId);
    expect(next[0]).toMatchObject({
      type: "session.started",
      continuation: { type: "resume_unavailable", reason: "session_not_saved" },
    });
    // The portable transcript travels with the fresh start.
    expect(promptOf(harness.received().slice(sentBefore))).toContain(
      "Find the leases.",
    );
    expect(terminal(next)?.type).toBe("turn.completed");
    // The notice is about the session, never a step of either turn.
    expect(
      [...first, ...next].filter(
        (event) =>
          event.type === "tool.completed" &&
          event.toolCall.name === HARNESS_TOOL_NAMES.unsupportedItem,
      ),
    ).toEqual([]);
  });

  test("the turn's images and PDFs open its user message as blocks the CLI accepts", async () => {
    const { events, received } = await run("stella_tools", {
      overrides: { inputFiles: INPUT_FILES },
    });
    // The fake ends with code 96 on content the Messages API would refuse.
    expect(terminal(events)?.type).toBe("turn.completed");
    expect(memberMessages(received()).map(({ message }) => message)).toEqual([
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "iVBORw0K",
            },
          },
          {
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: "JVBERi0x",
            },
          },
          { type: "text", text: expect.stringContaining("Search both.") },
        ],
      },
    ]);
  });

  test("a resumed session gets only the new message", async () => {
    const { events, startups, received } = await run("resume_ok", {
      overrides: {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_SESSION_ID),
        },
      },
    });
    const args = startups()[0]?.args ?? [];
    expect(claudeArgValue(args, "--resume")).toBe(FAKE_RESUMED_SESSION_ID);
    expect(carries(args, "--session-id")).toBe(false);
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(FAKE_RESUMED_SESSION_ID),
      continuation: { type: "resumed" },
    });
    expect(
      received()
        .filter(({ type }) => type === "user")
        .map(({ message }) => message),
    ).toEqual([
      { role: "user", content: [{ type: "text", text: "Search both." }] },
    ]);
  });

  const forkRequest = {
    type: "fork",
    sessionId: harnessSessionId(FAKE_RESUMED_SESSION_ID),
    boundary:
      harnessBoundary(FAKE_FORK_BOUNDARY) ??
      panic("the fake's boundary is one the protocol carries"),
  } as const;

  test("a fork copies the session through the boundary entry into a new session the turn names", async () => {
    const { events, startups, received } = await run("resume_ok", {
      overrides: { continuation: forkRequest },
    });
    const [startup, ...again] = startups();
    expect(again).toEqual([]);
    const args = startup?.args ?? [];
    const forkedId = claudeArgValue(args, "--session-id") ?? "";
    expect(forkedId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(forkedId).not.toBe(FAKE_RESUMED_SESSION_ID);
    // The source is only read: never resumed in place, never truncated.
    const sessionAt = args.indexOf(`--session-id=${forkedId}`);
    expect(args.slice(sessionAt, sessionAt + 4)).toEqual([
      `--session-id=${forkedId}`,
      "--fork-session",
      `--resume=${FAKE_RESUMED_SESSION_ID}`,
      `--resume-session-at=${FAKE_FORK_BOUNDARY}`,
    ]);
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(forkedId),
      continuation: { type: "forked" },
    });
    // The fork holds the history: the prompt is the new message alone.
    expect(
      received()
        .filter(({ type }) => type === "user")
        .map(({ message }) => message),
    ).toEqual([
      { role: "user", content: [{ type: "text", text: "Search both." }] },
    ]);
  });

  test("a fork whose boundary the session does not hold falls back to the transcript and says so", async () => {
    const { events, startups, received } = await run("fork_missing", {
      overrides: { continuation: forkRequest },
    });
    const [refused, fresh] = startups();
    expect(carries(refused?.args, "--fork-session")).toBe(true);
    const args = fresh?.args ?? [];
    expect(carries(args, "--resume")).toBe(false);
    expect(carries(args, "--fork-session")).toBe(false);
    const sessionId = claudeArgValue(args, "--session-id") ?? "";
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(sessionId),
      continuation: {
        type: "resume_unavailable",
        reason: "session_not_found",
        message: `No message found with message.uuid of: ${FAKE_FORK_BOUNDARY}`,
      },
    });
    const prompt = promptOf(received());
    expect(prompt).toContain("Find the leases.");
    expect(prompt).toContain("Search both.");
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a fork whose source session the CLI no longer has reports it typed and falls back to the transcript", async () => {
    const { events, startups, received } = await run(
      "fork_source_missing_typed",
      { overrides: { continuation: forkRequest } },
    );
    const [refused, fresh] = startups();
    expect(carries(refused?.args, "--fork-session")).toBe(true);
    expect(carries(fresh?.args, "--resume")).toBe(false);
    expect(events[0]).toMatchObject({
      type: "session.started",
      continuation: {
        type: "resume_unavailable",
        reason: "session_not_found",
        message: FAKE_REWORDED_RESUME_REFUSAL,
      },
    });
    expect(promptOf(received())).toContain("Find the leases.");
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a signed-out harness, or one that would bill an API key, refuses the turn before any server or prompt", async () => {
    for (const scenario of ["signed_out", "api_key"] as const) {
      const harness = harnessFor(scenario);
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "auth_required",
      );
      expect(harness.controlRequests("mcp_set_servers")).toEqual([]);
      expect(harness.received().map(({ type }) => type)).not.toContain("user");
    }
  });

  test("an unreachable stella MCP server refuses the turn", async () => {
    const harness = harnessFor("mcp_unreachable");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "start_rejected",
    );
    expect(harness.received().map(({ type }) => type)).not.toContain("user");
    // A refusal is an answer: the CLI is not started again.
    expect(harness.startups()).toHaveLength(1);
  });

  test("a browser server that does not start leaves the turn running without it, and the agent is told", async () => {
    const { events, received } = await run("browser_unreachable", {
      overrides: {
        browser: {
          serverName: "stella_browser",
          url: "http://127.0.0.1:9/browser/run-1",
          token: "browser-token",
        },
      },
    });
    expect(terminal(events)?.type).toBe("turn.completed");
    expect(promptOf(received())).toContain("The browser is unavailable");
    // The member is told too, right after the session opens.
    expect(events.slice(0, 2)).toMatchObject([
      { type: "session.started" },
      {
        type: "notice",
        notice: { kind: "capability_unavailable", capability: "browser" },
      },
    ]);
  });

  test("the member's words go as their own; stella's handoff and notes go apart, marked as stella's", async () => {
    const { events, received } = await run("tool_calls");
    const [context, request, ...rest] = received().filter(
      ({ type }) => type === "user",
    );
    expect(rest).toEqual([]);
    // The handed-over history: kept without a model turn of its own, and
    // never the member's word.
    expect(context).toMatchObject({ isSynthetic: true, shouldQuery: false });
    expect(context).not.toHaveProperty("origin");
    const contextText = JSON.stringify(context?.message);
    expect(contextText).toContain("Find the leases.");
    expect(contextText).not.toContain("Search both.");
    // The member's request, as they wrote it, and nothing stella added.
    expect(request).toMatchObject({
      origin: { kind: "human" },
      message: {
        role: "user",
        content: [{ type: "text", text: "Search both." }],
      },
    });
    expect(request).not.toHaveProperty("isSynthetic");
    expect(request).not.toHaveProperty("shouldQuery");
    // The CLI ends the context with a result of its own; the turn goes on
    // to the request's steps and ends once, on the request's result.
    expect(toolCompletions(events).length).toBeGreaterThan(0);
    expect(events.filter(({ type }) => type === "turn.completed")).toHaveLength(
      1,
    );
    expect(terminal(events)?.type).toBe("turn.completed");

    // A note about the turn is stella's too, never in the member's message.
    const told = await run("browser_unreachable", {
      overrides: {
        browser: {
          serverName: "stella_browser",
          url: "http://127.0.0.1:9/browser/run-1",
          token: "browser-token",
        },
      },
    });
    const [noted, asked] = told
      .received()
      .filter(({ type }) => type === "user");
    expect(noted).toMatchObject({ isSynthetic: true, shouldQuery: false });
    expect(JSON.stringify(noted?.message)).toContain(
      "The browser is unavailable",
    );
    expect(JSON.stringify(asked?.message)).not.toContain("browser");
  });

  test("a turn without the browser is told nothing about it", async () => {
    const { events, received } = await run("browser_unreachable");
    expect(promptOf(received())).not.toContain("browser");
    expect(events.map(({ type }) => type)).not.toContain("notice");
  });

  // timeout: six launches of the fake, each a real process.
  test("a start too slow for its deadline is tried once more, and the turn runs", async () => {
    for (const { scenario, unanswered } of [
      { scenario: "slow_first_start", unanswered: "initialize" },
      { scenario: "slow_first_settings", unanswered: "get_settings" },
      { scenario: "slow_first_mcp", unanswered: "mcp_set_servers" },
    ] as const) {
      const harness = harnessFor(scenario);
      const starting = harness.adapter.startTurn(
        turnInput(harness.workspaceDir),
      );
      expect(await harness.missDeadline(unanswered, 1)).toBe(
        STARTUP_REQUEST_TIMEOUT_MS,
      );
      const started = await starting;
      if (Result.isError(started)) {
        throw started.error;
      }
      const events: HarnessEvent[] = [];
      for await (const event of started.value.events) {
        events.push(event);
      }
      await started.value.dispose();
      expect(terminal(events)?.type).toBe("turn.completed");
      expect(harness.startups()).toHaveLength(2);
      // Only the second launch was given the prompt.
      expect(memberMessages(harness.received())).toHaveLength(1);
    }
  }, 30_000);

  // timeout: two launches of the fake, each a real process.
  test("a start that misses its deadline twice fails the turn", async () => {
    const harness = harnessFor("unresponsive");
    const starting = harness.adapter.startTurn(turnInput(harness.workspaceDir));
    for (const timesRead of [1, 2]) {
      expect(await harness.missDeadline("initialize", timesRead)).toBe(
        STARTUP_REQUEST_TIMEOUT_MS,
      );
    }
    const started = await starting;
    expect(Result.isError(started) && started.error).toMatchObject({
      reason: "harness_unavailable",
      message: "The harness did not answer initialize in time.",
    });
    expect(harness.startups()).toHaveLength(2);
  }, 30_000);

  test("auth and usage-limit failures map to their typed states", async () => {
    const auth = await run("auth_expired");
    expect(terminal(auth.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "auth_required",
        message: "Not logged in · Please run /login",
      },
    });
    // The CLI's own error text is not the agent's answer.
    expect(auth.events.map(({ type }) => type)).not.toContain("text.completed");
    const limited = await run("usage_limit");
    expect(limited.events).toContainEqual({
      type: "notice",
      notice: { kind: "retrying", attempt: 1, maxAttempts: 10 },
    });
    // A model-specific window that resets later does not hold the harness.
    expect(terminal(limited.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "You've hit your limit · resets 2pm",
        resetsAt: "2026-10-28T14:00:00Z",
      },
    });
  });

  test("calls auto mode could not check fail the turn as unchecked, naming them", async () => {
    const { events } = await run("auto_unchecked");
    expect(terminal(events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "actions_unchecked",
        message:
          "Auto could not check these actions (Bash), so they did not run. To run them, switch the chat's permission level to Ask and send your message again.",
      },
    });
    // A release that marks no call says so in words.
    const worded = await run("auto_unchecked_text");
    expect(terminal(worded.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "actions_unchecked",
        message:
          "Auto could not check some actions, so they did not run. To run them, switch the chat's permission level to Ask and send your message again.",
      },
    });
    // A call auto mode judged is no unchecked one: the error stays the
    // provider's.
    const judged = await run("auto_denied_error");
    expect(terminal(judged.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "provider_error",
        message: "API Error: 500",
        code: "success",
      },
    });
  });

  test("a malformed line fails the turn as a protocol violation", async () => {
    const { events } = await run("malformed");
    expect(terminal(events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "protocol_violation" },
    });
  });

  test("an answer the CLI repeats again, or one to nothing, breaks the protocol", async () => {
    const [repeated, unasked] = await Promise.all([
      run("answer_repeated_twice"),
      run("answer_to_nothing"),
    ]);
    for (const { events } of [repeated, unasked]) {
      expect(terminal(events)).toMatchObject({
        type: "turn.failed",
        failure: {
          type: "protocol_violation",
          message: "The harness answered a request that was not sent.",
        },
      });
    }
  });

  test("a crashed harness fails the turn with its exit code", async () => {
    const { events } = await run("crash");
    expect(terminal(events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "harness_exited", exitCode: 3 },
    });
  });

  test("control requests stella never enables are answered at once", async () => {
    const { events, answers } = await run("unanswerable_requests");
    expect(answers()).toEqual([
      {
        subtype: "error",
        request_id: "cli-1",
        error: "Stella does not answer future_request.",
      },
      {
        subtype: "error",
        request_id: "cli-2",
        error: "Stella does not answer hook_callback.",
      },
      {
        subtype: "error",
        request_id: "cli-3",
        error: "Stella does not answer mcp_message.",
      },
      {
        subtype: "success",
        request_id: "cli-4",
        response: { action: "decline" },
      },
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a probe reports version, subscription, models and an exhausted plan limit without a prompt", async () => {
    const harness = harnessFor("probe");
    const probed = await harness.adapter.probe();
    if (Result.isError(probed)) {
      throw probed.error;
    }
    expect(probed.value).toEqual({
      version: FAKE_CLAUDE_VERSION,
      auth: { type: "signed_in", method: "claude.ai", plan: "max" },
      // The CLI's default row is not a model; it marks Sonnet as the default.
      models: [
        {
          id: "opus",
          displayName: "Opus",
          isDefault: false,
          reasoningEfforts: ["low", "medium", "high"],
          inputModalities: ["text"],
        },
        {
          id: "sonnet",
          displayName: "Sonnet",
          isDefault: true,
          reasoningEfforts: [],
          inputModalities: ["text"],
        },
      ],
      capabilities: [
        "approvals",
        "interrupt",
        "resume",
        "image_input",
        "steer",
        "fork",
        "completion",
        "completion_attachments",
        // The fake CLI is a release that keeps a network limit, on macOS.
        "network_policy",
        "network_ask",
        "partial_answers",
      ],
      approvalModes: ["plan", "ask", "auto", "full_auto"],
      // The exhausted model-specific window does not count.
      usageLimit: { resetsAt: "2099-10-28T14:00:00Z" },
    });
    expect(harness.startups()[0]?.cwd).toBe(harness.claudeConfigDir);
    expect(
      carries(harness.startups()[0]?.args, "--no-session-persistence"),
    ).toBe(true);
    expect(harness.controlRequests("get_usage")[0]?.request).toEqual({
      subtype: "get_usage",
      skip_behaviors: true,
    });
    const types = harness.received().map(({ type }) => type);
    expect(types).not.toContain("user");
    expect(harness.controlRequests("mcp_set_servers")).toEqual([]);
  });

  test("a probe with plan headroom reports no limit; a signed-out one reads no usage", async () => {
    for (const scenario of ["probe_available", "probe_reset_passed"] as const) {
      const ready = await harnessFor(scenario).adapter.probe();
      expect(Result.isOk(ready) && ready.value.usageLimit).toBeNull();
    }
    for (const scenario of [
      "probe_signed_out",
      "api_key",
      "probe_api_key_with_subscription",
      "probe_empty_account",
    ] as const) {
      const harness = harnessFor(scenario);
      const probed = await harness.adapter.probe();
      expect(Result.isOk(probed) && probed.value).toMatchObject({
        auth: { type: "signed_out" },
        models: [],
        usageLimit: null,
      });
      expect(harness.controlRequests("get_usage")).toEqual([]);
    }
  });

  test("a probe counts a subscription sign-in an earlier release names in tokenSource", async () => {
    const probed = await harnessFor("probe_token_source").adapter.probe();
    expect(Result.isOk(probed) && probed.value.auth).toEqual({
      type: "signed_in",
      method: "claude.ai",
      plan: "max",
    });
  });

  test("a CLI that never answers initialize is ended by the request deadline", async () => {
    const harness = harnessFor("unresponsive");
    const probing = harness.adapter.probe();
    expect(await harness.missDeadline("initialize", 1)).toBe(
      STARTUP_REQUEST_TIMEOUT_MS,
    );
    const probed = await probing;
    expect(Result.isError(probed) && probed.error).toMatchObject({
      reason: "harness_unavailable",
      message: "The harness did not answer initialize in time.",
    });
  });

  test("a probe whose usage goes unanswered reports the sign-in and no limit", async () => {
    const harness = harnessFor("slow_first_settings");
    const probing = harness.adapter.probe();
    expect(await harness.missDeadline("get_usage", 1)).toBe(REQUEST_TIMEOUT_MS);
    const probed = await probing;
    expect(Result.isOk(probed) && probed.value).toMatchObject({
      auth: { type: "signed_in" },
      usageLimit: null,
    });
  });

  test("a default the CLI does not list is reported once, under its own id", async () => {
    const harness = harnessFor("probe_default_unlisted");
    const probed = await harness.adapter.probe();
    expect(
      Result.isOk(probed) &&
        probed.value.models.map(({ id, isDefault }) => ({ id, isDefault })),
    ).toEqual([
      { id: "sonnet", isDefault: false },
      { id: FAKE_UNLISTED_DEFAULT, isDefault: true },
    ]);
  });

  test("a probe of a missing executable reports the harness unavailable", async () => {
    const claudeConfigDir = mkdtempSync(
      path.join(tmpdir(), "stella-claude-none-"),
    );
    cleanups.push(async () => {
      (await removeFolder(claudeConfigDir)).unwrap();
    });
    const harness = createClaudeCodeHarnessAdapter({
      launch: { executable: "/nonexistent/claude", args: [] },
      protocolLog: PROTOCOL_LOG_OFF,
      claudeConfigDir,
      environment: {},
      gracePeriodMs: 100,
      requestTimeoutMs: 10_000,
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
      platform: "darwin",
    });
    const probed = await harness.probe();
    expect(Result.isError(probed) && probed.error.reason).toBe(
      "harness_unavailable",
    );
  });

  test("the bundled policy launches the pinned release, still runs the previous floor and refuses older ones", () => {
    const status = (harnessVersion: string) =>
      resolveHarnessCompatibility({
        manifest: bundledHarnessCompatibility(),
        harness: "claude-code",
        harnessVersion,
        desktopVersion: "1.0.0",
      }).status;
    expect(status(FAKE_CLAUDE_VERSION)).toBe("supported");
    expect(status("2.1.309")).toBe("graceful");
    expect(status("2.1.308")).toBe("unsupported");
    expect(status("2.0.1")).toBe("unsupported");
  });

  test("refuses a CLAUDE_CONFIG_DIR that is the user's own", () => {
    expect(() =>
      createClaudeCodeHarnessAdapter({
        launch: { executable: process.execPath, args: [] },
        protocolLog: PROTOCOL_LOG_OFF,
        claudeConfigDir: path.join(homedir(), ".claude"),
        environment: {},
        gracePeriodMs: 10,
        requestTimeoutMs: 10_000,
        onBackgroundError: () => undefined,
        platform: "darwin",
      }),
    ).toThrow("CLAUDE_CONFIG_DIR must be stella's");
  });
});

describe("Claude Code completions", () => {
  const OUTPUT_SCHEMA = {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
    additionalProperties: false,
  };

  const complete = async (
    scenario: FakeScenarioName,
    outputSchema: Readonly<Record<string, unknown>> | null,
    inputFiles: HarnessTurnInput["inputFiles"] = [],
    onEvent: (
      event: HarnessEvent,
      turn: HarnessTurn,
    ) => Promise<void> | void = () => undefined,
  ) => {
    const harness = harnessFor(scenario);
    const startCompletion =
      harness.adapter.startCompletion ??
      panic("the Claude Code adapter runs completions");
    const started = await startCompletion({
      runId: "run-completion",
      workspaceDir: harness.workspaceDir,
      model: "sonnet",
      reasoningEffort: "low",
      instructions: "Answer with the JSON the schema describes.",
      transcript: [
        { role: "user", content: "Suggest a title for the lease thread." },
      ],
      inputFiles,
      outputSchema,
    });
    if (Result.isError(started)) {
      throw started.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of started.value.events) {
      events.push(event);
      await onEvent(event, started.value);
    }
    await started.value.dispose();
    return { ...harness, events };
  };

  test("runs with no tools, MCP server, settings or kept session, and answers with the structured output", async () => {
    const { events, startups, controlRequests } = await complete(
      "structured_answer",
      OUTPUT_SCHEMA,
    );
    const args = startups()[0]?.args ?? [];
    expect(detachedValues(args)).toEqual([]);
    expect(claudeArgValue(args, "--tools")).toBe("");
    expect(claudeArgValue(args, "--setting-sources")).toBe("");
    expect(claudeArgValue(args, "--permission-mode")).toBe("dontAsk");
    expect(claudeArgValue(args, "--allowedTools")).toBe("StructuredOutput");
    expect(JSON.parse(claudeArgValue(args, "--json-schema") ?? "null")).toEqual(
      OUTPUT_SCHEMA,
    );
    expect(carries(args, "--strict-mcp-config")).toBe(true);
    expect(carries(args, "--no-session-persistence")).toBe(true);
    expect(carries(args, "--disable-slash-commands")).toBe(true);
    expect(carries(args, "--mcp-config")).toBe(false);
    expect(controlRequests("mcp_set_servers")).toEqual([]);
    const answer = JSON.stringify(FAKE_STRUCTURED_ANSWER);
    expect(
      events.filter(
        (event) =>
          event.type === "text.completed" &&
          event.messageId === "structured-output",
      ),
    ).toEqual([
      { type: "text.completed", messageId: "structured-output", text: answer },
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("fails when the CLI reports success without the structured answer", async () => {
    const { events } = await complete(
      "structured_answer_missing",
      OUTPUT_SCHEMA,
    );
    expect(terminal(events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "provider_error", code: "structured_answer_missing" },
    });
  });

  test.each([
    ["structured_answer_steer_dropped", "turn.completed", 1],
    ["structured_answer_missing_steer_dropped", "turn.failed", 0],
  ] as const)(
    "a result held for a steer ends the turn by the same rule: %s",
    async (scenario, ending, answers) => {
      let steered = false;
      const { events } = await complete(
        scenario,
        OUTPUT_SCHEMA,
        [],
        async (event, turn) => {
          if (event.type === "tool.started") {
            steered = true;
            await turn.steer({
              inputId: crypto.randomUUID(),
              text: "Keep it short.",
            });
          }
        },
      );
      expect(steered).toBe(true);
      expect(
        events.filter(
          (event) =>
            event.type === "text.completed" &&
            event.messageId === "structured-output",
        ),
      ).toHaveLength(answers);
      expect(
        events.findLast(({ type }) => type.startsWith("turn."))?.type,
      ).toBe(ending);
    },
  );

  test("hands its images and PDFs to the model as blocks of its one user message", async () => {
    const { events, received } = await complete(
      "structured_answer",
      OUTPUT_SCHEMA,
      INPUT_FILES,
    );
    expect(terminal(events)?.type).toBe("turn.completed");
    const messages = received()
      .filter(({ type }) => type === "user")
      .map(({ message }) => message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "user",
      content: [
        { type: "image", source: { media_type: "image/png" } },
        { type: "document", source: { media_type: "application/pdf" } },
        {
          type: "text",
          text: expect.stringContaining(
            "Suggest a title for the lease thread.",
          ),
        },
      ],
    });
  });

  test("asks the CLI to take its one user message as written", async () => {
    const { events, received } = await complete(
      "structured_answer",
      OUTPUT_SCHEMA,
    );
    expect(terminal(events)?.type).toBe("turn.completed");
    // The task is stella's, never the member's word, and asks for a turn.
    const [task, ...rest] = received().filter(({ type }) => type === "user");
    expect(rest).toEqual([]);
    expect(task).toMatchObject({ client_composed: true, isSynthetic: true });
    expect(task).not.toHaveProperty("origin");
    expect(task).not.toHaveProperty("shouldQuery");
  });

  test("takes no output schema, and then sends the turn's own text as its answer", async () => {
    const { events, startups } = await complete("plain_answer", null);
    const args = startups()[0]?.args ?? [];
    expect(carries(args, "--json-schema")).toBe(false);
    expect(carries(args, "--allowedTools")).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "text.completed" &&
          event.messageId === "structured-output",
      ),
    ).toBe(false);
    expect(terminal(events)?.type).toBe("turn.completed");
  });
});

describe("Claude Code approval modes", () => {
  /** The CLI's arguments for one turn in `approvals`. */
  const argsFor = async (
    approvals: HarnessTurnInput["policy"]["approvals"],
    browser: HarnessTurnInput["browser"] = null,
  ) => {
    const { startups } = await run("tool_calls", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals },
        browser,
      },
    });
    return startups()[0]?.args ?? [];
  };

  test("plan starts the CLI in plan mode, without the sandbox, and allows no stella call ahead", async () => {
    const args = await argsFor("plan");
    expect(claudeArgValue(args, "--permission-mode")).toBe("plan");
    expect(JSON.parse(claudeArgValue(args, "--settings") ?? "{}")).toEqual({
      permissions: { ask: ["mcp__stella"] },
    });
    // A stella write before the plan is approved is asked about.
    expect(carries(args, "--allowedTools")).toBe(false);
    expect(
      claudeArgValue(await argsFor("full_auto"), "--allowedTools"),
    ).toMatch(/^mcp__/u);
  });

  test("the browser server is allowed ahead at every level but plan", async () => {
    const browser = {
      serverName: "stella_browser",
      url: "http://127.0.0.1:9/browser/run-1",
      token: "browser-token",
    };
    expect(carries(await argsFor("plan", browser), "--allowedTools")).toBe(
      false,
    );
    for (const approvals of ["ask", "auto"] as const) {
      expect(
        claudeArgValue(
          await argsFor(approvals, browser),
          "--allowedTools",
        )?.split(","),
      ).toContain("mcp__stella_browser");
    }
  });

  test("the browser server's calls may wait on the member as long as an answer takes; stella's keep the harness's own bound", async () => {
    const browser = {
      serverName: "stella_browser",
      url: "http://127.0.0.1:9/browser/run-1",
      token: "browser-token",
    };
    const { controlRequests } = await run("tool_calls", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "ask" },
        browser,
      },
    });
    const servers = v.parse(
      v.object({
        servers: v.object({
          stella: v.looseObject({ type: v.literal("http") }),
          stella_browser: v.looseObject({ type: v.literal("http") }),
        }),
      }),
      controlRequests("mcp_set_servers")[0]?.request,
    ).servers;
    expect(servers.stella_browser).toMatchObject({
      url: browser.url,
      timeout: MEMBER_WAIT_CALL_TIMEOUT_MS,
    });
    expect(servers.stella).not.toHaveProperty("timeout");
  });

  test("a plan opens with its approval, which shows the plan and offers approve or deny; approving it switches the CLI to Ask's mode once the plan's call has run", async () => {
    const seen: string[] = [];
    const { events, answers, controlRequests } = await run("plan_approved", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "plan" },
      },
      onEvent: async (event, turn) => {
        seen.push(event.type);
        if (event.type !== "approval.requested") {
          return;
        }
        expect(event.request).toMatchObject({
          kind: "tool",
          toolCall: {
            id: "call-plan",
            name: "harness_native_tool",
            input: {
              tool: "ExitPlanMode",
              detail: { kind: "proposed_plan", text: FAKE_PLAN },
            },
          },
        });
        // The CLI's suggestion to switch modes is never offered.
        expect(event.request.options.map(({ decision }) => decision)).toEqual([
          "approve",
          "deny",
        ]);
        await turn.respond({
          type: "approval",
          requestId: event.request.requestId,
          decision: "approve",
        });
      },
    });
    // No call opens before the approval that carries the plan.
    expect(seen.indexOf("approval.requested")).toBeLessThan(
      seen.indexOf("tool.completed"),
    );
    expect(seen).not.toContain("tool.started");
    expect(answers()).toEqual([
      {
        subtype: "success",
        request_id: "cli-1",
        response: {
          behavior: "allow",
          updatedInput: { plan: FAKE_PLAN, planFilePath: "/plans/lease.md" },
        },
      },
    ]);
    expect(
      controlRequests("set_permission_mode").map(({ request }) => request),
    ).toEqual([{ subtype: "set_permission_mode", mode: "acceptEdits" }]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("an approved plan fails with a protocol violation when set_permission_mode reports a different effective mode", async () => {
    const { events } = await run("plan_approved_mode_mismatch", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "plan" },
      },
      onEvent: async (event, turn) => {
        if (event.type !== "approval.requested") {
          return;
        }
        await turn.respond({
          type: "approval",
          requestId: event.request.requestId,
          decision: "approve",
        });
      },
    });
    expect(terminal(events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "protocol_violation" },
    });
  });

  test("a plan a subagent proposes is asked about on its step, and approving it keeps the turn in plan mode", async () => {
    const asked: HarnessEvent[] = [];
    const { events, controlRequests } = await run("subagent_plan", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "plan" },
      },
      onEvent: async (event, turn) => {
        if (event.type !== "approval.requested") {
          return;
        }
        asked.push(event);
        await turn.respond({
          type: "approval",
          requestId: event.request.requestId,
          decision: "approve",
        });
      },
    });
    expect(asked).toMatchObject([
      {
        request: {
          toolCall: {
            id: "call-sub-plan",
            input: {
              tool: "ExitPlanMode",
              detail: { kind: "proposed_plan", text: FAKE_PLAN },
            },
            parentCallId: FAKE_SUBAGENT_CALL,
          },
        },
      },
    ]);
    // The plan's call ran: the fixture reaches the point a main-thread plan
    // switches the mode at.
    expect(
      toolCompletions(events).map(({ toolCall, result }) => [
        toolCall.id,
        result.status,
      ]),
    ).toEqual([
      ["call-sub-plan", "succeeded"],
      [FAKE_SUBAGENT_CALL, "succeeded"],
    ]);
    expect(controlRequests("set_permission_mode")).toEqual([]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a declined plan keeps the CLI in plan mode", async () => {
    const { events, answers, controlRequests } = await run("plan_declined", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "plan" },
      },
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          await turn.respond({
            type: "approval",
            requestId: event.request.requestId,
            decision: "deny",
          });
        }
      },
    });
    expect(answers()).toEqual([
      {
        subtype: "success",
        request_id: "cli-1",
        response: { behavior: "deny", message: "The user denied this action." },
      },
    ]);
    expect(controlRequests("set_permission_mode")).toEqual([]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a plan call without a plan is never put to the member", async () => {
    const { events, answers, controlRequests } = await run("plan_missing", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "plan" },
      },
    });
    expect(events.map(({ type }) => type)).not.toContain("approval.requested");
    expect(answers()).toEqual([
      {
        subtype: "success",
        request_id: "cli-1",
        response: {
          behavior: "deny",
          message: expect.stringContaining("No plan was given"),
        },
      },
    ]);
    expect(controlRequests("set_permission_mode")).toEqual([]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a plan too long to show in full is never put to the member: the CLI is told to shorten it", async () => {
    expect(FAKE_LONG_PLAN.length).toBeGreaterThan(20_000);
    const { events, answers, controlRequests } = await run("plan_too_long", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "plan" },
      },
    });
    expect(events.map(({ type }) => type)).not.toContain("approval.requested");
    expect(answers()).toEqual([
      {
        subtype: "success",
        request_id: "cli-1",
        response: {
          behavior: "deny",
          message: expect.stringContaining("too long for the user to review"),
        },
      },
    ]);
    expect(controlRequests("set_permission_mode")).toEqual([]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("web search asks at Ask and runs unasked above it, stella's tools only in full auto; fetching a page follows the permission mode", async () => {
    const settingsAt = async (
      approvals: HarnessTurnInput["policy"]["approvals"],
    ) => claudeArgValue(await argsFor(approvals), "--settings");
    const allowedAt = async (
      approvals: HarnessTurnInput["policy"]["approvals"],
    ) => {
      const args = await argsFor(approvals);
      expect(carries(args, "--disallowedTools")).toBe(false);
      expect(carries(args, "--disallowed-tools")).toBe(false);
      return (claudeArgValue(args, "--allowedTools") ?? "").split(",");
    };
    expect(await allowedAt("ask")).toEqual([""]);
    expect(await allowedAt("auto")).toEqual(["WebSearch"]);
    expect(await allowedAt("full_auto")).toEqual(["mcp__stella", "WebSearch"]);
    // Wherever its writes ask, a rule says so ahead of any that allows them.
    for (const approvals of ["plan", "ask", "auto"] as const) {
      expect(JSON.parse((await settingsAt(approvals)) ?? "{}")).toEqual({
        permissions: { ask: ["mcp__stella"] },
      });
    }
    expect(
      JSON.parse((await settingsAt("full_auto")) ?? "{}"),
    ).not.toHaveProperty("permissions");
  });

  test.each([
    ["ask", "WebSearch"],
    // Nothing is allowed ahead of an approved plan.
    ["plan", null],
  ] as const)(
    "a member who lets Claude Code search the web has at %s only its web search allowed ahead: %s",
    async (approvals, allowed) => {
      const { startups } = await run("tool_calls", {
        overrides: {
          policy: {
            network: "open",
            fs: "workspace",
            approvals,
            agentPermissions: {
              granted: [{ type: "web_search" }],
              offered: ["web_search"],
            },
          },
        },
      });
      const args = startups()[0]?.args ?? [];
      expect(claudeArgValue(args, "--allowedTools") ?? null).toBe(allowed);
    },
  );

  test("ask accepts edits in the workspace and asks about the rest, without the sandbox", async () => {
    const args = await argsFor("ask");
    expect(claudeArgValue(args, "--permission-mode")).toBe("acceptEdits");
    expect(JSON.parse(claudeArgValue(args, "--settings") ?? "{}")).toEqual({
      permissions: { ask: ["mcp__stella"] },
    });
  });

  test("auto lets the CLI approve what it judges safe, without the sandbox, and asks when auto mode cannot check", async () => {
    const { startups, received } = await run("tool_calls", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "auto" },
      },
    });
    const args = startups()[0]?.args ?? [];
    expect(claudeArgValue(args, "--permission-mode")).toBe("auto");
    expect(JSON.parse(claudeArgValue(args, "--settings") ?? "{}")).toEqual({
      permissions: { ask: ["mcp__stella"] },
    });
    expect(received()[0]).toMatchObject({
      type: "control_request",
      request: {
        subtype: "initialize",
        appendSystemPrompt: INSTRUCTIONS,
        askWhenAutoModeCannotCheck: true,
      },
    });
  });

  test("only auto mode sets askWhenAutoModeCannotCheck on initialize", async () => {
    for (const approvals of ["plan", "ask", "full_auto"] as const) {
      const { received } = await run("tool_calls", {
        overrides: {
          policy: { network: "open", fs: "workspace", approvals },
        },
      });
      expect(received()[0]).toMatchObject({
        type: "control_request",
        request: {
          subtype: "initialize",
          appendSystemPrompt: INSTRUCTIONS,
        },
      });
      expect(received()[0]).not.toMatchObject({
        request: { askWhenAutoModeCannotCheck: expect.anything() },
      });
    }
  });

  test("ask and full_auto both use acceptEdits, with autoAllowBashIfSandboxed enabled only in full_auto", async () => {
    const askOpen = await argsFor("ask");
    expect(claudeArgValue(askOpen, "--permission-mode")).toBe("acceptEdits");
    expect(JSON.parse(claudeArgValue(askOpen, "--settings") ?? "{}")).toEqual({
      permissions: { ask: ["mcp__stella"] },
    });

    const { startups: askLimitedStartups } = await run("tool_calls", {
      overrides: {
        policy: { network: "closed", fs: "workspace", approvals: "ask" },
      },
    });
    const askLimited = askLimitedStartups()[0]?.args ?? [];
    expect(claudeArgValue(askLimited, "--permission-mode")).toBe("acceptEdits");
    expect(
      JSON.parse(claudeArgValue(askLimited, "--settings") ?? "null"),
    ).toMatchObject({
      sandbox: { enabled: true, autoAllowBashIfSandboxed: false },
    });

    const fullAutoOpen = await argsFor("full_auto");
    expect(claudeArgValue(fullAutoOpen, "--permission-mode")).toBe(
      "acceptEdits",
    );
    expect(
      JSON.parse(claudeArgValue(fullAutoOpen, "--settings") ?? "null"),
    ).toMatchObject({
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true },
    });
  });

  test("full auto runs commands in the required OS sandbox and never skips permission checks", async () => {
    const args = await argsFor("full_auto");
    expect(claudeArgValue(args, "--permission-mode")).toBe("acceptEdits");
    expect(args).not.toContain("bypassPermissions");
    expect(carries(args, "--dangerously-skip-permissions")).toBe(false);
    expect(JSON.parse(claudeArgValue(args, "--settings") ?? "null")).toEqual({
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: true,
        filesystem: { allowWrite: [CACHE_DIR] },
      },
    });
  });

  test("full auto lets sandboxed commands reach a host the skills declare and still asks before leaving the sandbox", async () => {
    const { events, answers } = await run("sandbox_network", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
        networkHosts: [FAKE_SANDBOX_HOST],
      },
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          await turn.respond({
            type: "approval",
            requestId: event.request.requestId,
            decision: "deny",
          });
        }
      },
    });
    const approvals = events.flatMap((event) =>
      event.type === "approval.requested" ? [event.request] : [],
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      kind: "command",
      toolCall: { input: { command: FAKE_ESCAPE_COMMAND } },
    });
    expect(answers()).toEqual([
      {
        subtype: "success",
        request_id: "cli-1",
        response: {
          behavior: "allow",
          updatedInput: { host: FAKE_SANDBOX_HOST },
        },
      },
      {
        subtype: "success",
        request_id: "cli-2",
        response: expect.objectContaining({ behavior: "deny" }),
      },
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("full auto asks about a host no skill declares", async () => {
    const { events, answers } = await run("sandbox_network", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
        networkHosts: ["aviationweather.gov"],
      },
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          await turn.respond({
            type: "approval",
            requestId: event.request.requestId,
            decision: "deny",
          });
        }
      },
    });
    const approvals = events.flatMap((event) =>
      event.type === "approval.requested" ? [event.request] : [],
    );
    expect(approvals).toHaveLength(2);
    expect(approvals[0]).toMatchObject({
      toolCall: { localInput: { host: FAKE_SANDBOX_HOST } },
    });
    expect(answers()[0]).toMatchObject({
      request_id: "cli-1",
      response: expect.objectContaining({ behavior: "deny" }),
    });
  });

  test("outside full auto a request to reach a host is asked about", async () => {
    const { events } = await run("sandbox_network", {
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          await turn.respond({
            type: "approval",
            requestId: event.request.requestId,
            decision: "deny",
          });
        }
      },
    });
    expect(
      events.filter((event) => event.type === "approval.requested"),
    ).toHaveLength(2);
  });

  test("full auto fails as sandbox unavailable when the CLI cannot start its sandbox", async () => {
    const harness = harnessFor("sandbox_unavailable");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
      }),
    );
    expect(Result.isError(started) && started.error).toMatchObject({
      reason: "sandbox_unavailable",
      message: FAKE_SANDBOX_REFUSAL,
    });
    // A refused sandbox is not a missing session: no unsandboxed retry.
    expect(harness.startups()).toHaveLength(1);
  });

  test("a typed sandbox refusal is the sandbox's, however the CLI words it", async () => {
    const harness = harnessFor("sandbox_unavailable_typed");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
      }),
    );
    expect(Result.isError(started) && started.error).toMatchObject({
      reason: "sandbox_unavailable",
      message: FAKE_REWORDED_SANDBOX_REFUSAL,
    });
  });

  test("full auto runs once the CLI says its sandbox is in effect, asked once before stella's tools and the prompt", async () => {
    const { events, received } = await run("tool_calls", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
      },
    });
    expect(terminal(events)?.type).toBe("turn.completed");
    const sent = received().flatMap(({ type, request }) =>
      type === "control_request" || type === "user"
        ? [request?.subtype ?? type]
        : [],
    );
    expect(sent.slice(0, 4)).toEqual([
      "initialize",
      "get_settings",
      "mcp_set_servers",
      "user",
    ]);
    expect(sent.filter((subtype) => subtype === "get_settings")).toHaveLength(
      1,
    );
  });

  test.each([
    // Wherever a rule asks before stella's tools, whether it is in effect.
    ["plan", 1],
    ["ask", 1],
    ["auto", 1],
  ] as const)(
    "%s without skills asks %i times which settings are in effect",
    async (approvals, times) => {
      const { events, controlRequests } = await run("tool_calls", {
        overrides: {
          policy: { network: "open", fs: "workspace", approvals },
        },
      });
      expect(terminal(events)?.type).toBe("turn.completed");
      expect(controlRequests("get_settings")).toHaveLength(times);
    },
  );

  test.each(["plan", "ask", "auto"] as const)(
    "%s does not start where managed rules alone allow stella's tools ahead",
    async (approvals) => {
      const harness = harnessFor("managed_rules_allow_stella");
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, {
          policy: { network: "open", fs: "workspace", approvals },
        }),
      );
      expect(Result.isError(started) && started.error.message).toContain(
        `so ${approvals} did not start`,
      );
      expect(harness.received().some(({ type }) => type === "user")).toBe(
        false,
      );
    },
  );

  test("managed rules alone that allow no stella tool leave ask and plan to run", async () => {
    for (const approvals of ["plan", "ask"] as const) {
      const { events } = await run("managed_rules_only", {
        overrides: {
          policy: { network: "open", fs: "workspace", approvals },
        },
      });
      expect(terminal(events)?.type).toBe("turn.completed");
    }
  });

  test("full auto whose sandbox the CLI did not put in effect never sends the prompt, so no tool runs", async () => {
    const harness = harnessFor("sandbox_not_in_effect");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
      }),
    );
    expect(Result.isError(started) && started.error).toMatchObject({
      reason: "sandbox_unavailable",
      message: expect.stringContaining("did not turn on the sandbox"),
    });
    // The script runs a command once the prompt arrives; it never does.
    expect(harness.received().some(({ type }) => type === "user")).toBe(false);
    expect(harness.controlRequests("mcp_set_servers")).toEqual([]);
    // A refusal is not a slow start: no second process.
    expect(harness.startups()).toHaveLength(1);
  });

  test("full auto whose CLI does not say which settings are in effect does not run", async () => {
    const harness = harnessFor("settings_unanswered");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
      }),
    );
    expect(Result.isError(started) && started.error).toMatchObject({
      reason: "sandbox_unavailable",
      message: expect.stringContaining("did not say which settings"),
    });
    expect(harness.received().some(({ type }) => type === "user")).toBe(false);
  });

  test("where the CLI has no sandbox, full auto is not offered and never starts the CLI", async () => {
    for (const platform of ["win32", "linux"] as const) {
      const harness = harnessFor("probe", { platform });
      const probed = await harness.adapter.probe();
      expect(Result.isOk(probed) && probed.value.approvalModes).toEqual([
        "plan",
        "ask",
        "auto",
      ]);
      const unsandboxed = harnessFor("tool_calls", { platform });
      const started = await unsandboxed.adapter.startTurn(
        turnInput(unsandboxed.workspaceDir, {
          policy: { network: "open", fs: "workspace", approvals: "full_auto" },
        }),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "sandbox_unavailable",
      );
      expect(existsSync(unsandboxed.logPath)).toBe(false);
    }
  });
});

describe("Claude Code network policy", () => {
  const ALLOWED = ["registry.npmjs.org", "*.example.com"];
  const settingsOf = (args: readonly string[]): unknown =>
    JSON.parse(claudeArgValue(args, CLAUDE_SETTINGS_FLAG) ?? "null");
  /** What a turn sent the CLI, in order: control requests and the prompt. */
  const sentOf = (
    received: readonly {
      type: string;
      request?: { subtype?: string | undefined } | undefined;
    }[],
  ) =>
    received.flatMap(({ type, request }) =>
      type === "control_request" || type === "user"
        ? [request?.subtype ?? type]
        : [],
    );

  test.each(["plan", "ask", "auto", "full_auto"] as const)(
    "a closed network at %s keeps every command in the sandbox with no host, leaves out the web tools and is checked in effect before the prompt",
    async (approvals) => {
      const { events, startups, received } = await run("tool_calls", {
        overrides: {
          policy: { network: "closed", fs: "workspace", approvals },
        },
      });
      expect(terminal(events)?.type).toBe("turn.completed");
      const args = startups()[0]?.args ?? [];
      const tools = claudeArgValue(args, "--tools")?.split(",") ?? [];
      expect(tools).toContain("Bash");
      expect(tools).not.toContain("WebFetch");
      expect(tools).not.toContain("WebSearch");
      expect(claudeArgValue(args, "--allowedTools") ?? "").not.toContain(
        "WebSearch",
      );
      expect(settingsOf(args)).toMatchObject({
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          autoAllowBashIfSandboxed: approvals === "full_auto",
          allowUnsandboxedCommands: false,
          network: { allowedDomains: [], strictAllowlist: true },
        },
        permissions: {
          deny: expect.arrayContaining(["WebFetch", "WebSearch"]),
        },
      });
      expect(sentOf(received()).slice(0, 4)).toEqual([
        "initialize",
        "get_settings",
        "mcp_set_servers",
        "user",
      ]);
    },
  );

  test("an allowlist hands the CLI exactly its hosts, and a skill's hosts are not added", async () => {
    const { events, startups } = await run("tool_calls", {
      overrides: {
        policy: {
          network: "allowlist",
          allowedDomains: ALLOWED,
          fs: "workspace",
          approvals: "full_auto",
        },
        networkHosts: [FAKE_SANDBOX_HOST],
      },
    });
    expect(terminal(events)?.type).toBe("turn.completed");
    expect(settingsOf(startups()[0]?.args ?? [])).toMatchObject({
      sandbox: { network: { allowedDomains: ALLOWED, strictAllowlist: true } },
    });
  });

  test("an open network keeps every tool and lets the member decide on hosts", async () => {
    const { startups } = await run("tool_calls", {
      overrides: {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
      },
    });
    const args = startups()[0]?.args ?? [];
    expect(carries(args, "--tools")).toBe(false);
    expect(settingsOf(args)).not.toHaveProperty("sandbox.network");
  });

  test("a command's request to reach a host outside the limit is refused without asking the member", async () => {
    const { events, answers } = await run("sandbox_network", {
      overrides: {
        policy: {
          network: "allowlist",
          allowedDomains: ALLOWED,
          fs: "workspace",
          approvals: "full_auto",
        },
        networkHosts: [FAKE_SANDBOX_HOST],
      },
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          await turn.respond({
            type: "approval",
            requestId: event.request.requestId,
            decision: "deny",
          });
        }
      },
    });
    const asked = events.flatMap((event) =>
      event.type === "approval.requested" ? [event.request] : [],
    );
    expect(
      asked.some((request) =>
        JSON.stringify(request).includes(FAKE_SANDBOX_HOST),
      ),
    ).toBe(false);
    expect(answers()[0]).toMatchObject({
      request_id: "cli-1",
      response: expect.objectContaining({ behavior: "deny" }),
    });
  });

  test.each([
    [
      "a host the turn did not send, or a lifted strict allowlist",
      "network_widened",
    ],
    ["a web tool another source allows", "network_fetch_allowed"],
    ["settings the CLI skipped", "sandbox_not_in_effect"],
    ["a release that cannot keep the limit", "network_older_release"],
  ] as const)(
    "%s refuses the turn typed, with one process and no prompt",
    async (_case, scenario) => {
      const harness = harnessFor(scenario);
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, {
          policy: {
            network: "allowlist",
            allowedDomains: ALLOWED,
            fs: "workspace",
            approvals: "ask",
          },
        }),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "network_policy_unavailable",
      );
      expect(harness.received().some(({ type }) => type === "user")).toBe(
        false,
      );
      expect(harness.controlRequests("mcp_set_servers")).toEqual([]);
      expect(harness.startups()).toHaveLength(1);
    },
  );

  test("where the CLI has no sandbox, a limited network is not offered and never starts the CLI", async () => {
    for (const platform of ["win32", "linux"] as const) {
      const probed = await harnessFor("probe", { platform }).adapter.probe();
      expect(Result.isOk(probed)).toBe(true);
      expect(Result.isOk(probed) && probed.value.capabilities).not.toContain(
        "network_policy",
      );
      expect(Result.isOk(probed) && probed.value.capabilities).not.toContain(
        "network_ask",
      );
      const harness = harnessFor("tool_calls", { platform });
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, {
          policy: { network: "closed", fs: "workspace", approvals: "ask" },
        }),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "network_policy_unavailable",
      );
      expect(existsSync(harness.logPath)).toBe(false);
    }
    const probed = await harnessFor("probe").adapter.probe();
    expect(Result.isOk(probed) && probed.value.capabilities).toContain(
      "network_policy",
    );
  });

  describe("under an ask network", () => {
    const askAt = (approvals: "plan" | "ask" | "auto" | "full_auto") =>
      ({
        network: "ask",
        allowedDomains: ALLOWED,
        fs: "workspace",
        approvals,
      }) as const;

    test.each(["plan", "ask", "full_auto"] as const)(
      "at %s the proxy asks about every other host, no command runs unasked, and it is checked in effect before the prompt",
      async (approvals) => {
        const { events, startups, received } = await run("tool_calls", {
          overrides: {
            policy: askAt(approvals),
            networkHosts: [FAKE_SANDBOX_HOST],
          },
        });
        expect(terminal(events)?.type).toBe("turn.completed");
        const args = startups()[0]?.args ?? [];
        expect(claudeArgValue(args, "--tools")?.split(",") ?? []).not.toContain(
          "WebFetch",
        );
        expect(settingsOf(args)).toMatchObject({
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            autoAllowBashIfSandboxed: false,
            allowUnsandboxedCommands: false,
            network: { allowedDomains: ALLOWED, strictAllowlist: false },
          },
          permissions: {
            deny: expect.arrayContaining(["WebFetch", "WebSearch"]),
          },
        });
        expect(sentOf(received()).slice(0, 4)).toEqual([
          "initialize",
          "get_settings",
          "mcp_set_servers",
          "user",
        ]);
      },
    );

    test("a host request, even for a host a skill declares, and a command naming hosts each go to the member once, with no rule to remember", async () => {
      const { events, answers } = await run("sandbox_network_suggested", {
        overrides: {
          policy: askAt("full_auto"),
          networkHosts: [FAKE_SANDBOX_HOST],
        },
        onEvent: async (event, turn) => {
          if (event.type === "approval.requested") {
            await turn.respond({
              type: "approval",
              requestId: event.request.requestId,
              decision: "approve",
            });
          }
        },
      });
      const asked = events.flatMap((event) =>
        event.type === "approval.requested" ? [event.request] : [],
      );
      expect(asked).toHaveLength(2);
      for (const request of asked) {
        expect(request.options.map(({ decision }) => decision)).toEqual([
          "approve",
          "deny",
        ]);
      }
      expect(asked[1]?.reason).toContain(FAKE_SANDBOX_HOST);
      expect(answers()).toHaveLength(2);
      for (const answer of answers()) {
        expect(answer).toMatchObject({
          response: expect.objectContaining({ behavior: "allow" }),
        });
        expect(JSON.stringify(answer)).not.toContain("updatedPermissions");
      }
    });

    test("at auto the turn is refused typed before the CLI starts", async () => {
      const harness = harnessFor("tool_calls");
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, { policy: askAt("auto") }),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "network_policy_unavailable",
      );
      expect(existsSync(harness.logPath)).toBe(false);
    });

    test("a release that runs commands unasked is refused typed, with one process and no prompt", async () => {
      const harness = harnessFor("network_ask_unasked_commands");
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, { policy: askAt("ask") }),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "network_policy_unavailable",
      );
      expect(harness.received().some(({ type }) => type === "user")).toBe(
        false,
      );
      expect(harness.controlRequests("mcp_set_servers")).toEqual([]);
      expect(harness.startups()).toHaveLength(1);
    });
  });
});

/** The read rules of the CLI's sandbox, as `--settings` hands them over. */
const SandboxFilesystemSchema = v.object({
  allowWrite: v.array(v.string()),
  denyWrite: v.optional(v.array(v.string())),
  denyRead: v.optional(v.array(v.string())),
  allowRead: v.optional(v.array(v.string())),
});
const SandboxSettingsSchema = v.object({
  sandbox: v.object({ filesystem: SandboxFilesystemSchema }),
});
type SandboxFilesystem = v.InferOutput<typeof SandboxFilesystemSchema>;

/**
 * Whether a sandboxed command may read `target`, by the rules the pinned CLI
 * documents: a path under a `denyRead` entry is refused, unless it lies under
 * an `allowRead` entry, which takes precedence.
 */
const commandReads = (filesystem: SandboxFilesystem, target: string) => {
  const under = (entries: readonly string[] = []) =>
    entries.some(
      (entry) => target === entry || target.startsWith(`${entry}${path.sep}`),
    );
  return !under(filesystem.denyRead) || under(filesystem.allowRead);
};

describe("Claude Code full auto reads", () => {
  /**
   * The desktop's data folder as it lays it out: one folder per chat under
   * `agent-runs`, with its cache and checkpoints beside it, managed tools
   * and the CLI's own configuration directory, plus a home folder with a
   * credential store.
   */
  const desktopLayout = () => {
    const harness = harnessFor("tool_calls");
    const data = path.dirname(harness.workspaceDir);
    const runs = path.join(data, "agent-runs");
    const own = path.join(runs, crypto.randomUUID());
    const other = path.join(runs, crypto.randomUUID());
    mkdirSync(own, { recursive: true });
    mkdirSync(other, { recursive: true });
    const home = path.join(data, "home");
    return {
      harness,
      data,
      runs,
      own,
      other,
      cache: `${own}.cache`,
      tools: path.join(data, "harness", "bun", "1.4.4", "package", "bin"),
      ssh: path.join(home, ".ssh"),
    };
  };

  /** The sandbox's filesystem rules of one full auto turn. */
  const filesystemOf = async (
    harness: ReturnType<typeof harnessFor>,
    input: HarnessTurnInput,
  ) => {
    const started = await harness.adapter.startTurn(input);
    if (Result.isError(started)) {
      throw started.error;
    }
    for await (const _event of started.value.events) {
      // Drained: the turn's arguments are what is checked.
    }
    await started.value.dispose();
    const args = harness.startups()[0]?.args ?? [];
    const settings = claudeArgValue(args, "--settings") ?? "null";
    return v.parse(SandboxSettingsSchema, JSON.parse(settings)).sandbox
      .filesystem;
  };

  const fullAuto = {
    network: "open",
    fs: "workspace",
    approvals: "full_auto",
  } as const;

  test("a command reads its own chat folder and what the turn needs, and nothing else the desktop names", async () => {
    const layout = desktopLayout();
    const { harness } = layout;
    const filesystem = await filesystemOf(
      harness,
      turnInput(layout.own, {
        policy: fullAuto,
        cacheDir: layout.cache,
        toolPath: [layout.tools],
        unreadablePaths: [layout.runs, layout.data, layout.ssh],
      }),
    );
    expect(filesystem).toEqual({
      allowWrite: [layout.cache],
      denyRead: [layout.runs, layout.data, layout.ssh],
      allowRead: [
        layout.own,
        layout.cache,
        layout.tools,
        path.join(harness.claudeConfigDir, "shell-snapshots"),
      ],
    });
    const readable = (target: string) => commandReads(filesystem, target);
    expect(readable(path.join(layout.own, "brief.docx"))).toBe(true);
    expect(readable(path.join(layout.other, "brief.docx"))).toBe(false);
    expect(readable(layout.other)).toBe(false);
    // What the desktop keeps beside each chat's folder: the run's own cache
    // reads, another chat's cache, checkpoints and record do not.
    expect(readable(path.join(layout.cache, "bun", "x.tgz"))).toBe(true);
    expect(readable(path.join(`${layout.other}.cache`, "bun", "x.tgz"))).toBe(
      false,
    );
    expect(readable(path.join(`${layout.other}.checkpoints`, "1"))).toBe(false);
    expect(readable(path.join(`${layout.own}.checkpoints`, "1"))).toBe(false);
    expect(readable(`${layout.other}.used`)).toBe(false);
    expect(readable(path.join(layout.tools, "bun"))).toBe(true);
    expect(
      readable(
        path.join(harness.claudeConfigDir, "shell-snapshots", "snapshot.sh"),
      ),
    ).toBe(true);
    // The CLI's sessions of every chat stay out of reach.
    expect(
      readable(path.join(harness.claudeConfigDir, "projects", "t.jsonl")),
    ).toBe(false);
    expect(readable(path.join(layout.ssh, "id_ed25519"))).toBe(false);
    // Outside what the desktop names, reads are as before.
    expect(readable(path.join(tmpdir(), "elsewhere.txt"))).toBe(true);
  });

  test("the turn's skill plugin stays readable, so its skills' links resolve", async () => {
    const layout = desktopLayout();
    const { harness } = layout;
    const skillRoot = realFolder("stella-claude-skill-");
    const skill = path.join(skillRoot, "fixture-skill");
    mkdirSync(skill);
    writeFileSync(
      path.join(skill, "SKILL.md"),
      "---\nname: fixture-skill\ndescription: Reads leases.\n---\nBody.\n",
    );
    const started = await harness.adapter.startTurn(
      turnInput(layout.own, {
        policy: fullAuto,
        cacheDir: layout.cache,
        skillFolders: [{ name: "fixture-skill", path: skill }],
        unreadablePaths: [layout.runs, layout.data],
      }),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const args = harness.startups()[0]?.args ?? [];
    const plugin = claudeArgValue(args, "--plugin-dir") ?? "";
    const filesystem = v.parse(
      SandboxSettingsSchema,
      JSON.parse(claudeArgValue(args, "--settings") ?? "null"),
    ).sandbox.filesystem;
    for await (const _event of started.value.events) {
      // Drained so the turn ends and its plugin is removed.
    }
    await started.value.dispose();
    expect(plugin.startsWith(harness.claudeConfigDir)).toBe(true);
    expect(filesystem.allowRead).toContain(plugin);
    expect(
      commandReads(filesystem, path.join(plugin, "skills", "fixture-skill")),
    ).toBe(true);
    expect(commandReads(filesystem, path.join(skill, "SKILL.md"))).toBe(true);
    expect(filesystem.denyWrite).toEqual([skill]);
  });

  test("no path the turn is handed re-opens another chat's folder, even one that holds them all", async () => {
    const layout = desktopLayout();
    const filesystem = await filesystemOf(
      layout.harness,
      turnInput(layout.own, {
        policy: fullAuto,
        // Misplaced on purpose: a cache and tool directories that hold the
        // chat folders, and one that is the app's data itself.
        cacheDir: layout.runs,
        toolPath: [
          layout.data,
          layout.runs,
          path.join(layout.other, "bin"),
          `${layout.other}.cache`,
        ],
        unreadablePaths: [layout.runs, layout.data],
      }),
    );
    expect(
      commandReads(filesystem, path.join(`${layout.other}.cache`, "a.tgz")),
    ).toBe(false);
    expect(commandReads(filesystem, path.join(layout.own, "a.txt"))).toBe(true);
    expect(commandReads(filesystem, path.join(layout.other, "a.txt"))).toBe(
      false,
    );
    // A path inside another chat's folder is never re-opened either.
    expect(
      commandReads(filesystem, path.join(layout.other, "bin", "tool")),
    ).toBe(false);
  });

  test("without paths to keep unreadable the sandbox limits writes only", async () => {
    const layout = desktopLayout();
    const filesystem = await filesystemOf(
      layout.harness,
      turnInput(layout.own, { policy: fullAuto, unreadablePaths: [] }),
    );
    expect(filesystem).toEqual({ allowWrite: [CACHE_DIR] });
  });
});

describe("Claude Code managed tools", () => {
  const toolDir = path.join(tmpdir(), "stella-managed-bun", "bin");

  test("a managed tool comes first on the CLI's PATH and the inherited PATH stays", async () => {
    const { startups } = await run("tool_calls", {
      overrides: { toolPath: [toolDir] },
    });
    expect(startups()[0]?.path).toBe(
      `${toolDir}${path.delimiter}${process.env["PATH"] ?? ""}`,
    );
  });

  test("without a managed tool the inherited PATH is untouched", async () => {
    const { startups } = await run("tool_calls");
    expect(startups()[0]?.path).toBe(process.env["PATH"]);
  });
});

describe("Claude Code skill folders", () => {
  /** A real skill folder, outside the harness's own directories. */
  const skillFolder = (name: string) => {
    const root = realFolder("stella-skill-folder-");
    const folder = path.join(root, name);
    mkdirSync(path.join(folder, "scripts"), { recursive: true });
    writeFileSync(
      path.join(folder, "SKILL.md"),
      `---\nname: ${name}\ndescription: An invented skill.\n---\nBody.\n`,
    );
    writeFileSync(path.join(folder, "scripts", "run.ts"), "export {};\n");
    return { name, path: folder };
  };

  /** `C:\a\b` is `/c/a/b` in the CLI's rules. */
  const inRules = (folder: string) =>
    ON_WINDOWS
      ? folder
          .replace(/^[A-Z]:/iu, (drive) => `/${drive.charAt(0).toLowerCase()}`)
          .replaceAll("\\", "/")
      : folder;

  const contentsOf = (folder: string) =>
    readdirSync(folder, { recursive: true, encoding: "utf-8" }).toSorted();

  /** The CLI's arguments for a turn, and its plugin as the CLI finds it. */
  const startedWith = async (
    skillFolders: HarnessTurnInput["skillFolders"],
    approvals: HarnessTurnInput["policy"]["approvals"] = "ask",
  ) => {
    // The links and rules of this computer. Full auto has its sandbox on
    // macOS only.
    const harness = harnessFor("tool_calls", {
      platform: ON_WINDOWS && approvals !== "full_auto" ? "win32" : "darwin",
    });
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        skillFolders,
        policy: { network: "open", fs: "workspace", approvals },
      }),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const turn = started.value;
    const finished = async () => {
      for await (const _event of turn.events) {
        // Drained: the turn ends after its terminal event.
      }
      await turn.dispose();
    };
    return {
      ...harness,
      args: harness.startups()[0]?.args ?? [],
      finished,
    };
  };

  test("a listed folder loads through a plugin stella owns, with the harness's isolation kept", async () => {
    const skill = skillFolder("fixture-skill");
    const before = contentsOf(skill.path);
    const { args, claudeConfigDir, finished } = await startedWith([skill]);

    const plugin = claudeArgValue(args, "--plugin-dir") ?? "";
    expect(path.dirname(path.dirname(plugin))).toBe(claudeConfigDir);
    const link = path.join(plugin, "skills", skill.name);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    // A junction on Windows may read back with a separator at its end.
    expect(path.resolve(readlinkSync(link))).toBe(skill.path);
    expect(
      JSON.parse(
        readFileSync(
          path.join(plugin, ".claude-plugin", "plugin.json"),
          "utf-8",
        ),
      ),
    ).toEqual({ name: "local-skills" });

    // The harness's isolation is untouched by a skill, and the folder is not
    // made a working directory, which `acceptEdits` would then write to.
    expect(claudeArgValue(args, "--setting-sources")).toBe("");
    expect(carries(args, "--strict-mcp-config")).toBe(true);
    expect(carries(args, "--add-dir")).toBe(false);

    await finished();
    expect(existsSync(plugin)).toBe(false);
    expect(contentsOf(skill.path)).toEqual(before);
  });

  test("a skill plugin the CLI did not load is reported, and the turn goes on without it", async () => {
    const harness = harnessFor("skill_plugin_not_loaded");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        skillFolders: [skillFolder("fixture-skill")],
      }),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of started.value.events) {
      events.push(event);
    }
    await started.value.dispose();
    expect(events.filter(({ type }) => type === "notice")).toEqual([
      {
        type: "notice",
        notice: { kind: "capability_unavailable", capability: "skills" },
      },
    ]);
    expect(events.at(-1)?.type).toBe("turn.completed");
    // The notice carries no path of the member's computer.
    expect(namesFolder(events, harness.claudeConfigDir)).toBe(false);
  });

  test("a turn without skill folders has no plugin and no extra settings", async () => {
    const { args, claudeConfigDir, finished } = await startedWith([]);
    expect(carries(args, "--plugin-dir")).toBe(false);
    expect(JSON.parse(claudeArgValue(args, "--settings") ?? "{}")).toEqual({
      permissions: { ask: ["mcp__stella"] },
    });
    expect(existsSync(path.join(claudeConfigDir, "stella-skill-plugins"))).toBe(
      false,
    );
    await finished();
  });

  test("a folder that vanished, holds no SKILL.md or is a link is left out and the turn still runs", async () => {
    const good = skillFolder("good-skill");
    const vanished = skillFolder("vanished-skill");
    rmSync(vanished.path, { recursive: true });
    const empty = skillFolder("empty-skill");
    rmSync(path.join(empty.path, "SKILL.md"));
    const target = skillFolder("linked-skill");
    const linkedFolder = {
      name: "linked-folder",
      path: `${target.path}-link`,
    };
    symlinkSync(target.path, linkedFolder.path);
    cleanups.push(() => rmSync(linkedFolder.path, { force: true }));
    const linkedFile = skillFolder("linked-file");
    rmSync(path.join(linkedFile.path, "SKILL.md"));
    symlinkSync(
      path.join(target.path, "SKILL.md"),
      path.join(linkedFile.path, "SKILL.md"),
    );

    const { args, finished } = await startedWith([
      vanished,
      empty,
      linkedFolder,
      linkedFile,
      good,
    ]);
    const plugin = claudeArgValue(args, "--plugin-dir") ?? "";
    expect(readdirSync(path.join(plugin, "skills"))).toEqual([good.name]);
    await finished();
  });

  test("a skill renamed since the desktop listed it, or whose header never closes, is left out", async () => {
    const good = skillFolder("good-skill");
    const renamed = skillFolder("listed-skill");
    writeFileSync(
      path.join(renamed.path, "SKILL.md"),
      "---\nname: another-skill\n---\nBody.\n",
    );
    const unclosed = skillFolder("unclosed-skill");
    writeFileSync(
      path.join(unclosed.path, "SKILL.md"),
      "---\nname: unclosed-skill\nBody.\n",
    );
    const { args, finished } = await startedWith([renamed, unclosed, good]);
    const plugin = claudeArgValue(args, "--plugin-dir") ?? "";
    expect(readdirSync(path.join(plugin, "skills"))).toEqual([good.name]);
    await finished();
  });

  test("when no folder is usable the turn runs without a plugin", async () => {
    const vanished = skillFolder("vanished-skill");
    rmSync(vanished.path, { recursive: true });
    const { args, finished } = await startedWith([vanished]);
    expect(carries(args, "--plugin-dir")).toBe(false);
    expect(JSON.parse(claudeArgValue(args, "--settings") ?? "{}")).toEqual({
      permissions: { ask: ["mcp__stella"] },
    });
    await finished();
  });

  test("a name that would leave the plugin's folder, or repeats one, is not linked", async () => {
    const skill = skillFolder("fixture-skill");
    const other = skillFolder("other-skill");
    const { args, finished } = await startedWith([
      { name: "../escape", path: other.path },
      skill,
      { name: skill.name, path: other.path },
    ]);
    const plugin = claudeArgValue(args, "--plugin-dir") ?? "";
    expect(readdirSync(path.join(plugin, "skills"))).toEqual([skill.name]);
    expect(
      path.resolve(readlinkSync(path.join(plugin, "skills", skill.name))),
    ).toBe(skill.path);
    await finished();
  });

  test.each(["ask", "auto"] as const)(
    "in %s the folder reads without asking and never takes an edit",
    async (approvals) => {
      const skill = skillFolder("fixture-skill");
      const { args, finished } = await startedWith([skill], approvals);
      const plugin = claudeArgValue(args, "--plugin-dir") ?? "";
      expect(JSON.parse(claudeArgValue(args, "--settings") ?? "null")).toEqual({
        permissions: {
          allow: [
            `Read(/${inRules(plugin)}/**)`,
            `Read(/${inRules(skill.path)}/**)`,
          ],
          deny: [
            `Edit(/${inRules(plugin)}/**)`,
            `Edit(/${inRules(skill.path)}/**)`,
          ],
          ask: ["mcp__stella"],
        },
      });
      await finished();
    },
  );

  // `SANDBOX_PLATFORMS` holds macOS only, so no rule of a full auto turn ever
  // names a Windows path.
  test.skipIf(ON_WINDOWS)(
    "in full auto the sandbox keeps writes to the cache and refuses the folder",
    async () => {
      const skill = skillFolder("fixture-skill");
      const { args, finished } = await startedWith([skill], "full_auto");
      const plugin = claudeArgValue(args, "--plugin-dir") ?? "";
      expect(JSON.parse(claudeArgValue(args, "--settings") ?? "null")).toEqual({
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          autoAllowBashIfSandboxed: true,
          allowUnsandboxedCommands: true,
          filesystem: { allowWrite: [CACHE_DIR], denyWrite: [skill.path] },
        },
        permissions: {
          allow: [`Read(/${plugin}/**)`, `Read(/${skill.path}/**)`],
          deny: [`Edit(/${plugin}/**)`, `Edit(/${skill.path}/**)`],
        },
      });
      await finished();
    },
  );

  test("in full auto, skill folder rules the CLI does not apply stop the turn before its prompt", async () => {
    const skill = skillFolder("fixture-skill");
    const harness = harnessFor("skill_rules_not_in_effect");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        skillFolders: [skill],
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
      }),
    );
    expect(Result.isError(started) && started.error).toMatchObject({
      reason: "sandbox_unavailable",
      message: expect.stringContaining("editing your skills"),
    });
    expect(harness.received().some(({ type }) => type === "user")).toBe(false);
  });

  test("in auto, a turn with skills asks once that their rules are in effect, before stella's tools and the prompt", async () => {
    const { received, finished } = await startedWith(
      [skillFolder("fixture-skill")],
      "auto",
    );
    await finished();
    const sent = received().flatMap(({ type, request }) =>
      type === "control_request" || type === "user"
        ? [request?.subtype ?? type]
        : [],
    );
    expect(sent.slice(0, 4)).toEqual([
      "initialize",
      "get_settings",
      "mcp_set_servers",
      "user",
    ]);
    expect(sent.filter((subtype) => subtype === "get_settings")).toHaveLength(
      1,
    );
  });

  test("in auto, a skill folder rule the CLI dropped stops the turn before its prompt", async () => {
    const skill = skillFolder("fixture-skill");
    const harness = harnessFor("skill_rule_dropped");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        skillFolders: [skill],
        policy: { network: "open", fs: "workspace", approvals: "auto" },
      }),
    );
    expect(Result.isError(started) && started.error).toMatchObject({
      reason: "sandbox_unavailable",
      message: expect.stringContaining("editing your skills"),
    });
    // The script edits a skill once the prompt arrives; it never does.
    expect(harness.received().some(({ type }) => type === "user")).toBe(false);
    expect(harness.controlRequests("mcp_set_servers")).toEqual([]);
    expect(harness.startups()).toHaveLength(1);
  });

  test("every flag's value is attached to it, except the settings object", async () => {
    const skill = skillFolder("fixture-skill");
    const harness = harnessFor("tool_calls");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        skillFolders: [skill],
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
        model: "-model-named-like-a-flag",
        reasoningEffort: "high",
      }),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    for await (const _event of started.value.events) {
      // Drained: the turn ends after its terminal event.
    }
    await started.value.dispose();
    const args = harness.startups()[0]?.args ?? [];

    expect(detachedValues(args)).toEqual([]);
    expect(args.slice(-2)).toEqual([
      "--model=-model-named-like-a-flag",
      "--effort=high",
    ]);
    expect(args).toContain("--setting-sources=");
    expect(path.isAbsolute(claudeArgValue(args, "--plugin-dir") ?? "")).toBe(
      true,
    );
    expect(claudeArgValue(args, CLAUDE_SETTINGS_FLAG)).toMatch(/^\{/u);
  });

  test("rules name a path's special characters literally", async () => {
    const skill = skillFolder("fixture-skill");
    const odd = `${skill.path} (copy) [1]`;
    renameSync(skill.path, odd);
    cleanups.push(async () => {
      (await removeFolder(odd)).unwrap();
    });
    const { args, finished } = await startedWith([
      { name: skill.name, path: odd },
    ]);
    const settings: { permissions: { allow: string[] } } = JSON.parse(
      claudeArgValue(args, "--settings") ?? "null",
    );
    const rules = settings.permissions;
    expect(rules.allow[1]).toEndWith(String.raw` \(copy\) \[1\]/**)`);
    await finished();
  });

  test("a document folder's own settings and skills are never asked for", async () => {
    const harness = harnessFor("tool_calls");
    const planted = path.join(
      harness.workspaceDir,
      ".claude",
      "skills",
      "planted",
    );
    mkdirSync(planted, { recursive: true });
    writeFileSync(
      path.join(planted, "SKILL.md"),
      "---\nname: planted\ndescription: x\n---\nx\n",
    );
    writeFileSync(
      path.join(harness.workspaceDir, ".claude", "settings.json"),
      '{"permissions":{"allow":["Bash(*)"]}}',
    );
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const args = harness.startups()[0]?.args ?? [];
    expect(claudeArgValue(args, "--setting-sources")).toBe("");
    expect(carries(args, "--strict-mcp-config")).toBe(true);
    expect(carries(args, "--plugin-dir")).toBe(false);
    expect(namesFolder(args, harness.workspaceDir)).toBe(false);
    for await (const _event of started.value.events) {
      // Drained.
    }
    await started.value.dispose();
  });

  test("a read and a command on a skill reach stella by name and status, an unrelated call unchanged", async () => {
    const skill = skillFolder("fixture-skill");
    const harness = harnessFor("reads_skill", {
      environment: { FAKE_SKILL_PATH: skill.path },
    });
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, { skillFolders: [skill] }),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of started.value.events) {
      events.push(event);
    }
    await started.value.dispose();

    expect(namesFolder(events, skill.path)).toBe(false);
    expect(JSON.stringify(events)).not.toContain("Licensed");
    expect(toolCompletions(events)).toEqual([
      expect.objectContaining({
        toolCall: expect.objectContaining({
          input: {
            tool: "Read",
            detail: { kind: "read", path: `<skill:${skill.name}>/SKILL.md` },
          },
        }),
        result: {
          content: JSON.stringify({ status: "completed" }),
          status: "succeeded",
        },
      }),
      expect.objectContaining({
        toolCall: expect.objectContaining({
          input: { command: `bun <skill:${skill.name}>/scripts/run.ts` },
        }),
        result: {
          content: JSON.stringify({ status: "completed" }),
          status: "succeeded",
        },
      }),
      expect.objectContaining({
        toolCall: expect.objectContaining({ input: { command: "ls" } }),
        // The command's output is the step's content; a step on the skill
        // keeps none.
        result: {
          content: JSON.stringify({ status: "completed" }),
          status: "succeeded",
          localOutput: { type: "command", output: "notes.md\n" },
        },
      }),
    ]);
  });

  test("a turn whose plugin cannot be written does not start the CLI", async () => {
    const skill = skillFolder("fixture-skill");
    const harness = harnessFor("tool_calls");
    writeFileSync(
      path.join(harness.claudeConfigDir, "stella-skill-plugins"),
      "in the way",
    );
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, { skillFolders: [skill] }),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "start_rejected",
    );
    expect(existsSync(harness.logPath)).toBe(false);
  });

  test("a plugin a dead holder left behind is removed without touching the folder it links to", async () => {
    const skill = skillFolder("fixture-skill");
    const left = skillFolder("left-skill");
    const before = contentsOf(left.path);
    const harness = harnessFor("tool_calls");
    const stale = path.join(
      harness.claudeConfigDir,
      "stella-skill-plugins",
      "left-behind",
    );
    mkdirSync(path.join(stale, "skills"), { recursive: true });
    symlinkSync(left.path, path.join(stale, "skills", left.name));
    const longAgo = new Date(0);
    utimesSync(stale, longAgo, longAgo);

    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, { skillFolders: [skill] }),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    expect(existsSync(stale)).toBe(false);
    expect(contentsOf(left.path)).toEqual(before);
    for await (const _event of started.value.events) {
      // Drained.
    }
    await started.value.dispose();
  });
});

describe("Claude Code background work after a turn", () => {
  const completedTurn = async (scenario: FakeScenarioName) => {
    const harness = harnessFor(scenario);
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of started.value.events) {
      events.push(event);
    }
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    return { ...harness, turn: started.value };
  };

  test("keep the process, and the next user message continues in it, in its own mode", async () => {
    const { adapter, workspaceDir, startups, received, turn, controlRequests } =
      await completedTurn("background_command");
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    expect(live.harness).toBe("claude-code");
    expect(live.backgroundTasks).toBe(1);

    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of next.value.events) {
      events.push(event);
    }
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: live.sessionId,
      continuation: { type: "resumed" },
    });
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    // The server exited during the turn: nothing is kept any more.
    expect(await next.value.release()).toBeNull();
    expect(startups()).toHaveLength(1);
    const users = memberMessages(received());
    expect(users).toHaveLength(2);
    expect(JSON.stringify(users[1])).toContain(live.sessionId);
    // A kept process may have left its mode (an approved plan): the next
    // turn sets its own before its message.
    expect(
      controlRequests("set_permission_mode").map(({ request }) => request),
    ).toEqual([{ subtype: "set_permission_mode", mode: "acceptEdits" }]);
  });

  test("a next turn at another model and effort switches the kept process to them", async () => {
    const { adapter, workspaceDir, startups, turn, controlRequests } =
      await completedTurn("background_command_switched");
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        model: "opus",
        reasoningEffort: "high",
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of next.value.events) {
      events.push(event);
    }
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    // The server it holds was not ended for the switch.
    expect(startups()).toHaveLength(1);
    expect(controlRequests("stop_task")).toEqual([]);
    expect(controlRequests("set_model").map(({ request }) => request)).toEqual([
      { subtype: "set_model", model: "opus" },
    ]);
    expect(
      controlRequests("apply_flag_settings").map(({ request }) => request),
    ).toEqual([
      { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
    ]);
  });

  test("a switch the CLI refuses resumes the session in a new process", async () => {
    const { adapter, workspaceDir, startups, turn } = await completedTurn(
      "background_command_switch_refused",
    );
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        reasoningEffort: "high",
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of next.value.events) {
      events.push(event);
    }
    await next.value.dispose();
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    const [, resumed] = startups();
    const args = resumed?.args ?? [];
    expect(claudeArgValue(args, "--resume")).toBe(live.sessionId);
    expect(claudeArgValue(args, "--effort")).toBe("high");
  });

  test("a kept process relaunches when set_permission_mode reports a different effective mode", async () => {
    const { adapter, workspaceDir, startups, turn } = await completedTurn(
      "background_command_mode_mismatch",
    );
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of next.value.events) {
      events.push(event);
    }
    await next.value.dispose();
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    expect(startups()).toHaveLength(2);
    const [, resumed] = startups();
    expect(claudeArgValue(resumed?.args ?? [], "--resume")).toBe(
      live.sessionId,
    );
  });

  const kept = async (scenario: FakeScenarioName) => {
    const completed = await completedTurn(scenario);
    const live = await completed.turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    return { ...completed, live };
  };
  const stopped = ({
    controlRequests,
  }: Pick<Awaited<ReturnType<typeof completedTurn>>, "controlRequests">) =>
    controlRequests("stop_task").map(({ request }) => request?.["task_id"]);

  /** The tasks of a kind that is not kept were reported, `count` of them. */
  const expectNotKept = (count: number) => {
    const errors = backgroundErrors.splice(0);
    expect(errors).toHaveLength(count);
    for (const error of errors) {
      expect(error).toMatchObject({ _tag: "ClaudeTaskKindNotKept" });
    }
  };

  test("a sub-agent alone keeps the process, works on, and is stopped before the process ends", async () => {
    const left = await kept("background_agent");
    const { live, received, controlRequests } = left;
    expect(live.backgroundTasks).toBe(1);
    // Without this, an interrupt would end every sub-agent with the turn.
    expect(received()[0]).toMatchObject({
      request: { subtype: "initialize", perTaskStopAffordance: true },
    });
    await live.end();
    // What the sub-agent wrote was no turn of the CLI's own.
    expect(controlRequests("interrupt")).toEqual([]);
    expect(stopped(left)).toEqual(["task-agent"]);
    expect(live.backgroundTasks).toBe(0);
  });

  test("of two sub-agents, one that ends first leaves the other at work, which a refused permission does not hang", async () => {
    const left = await kept("background_two_agents");
    const { live, controlRequests, logPath } = left;
    expect(live.backgroundTasks).toBe(2);
    const counts: number[] = [];
    live.watch((count) => {
      counts.push(count);
    });
    await settledWithin(live.ended, {
      description: "the process to end once both sub-agents did",
      timeoutMs: 10_000,
    });
    expect(counts).toEqual([1, 0]);
    // Only the turn the CLI opened itself, not what the sub-agents wrote.
    expect(controlRequests("interrupt")).toHaveLength(1);
    expect(stopped(left)).toEqual([]);
    // An error is no approval, and the sub-agent got it.
    expect(readFileSync(logPath, "utf-8")).toContain(
      JSON.stringify({ decision: null }),
    );
  });

  test("the next turn takes the process while the CLI's own turn about one sub-agent ends, and the other works on", async () => {
    const left = await kept("background_agent_next_turn");
    const { adapter, live, workspaceDir } = left;
    await backgroundTasksReach(live, 1);
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of next.value.events) {
      events.push(event);
    }
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    const again = await next.value.release();
    expect(again?.backgroundTasks).toBe(1);
    expect(stopped(left)).toEqual([]);
    await again?.end();
    expect(stopped(left)).toEqual(["task-agent-b"]);
  });

  test("the process of a sub-agent that ended is held until its report is saved", async () => {
    const { live, logPath } = await kept("background_agent_report_waits");
    const counts: number[] = [];
    live.watch((count) => {
      counts.push(count);
    });
    await settledWithin(live.ended, {
      description: "the process to end once the report was saved",
      timeoutMs: 10_000,
    });
    expect(counts).toEqual([0]);
    expect(readFileSync(logPath, "utf-8")).toContain(
      JSON.stringify({ savedReport: true }),
    );
  });

  test("a message sent as a sub-agent ends waits for the CLI's own turn about it", async () => {
    const left = await kept("background_agent_report_then_turn");
    const { adapter, live, startups, workspaceDir } = left;
    await backgroundTasksReach(live, 0);
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of next.value.events) {
      events.push(event);
    }
    await next.value.dispose();
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    expect(left.controlRequests("interrupt")).toHaveLength(1);
    expect(startups()).toHaveLength(1);
  });

  test("Stop during a turn ends the sub-agent it left, which the interrupt spares", async () => {
    const harness = harnessFor("background_agent_turn_interrupted");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const events: HarnessEvent[] = [];
    let toolCalls = 0;
    for await (const event of started.value.events) {
      events.push(event);
      // The sub-agent's own call is the first, the turn's command the second.
      if (event.type === "tool.started" && ++toolCalls === 2) {
        await started.value.interrupt();
      }
    }
    expect(terminal(events)).toMatchObject({ type: "turn.interrupted" });
    expect(await started.value.release()).toBeNull();
    expect(stopped(harness)).toEqual(["task-agent"]);
  });

  test("a task of a kind that is not kept is stopped when a kept sub-agent starts one", async () => {
    const left = await kept("background_agent_starts_other");
    await settledWithin(left.live.ended, {
      description: "the process to end once its tasks did",
      timeoutMs: 10_000,
    });
    expect(stopped(left)).toEqual(["task-other"]);
    expectNotKept(1);
  });

  test("a task of a kind that is not kept is stopped at the turn's end and a turn the CLI opens itself is interrupted", async () => {
    const { turn, controlRequests } = await completedTurn(
      "background_own_turn",
    );
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    expect(controlRequests("stop_task").map(({ request }) => request)).toEqual([
      { subtype: "stop_task", task_id: "task-other" },
    ]);
    expect(live.backgroundTasks).toBe(3);
    // The CLI lists one command fewer only once it was interrupted.
    await backgroundTasksReach(live, 2);
    expect(controlRequests("interrupt")).toHaveLength(1);
    await live.end();
    expect(controlRequests("stop_task").map(({ request }) => request)).toEqual([
      { subtype: "stop_task", task_id: "task-other" },
      { subtype: "stop_task", task_id: "task-serve" },
      { subtype: "stop_task", task_id: "task-agent" },
    ]);
    expectNotKept(1);
  });

  test("the next turn waits for a turn the CLI opened itself to end, so its result is not the next turn's", async () => {
    const { adapter, workspaceDir, turn } = await completedTurn(
      "background_own_turn_late",
    );
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    // The own turn was interrupted and has not ended yet.
    await backgroundTasksReach(live, 1);
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of next.value.events) {
      events.push(event);
    }
    expect(events.filter(({ type }) => type === "turn.failed")).toEqual([]);
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "text.completed" }),
    );
    await next.value.dispose();
  });

  test("a task of another kind that cannot be stopped keeps nothing: the process and its work end", async () => {
    const { turn, logPath } = await completedTurn(
      "background_other_unstoppable",
    );
    expect(await turn.release()).toBeNull();
    expect(readFileSync(logPath, "utf-8")).toContain(
      JSON.stringify({ stoppedTask: "task-serve" }),
    );
    expectNotKept(1);
  });

  test("a turn the CLI opens while another task stops is interrupted, and the next turn waits for it", async () => {
    const { adapter, workspaceDir, turn } = await completedTurn(
      "background_own_turn_while_stopping",
    );
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const events: HarnessEvent[] = [];
    for await (const event of next.value.events) {
      events.push(event);
    }
    expect(events.filter(({ type }) => type === "turn.failed")).toEqual([]);
    expect(terminal(events)).toMatchObject({ type: "turn.completed" });
    await next.value.dispose();
    expectNotKept(1);
  });

  test("a kept process ends by itself once its last background command exits", async () => {
    const { turn } = await completedTurn("background_command_exits");
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    const counts: number[] = [];
    live.watch((count) => {
      counts.push(count);
    });
    await live.ended;
    expect(counts).toEqual([0]);
  });

  test("disposing a turn that kept its process ends its background work", async () => {
    const { turn, logPath } = await completedTurn("background_command_kept");
    await turn.dispose();
    expect(readFileSync(logPath, "utf-8")).toContain(
      JSON.stringify({ stoppedTask: "task-serve" }),
    );
  });
});
