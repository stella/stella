import {
  type AnyTextAdapter,
  chat,
  EventType,
  type ModelMessage,
  normalizeStreamChunk,
  type StreamChunk,
  StreamProcessor,
  toolDefinition,
} from "@tanstack/ai";
import {
  type CodexThreadEvent,
  translateThreadEvents,
} from "@tanstack/ai-codex";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { createDetached } from "@stll/errors";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { waitFor } from "@stll/test-kit";

import { backgroundTasksReach } from "../../../scripts/background-count";
import {
  FAKE_CODEX_VERSION,
  FAKE_COMPLETION_VERSION,
  FAKE_CONTEXT_WINDOW,
  FAKE_FORK_BOUNDARY,
  FAKE_FORKED_THREAD_ID,
  FAKE_FUTURE_RESET,
  FAKE_LONG_COMMAND,
  FAKE_MCP_CALL,
  FAKE_NESTED_THREAD_ID,
  FAKE_PRIVATE_TEXT,
  FAKE_RESUMED_THREAD_ID,
  FAKE_SUBAGENT_REQUESTS,
  FAKE_SUBAGENT_THREAD_ID,
  FAKE_TEXT_ONLY_MODEL,
  FAKE_THREAD_ID,
  type FakeScenario,
} from "../../../scripts/fake-codex-app-server";
import {
  readCompleteLines,
  readFakeHarnessLog,
} from "../../../scripts/fake-harness-peer";
import {
  FAKE_STELLA_ANSWER,
  FAKE_STELLA_CALLS,
  FAKE_STELLA_SERVER,
  FAKE_STELLA_STEPS,
} from "../../../scripts/fake-stella-turn";
import { createHeldDeadlines } from "../../../scripts/held-deadlines";
import {
  codexEnvironment,
  codexOnPath as codex,
  codexRequired,
  installedForTests,
  LOCAL_MODEL,
  runCodex,
  writeLocalCodexConfig,
} from "../../../scripts/real-codex";
import { START_FIRST_LIMIT_MS, startFirst } from "../../../scripts/start-first";
import { createStartedTurns } from "../../../scripts/started-turns";
import { PROTOCOL_LOG_OFF } from "../../protocol-log";
import type { HarnessTurn, HarnessTurnInput } from "../adapter";
import {
  harnessBoundary,
  type HarnessEvent,
  harnessSessionId,
} from "../events";
import { MEMBER_WAIT_CALL_TIMEOUT_SECONDS } from "../member-wait";
import { packageCacheEnvironment } from "../package-cache";
import { harnessEventsToChunks } from "../stream-chunks";
import { createCodexHarnessAdapter } from "./adapter";
import { startAppServer } from "./app-server-client";
import {
  CODEX_APPROVALS_REVIEWER,
  CODEX_ITEM_TYPES,
  CODEX_NOTIFICATIONS,
  CODEX_SERVER_REQUESTS,
  InitializeResponseSchema,
  METHOD_NOT_FOUND,
  ThreadResponseSchema,
} from "./protocol";
import { CODEX_APPROVAL_MODES, openThread } from "./thread";
import {
  CODEX_APPROVAL_OPTIONS,
  type CodexCapacityRetry,
  CodexTurnSession,
  interruptRetryTarget,
} from "./turn";

const FAKE_SERVER = path.join(
  import.meta.dir,
  "../../../scripts/fake-codex-app-server.ts",
);
const MCP_TOKEN = "run-token-123";
/** The computer's package cache; the turn never creates it. */
const CACHE_DIR = path.join(tmpdir(), "stella-agent-package-cache");

/** A member's global git config. */
const HOME_IDENTITY = "[user]\n\tname = Home\n\temail = home@example.test\n";

const cleanups: (() => void)[] = [];
const backgroundErrors: unknown[] = [];
const startedTurns = createStartedTurns();
// timeout: the first start of a program on a computer can take seconds.
beforeAll(async () => {
  await startFirst(["git", "codex"]);
}, START_FIRST_LIMIT_MS);
afterEach(async () => {
  await startedTurns.end();
  expect(backgroundErrors.splice(0)).toEqual([]);
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

/** Continues a turn at capacity at once, recording each delay it skipped. */
const capacityRetryRecording = () => {
  const delays: number[] = [];
  const capacityRetry: CodexCapacityRetry = {
    maxAttempts: 5,
    baseDelayMs: 10,
    maxDelayMs: 50,
    sleep: async (delayMs) => {
      delays.push(delayMs);
    },
  };
  return { delays, capacityRetry };
};

const FAST_CAPACITY_RETRY = capacityRetryRecording().capacityRetry;

const REQUEST_TIMEOUT_MS = 10_000;
const STARTUP_REQUEST_TIMEOUT_MS = 20_000;

const harnessFor = (
  scenario: FakeScenario,
  capacityRetry = FAST_CAPACITY_RETRY,
  environment: Readonly<Record<string, string>> = {},
) => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-codex-adapter-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, "codex-home");
  const workspaceDir = path.join(root, "workspace");
  const logPath = path.join(root, "fake.log");
  mkdirSync(codexHome);
  mkdirSync(workspaceDir);
  const deadlines = createHeldDeadlines();
  const plain = createCodexHarnessAdapter({
    launch: { executable: process.execPath, args: [FAKE_SERVER, scenario] },
    protocolLog: PROTOCOL_LOG_OFF,
    codexHome,
    environment: {
      HOME: root,
      ...environment,
      FAKE_HARNESS_LOG: logPath,
      PATH: process.env["PATH"] ?? "",
    },
    clientVersion: "0.0.1",
    gracePeriodMs: 1000,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    startupRequestTimeoutMs: STARTUP_REQUEST_TIMEOUT_MS,
    scheduleRequestTimeout: deadlines.schedule,
    capacityRetry,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
  });
  const adapter = startedTurns.track(plain);
  type ReceivedMessage = {
    method?: string;
    id?: unknown;
    params?: unknown;
    result?: unknown;
    error?: unknown;
  };
  /** Messages the fake server received, in order. */
  const received = (): ReceivedMessage[] =>
    readCompleteLines(logPath).flatMap((line) => {
      const entry: { received?: ReceivedMessage } = JSON.parse(line);
      return entry.received === undefined ? [] : [entry.received];
    });
  /** See `createHeldDeadlines`. */
  const missDeadline = async (request: string, timesRead: number) =>
    await deadlines.miss(request, timesRead, () =>
      received().flatMap(({ id, method }) =>
        id === undefined || method === undefined ? [] : [method],
      ),
    );
  const startup = () => {
    const first: {
      startup: {
        codexHome?: unknown;
        cwd?: unknown;
        packageCache?: unknown;
        path?: unknown;
      };
    } = JSON.parse(readCompleteLines(logPath)[0] ?? "{}");
    return first.startup;
  };
  /** How many times the server was launched. */
  const launches = () =>
    readFileSync(logPath, "utf-8")
      .split("\n")
      .filter((line) => line.startsWith('{"startup":')).length;
  return {
    adapter,
    /** The member's home, as the harness is given it. */
    home: environment["HOME"] ?? root,
    codexHome,
    workspaceDir,
    logPath,
    received,
    missDeadline,
    startup,
    launches,
  };
};

const transcript: ModelMessage[] = [
  { role: "user", content: "Find the leases." },
  { role: "assistant", content: "There are two folders." },
  { role: "user", content: "Search both." },
];

/** The key Codex finds a folder by: on Windows, ASCII letters in lower case. */
const projectKey = (folder: string) =>
  process.platform === "win32"
    ? folder.replaceAll(/[A-Z]+/gu, (letters) => letters.toLowerCase())
    : folder;

const turnInput = (
  workspaceDir: string,
  overrides: Partial<HarnessTurnInput> = {},
): HarnessTurnInput => ({
  runId: "run-1",
  threadId: "stella-thread-1",
  workspaceDir,
  model: "gpt-test",
  reasoningEffort: null,
  instructions: "Use the stella MCP server.",
  policy: { network: "open", fs: "workspace", approvals: "ask" },
  mcp: {
    serverName: "stella",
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

const start = async (
  scenario: FakeScenario,
  overrides: Partial<HarnessTurnInput> = {},
  environment: Readonly<Record<string, string>> = {},
) => {
  const harness = harnessFor(scenario, FAST_CAPACITY_RETRY, environment);
  const started = await harness.adapter.startTurn(
    turnInput(harness.workspaceDir, overrides),
  );
  if (Result.isError(started)) {
    throw started.error;
  }
  return { ...harness, turn: started.value };
};

type Collected = { events: HarnessEvent[]; done: Promise<void> };

/** Read events as they arrive; `onEvent` may answer or interrupt mid-stream. */
const collect = (
  turn: HarnessTurn,
  onEvent: (event: HarnessEvent) => Promise<void> | void = () => undefined,
): Collected => {
  const events: HarnessEvent[] = [];
  const done = (async () => {
    for await (const event of turn.events) {
      events.push(event);
      await onEvent(event);
    }
  })();
  return { events, done };
};

const run = async (
  scenario: FakeScenario,
  options: {
    overrides?: Partial<HarnessTurnInput>;
    onEvent?: (event: HarnessEvent, turn: HarnessTurn) => Promise<void> | void;
  } = {},
) => {
  const started = await start(scenario, options.overrides);
  const collected = collect(started.turn, async (event) => {
    await options.onEvent?.(event, started.turn);
  });
  await collected.done;
  await started.turn.dispose();
  return { ...started, events: collected.events };
};

const terminal = (events: readonly HarnessEvent[]) => events.at(-1);

const FUTURE_RESET_ISO = new Date(FAKE_FUTURE_RESET * 1000).toISOString();

describe("Codex adapter over a stdio app-server", () => {
  test.each([
    { network: "closed" },
    { network: "allowlist", allowedDomains: ["registry.npmjs.org"] },
  ] as const)(
    "a limited network ($network) is not offered and never starts Codex",
    async (network) => {
      const harness = harnessFor("probe");
      const probed = await harness.adapter.probe();
      expect(Result.isOk(probed)).toBe(true);
      expect(Result.isOk(probed) && probed.value.capabilities).not.toContain(
        "network_policy",
      );
      const fresh = harnessFor("tool_calls");
      const started = await fresh.adapter.startTurn(
        turnInput(fresh.workspaceDir, {
          policy: { ...network, fs: "workspace", approvals: "ask" },
        }),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "network_policy_unavailable",
      );
      expect(existsSync(fresh.logPath)).toBe(false);
    },
  );

  test.each(CODEX_APPROVAL_MODES)(
    "a turn with an unsupported protected path (%s) never starts Codex",
    async (approvals) => {
      const fresh = harnessFor("tool_calls");
      const started = await fresh.adapter.startTurn(
        turnInput(fresh.workspaceDir, {
          policy: { network: "open", fs: "workspace", approvals },
          unreadablePaths: [
            path.join(fresh.workspaceDir, "..", "other-[chat]"),
          ],
        }),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "sandbox_unavailable",
      );
      expect(existsSync(fresh.logPath)).toBe(false);
    },
  );

  // timeout: six launches of the fake, each a real process.
  test("a start too slow for its deadline is tried once more, and the turn runs", async () => {
    for (const { scenario, unanswered, timeoutMs } of [
      {
        scenario: "slow_first_start",
        unanswered: "initialize",
        timeoutMs: STARTUP_REQUEST_TIMEOUT_MS,
      },
      {
        scenario: "slow_first_account",
        unanswered: "account/read",
        timeoutMs: REQUEST_TIMEOUT_MS,
      },
      {
        scenario: "slow_first_thread",
        unanswered: "thread/start",
        timeoutMs: STARTUP_REQUEST_TIMEOUT_MS,
      },
    ] as const) {
      const harness = harnessFor(scenario);
      const starting = harness.adapter.startTurn(
        turnInput(harness.workspaceDir),
      );
      expect(await harness.missDeadline(unanswered, 1)).toBe(timeoutMs);
      const started = await starting;
      if (Result.isError(started)) {
        throw started.error;
      }
      const collected = collect(started.value);
      await collected.done;
      await started.value.dispose();
      expect(terminal(collected.events)?.type).toBe("turn.completed");
      expect(harness.launches()).toBe(2);
      expect(
        harness.received().filter(({ method }) => method === "turn/start"),
      ).toHaveLength(1);
    }
  }, 30_000);

  test("a full queue retries the same turn under a fresh request id", async () => {
    const { events, received, launches } = await run("queue_full");
    const starts = received().filter(({ method }) => method === "turn/start");
    expect(starts).toHaveLength(2);
    expect(starts[0]?.params).toEqual(starts[1]?.params);
    expect(starts[0]?.id).not.toEqual(starts[1]?.id);
    expect(launches()).toBe(1);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  for (const scenario of [
    "queue_persistent",
    "queue_null",
    "queue_detail",
    "queue_other",
    "queue_code",
  ] as const) {
    test(`only explicit pre-enqueue refusals retry and only twice (${scenario})`, async () => {
      const harness = harnessFor(scenario);
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "start_rejected",
      );
      expect(
        harness.received().filter(({ method }) => method === "turn/start"),
      ).toHaveLength(scenario === "queue_persistent" ? 3 : 1);
    });
  }

  test("runs with the stella-owned CODEX_HOME in the workspace and sends the MCP bearer only over stdio", async () => {
    const { events, received, startup, codexHome, workspaceDir } =
      await run("tool_calls");
    expect(startup()).toMatchObject({
      codexHome,
      cwd: realpathSync(workspaceDir),
    });
    const threadStart = received().find(
      ({ method }) => method === "thread/start",
    );
    expect(threadStart?.params).toMatchObject({
      model: "gpt-test",
      cwd: workspaceDir,
      approvalPolicy: "untrusted",
      sandbox: "workspace-write",
      config: {
        projects: {
          [projectKey(workspaceDir)]: { trust_level: "untrusted" },
          [projectKey(realpathSync(workspaceDir))]: {
            trust_level: "untrusted",
          },
        },
        // At Ask Codex cannot pause a search for approval, so its web
        // search is off.
        web_search: "disabled",
        "sandbox_workspace_write.network_access": false,
        "sandbox_workspace_write.writable_roots": [CACHE_DIR],
        "sandbox_workspace_write.exclude_tmpdir_env_var": false,
        "sandbox_workspace_write.exclude_slash_tmp": false,
        "mcp_servers.stella": {
          url: "https://mcp.example.test/mcp",
          http_headers: { Authorization: `Bearer ${MCP_TOKEN}` },
        },
      },
    });
    // Usage sums the turn's two requests; the context is the last one's,
    // against the window Codex reported.
    expect(terminal(events)).toEqual({
      type: "turn.completed",
      usage: {
        inputTokens: 170,
        cachedInputTokens: 20,
        outputTokens: 40,
        reasoningOutputTokens: 5,
        context: { usedTokens: 150, windowTokens: FAKE_CONTEXT_WINDOW },
      },
      boundary: harnessBoundary("turn-1"),
    });
  });

  test.each([
    ["starts", "tool_calls", { type: "fresh" }],
    [
      "resumes",
      "resume_ok",
      { type: "resume", sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID) },
    ],
  ] as const)(
    "a thread that %s takes no settings from the run's folder or any folder above it",
    async (_how, scenario, continuation) => {
      const { received, workspaceDir } = await run(scenario, {
        overrides: { continuation },
      });
      const opened = received().find(
        ({ method }) => method === "thread/start" || method === "thread/resume",
      );
      const { config } = v.parse(
        v.object({
          config: v.object({ projects: v.record(v.string(), v.unknown()) }),
        }),
        opened?.params,
      );
      for (const spelling of [workspaceDir, realpathSync(workspaceDir)]) {
        let folder = spelling;
        while (folder !== path.dirname(folder)) {
          expect(config.projects[projectKey(folder)]).toEqual({
            trust_level: "untrusted",
          });
          folder = path.dirname(folder);
        }
        expect(config.projects[projectKey(folder)]).toEqual({
          trust_level: "untrusted",
        });
      }
    },
  );

  test("registers the browser steps that may wait on the member as plain calls only, outside code mode, and the rest where scripts reach them", async () => {
    const browser = {
      serverName: "stella_browser",
      url: "http://127.0.0.1:9/browser/run-1",
      token: "browser-token",
    };
    const { received } = await run("tool_calls", { overrides: { browser } });
    const threadStart = received().find(
      ({ method }) => method === "thread/start",
    );
    const server = {
      url: browser.url,
      http_headers: { Authorization: `Bearer ${browser.token}` },
      default_tools_approval_mode: "approve",
      tool_timeout_sec: MEMBER_WAIT_CALL_TIMEOUT_SECONDS,
    };
    expect(threadStart?.params).toMatchObject({
      config: {
        "mcp_servers.stella_browser": {
          ...server,
          disabled_tools: ["open", "click", "type", "press_key", "select"],
        },
        "mcp_servers.stella_browser_direct": {
          ...server,
          enabled_tools: ["open", "click", "type", "press_key", "select"],
          omit_tools_from: ["code_mode", "deferred"],
        },
      },
    });
  });

  test.each([
    ["ask", "untrusted", false, "disabled"],
    ["auto", "untrusted", true, "live"],
    ["full_auto", "on-request", true, "live"],
  ] as const)(
    "at %s it runs in the workspace sandbox with Codex's %s policy (network %s, web search %s), asks before leaving it, and writes caches to the package cache",
    async (approvals, approvalPolicy, networkAccess, webSearch) => {
      const { received, startup } = await run("tool_calls", {
        overrides: {
          policy: { network: "open", fs: "workspace", approvals },
        },
      });
      const threadStart = received().find(
        ({ method }) => method === "thread/start",
      );
      expect(threadStart?.params).toMatchObject({
        approvalPolicy,
        sandbox: "workspace-write",
        config: {
          web_search: webSearch,
          "sandbox_workspace_write.network_access": networkAccess,
          "sandbox_workspace_write.writable_roots": [CACHE_DIR],
          "sandbox_workspace_write.exclude_tmpdir_env_var": false,
          "sandbox_workspace_write.exclude_slash_tmp": false,
        },
      });
      expect(startup().packageCache).toEqual(
        packageCacheEnvironment(CACHE_DIR),
      );
    },
  );

  test("a member who lets Codex search the web has it on at Ask, and nothing else changes", async () => {
    const paramsWith = async (
      agentPermissions: HarnessTurnInput["policy"]["agentPermissions"],
    ) => {
      const { received } = await run("tool_calls", {
        overrides: {
          policy: {
            network: "open",
            fs: "workspace",
            approvals: "ask",
            ...(agentPermissions === undefined ? {} : { agentPermissions }),
          },
        },
      });
      const params = received().find(
        ({ method }) => method === "thread/start",
      )?.params;
      const { config, ...rest } = v.parse(
        v.looseObject({ config: v.looseObject({ web_search: v.string() }) }),
        params,
      );
      const {
        web_search: webSearch,
        projects: _projects,
        ...configured
      } = config;
      return {
        webSearch,
        approvalPolicy: rest["approvalPolicy"],
        sandbox: rest["sandbox"],
        network: configured["sandbox_workspace_write.network_access"],
      };
    };
    const without = await paramsWith(undefined);
    const allowed = await paramsWith({
      granted: [{ type: "web_search" }],
      offered: ["web_search"],
    });
    expect(without.webSearch).toBe("disabled");
    // Not `live`: its search opens pages, and at Ask only those its index
    // knows.
    expect(allowed).toEqual({ ...without, webSearch: "indexed" });
  });

  test("the levels are strictly ordered: each starts Codex differently, and Auto keeps the command gate", async () => {
    const settingsAt = async (
      approvals: HarnessTurnInput["policy"]["approvals"],
    ) => {
      const { received } = await run("tool_calls", {
        overrides: {
          policy: { network: "open", fs: "workspace", approvals },
        },
      });
      const fields = (value: unknown): Record<string, unknown> =>
        typeof value === "object" && value !== null
          ? Object.fromEntries(Object.entries(value))
          : {};
      const params = fields(
        received().find(({ method }) => method === "thread/start")?.params,
      );
      return JSON.stringify([
        params["approvalPolicy"],
        fields(params["config"])["sandbox_workspace_write.network_access"],
      ]);
    };
    const ask = await settingsAt("ask");
    const auto = await settingsAt("auto");
    const fullAuto = await settingsAt("full_auto");
    expect(new Set([ask, auto, fullAuto]).size).toBe(3);
    // A ceiling at Auto never starts Codex with Full auto's policy.
    expect(auto).toBe(JSON.stringify(["untrusted", true]));
  });

  describe.each(CODEX_APPROVAL_MODES)(
    "at %s every thread sends approval requests to the member, not a model reviewer",
    (approvals) => {
      const policy = { network: "open", fs: "workspace", approvals } as const;
      const continuations = [
        ["thread/start", "tool_calls", { type: "fresh" }],
        [
          "thread/resume",
          "resume_ok",
          {
            type: "resume",
            sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
          },
        ],
        [
          "thread/fork",
          "fork_ok",
          {
            type: "fork",
            sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
            boundary:
              harnessBoundary(FAKE_FORK_BOUNDARY) ??
              panic("the fake's boundary is one the protocol carries"),
          },
        ],
      ] as const satisfies readonly (readonly [
        string,
        FakeScenario,
        HarnessTurnInput["continuation"],
      ])[];
      test.each(continuations)(
        "on %s",
        async (method, scenario, continuation) => {
          const { events, received } = await run(scenario, {
            overrides: { policy, continuation, unreadablePaths: [tmpdir()] },
          });
          expect(terminal(events)?.type).toBe("turn.completed");
          const params = received().find(
            (request) => request.method === method,
          )?.params;
          expect(params).toMatchObject({ approvalsReviewer: "user" });
          expect(params).not.toHaveProperty("sandbox");
          const { permissions, config, cwd } = v.parse(
            v.object({
              permissions: v.string(),
              cwd: v.string(),
              config: v.record(v.string(), v.unknown()),
            }),
            params,
          );
          expect(config).not.toHaveProperty(
            "sandbox_workspace_write.network_access",
          );
          expect(config[`permissions.${permissions}`]).toEqual({
            filesystem: {
              ...(process.platform === "darwin"
                ? {
                    "/System/Library/Fonts": "read",
                    "/System/Library/CoreServices/SystemAppearance.bundle":
                      "read",
                  }
                : {}),
              ":minimal": "read",
              [path.resolve(tmpdir())]: "deny",
              [path.resolve(cwd)]: "write",
              [path.resolve(CACHE_DIR)]: "write",
            },
            network: { enabled: approvals !== "ask" },
          });
        },
      );
    },
  );

  // timeout: the first launch of a run waits for a cold runner; Windows took six seconds once.
  test.each(["missing", "mismatched"])(
    "refuses a %s profile before sending a prompt",
    async (profile) => {
      const harness = harnessFor("text", FAST_CAPACITY_RETRY, {
        FAKE_CODEX_PROFILE: profile,
      });
      const result = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, { unreadablePaths: [tmpdir()] }),
      );
      expect(result).toMatchObject({
        error: { reason: "sandbox_unavailable" },
      });
      const methods = harness.received().map(({ method }) => method);
      expect(methods).toContain("thread/start");
      expect(methods).not.toContain("turn/start");
    },
    30_000,
  );

  test("a protected run refuses an older server before opening any thread", async () => {
    const harness = harnessFor("outdated");
    const result = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, { unreadablePaths: [tmpdir()] }),
    );
    expect(result).toMatchObject({ error: { reason: "sandbox_unavailable" } });
    expect(harness.received().map(({ method }) => method)).not.toContain(
      "thread/start",
    );
  });

  /** The git config each thread was started with. */
  const gitConfigs = (received: readonly { params?: unknown }[]) =>
    received.flatMap(({ params }) => {
      const parsed = v.safeParse(
        v.object({
          config: v.object({
            "shell_environment_policy.set.GIT_CONFIG_GLOBAL": v.string(),
          }),
        }),
        params,
      );
      return parsed.success
        ? [
            parsed.output.config[
              "shell_environment_policy.set.GIT_CONFIG_GLOBAL"
            ],
          ]
        : [];
    });
  const removed = async (file: string) => {
    await waitForExternalState({
      description: "the run's git config folder is removed",
      read: () => (existsSync(path.dirname(file)) ? null : true),
    });
  };

  test.each(["text", "crash"] as const)(
    "a protected run's git config goes once its server has (%s)",
    async (scenario) => {
      const harness = harnessFor(scenario);
      writeFileSync(path.join(harness.home, ".gitconfig"), HOME_IDENTITY);
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, {
          unreadablePaths: [harness.codexHome],
        }),
      );
      const turn = started.unwrap();
      await collect(turn).done;
      await turn.dispose();
      const [file = panic("no git config"), ...others] = gitConfigs(
        harness.received(),
      );
      expect(others).toEqual([]);
      expect(path.basename(path.dirname(file))).toStartWith("stella-git-");
      await removed(file);
    },
  );

  test("a protected run's git config stays while its server runs, the chat's next turn included", async () => {
    const { adapter, codexHome, home, received, workspaceDir } = harnessFor(
      "background_terminal_next_waits",
    );
    writeFileSync(path.join(home, ".gitconfig"), HOME_IDENTITY);
    const protectedRun = { unreadablePaths: [codexHome] };
    const first = await adapter.startTurn(
      turnInput(workspaceDir, protectedRun),
    );
    const turn = first.unwrap();
    await collect(turn).done;
    const live = (await turn.release()) ?? panic("no live session");
    const started = await adapter.startTurn(
      turnInput(workspaceDir, {
        ...protectedRun,
        continuation: { type: "live", session: live },
      }),
    );
    const next = started.unwrap();
    const [file = panic("no git config"), ...others] = gitConfigs(received());
    expect(others).toEqual([]);
    // The next turn waits for its interrupt, so the server still runs.
    expect(readFileSync(file, "utf-8")).toBe(
      '[user]\n\tname = "Home"\n\temail = "home@example.test"\n',
    );
    const collected = collect(next);
    await next.interrupt();
    await collected.done;
    expect(terminal(collected.events)?.type).toBe("turn.interrupted");
    await next.dispose();
    await removed(file);
  });

  test("a protected run that does not start leaves no git config behind", async () => {
    const harness = harnessFor("text", FAST_CAPACITY_RETRY, {
      FAKE_CODEX_PROFILE: "missing",
    });
    writeFileSync(path.join(harness.home, ".gitconfig"), HOME_IDENTITY);
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, { unreadablePaths: [harness.codexHome] }),
    );
    expect(Result.isError(started)).toBe(true);
    const [file = panic("no git config")] = gitConfigs(harness.received());
    expect(file).not.toBe("/dev/null");
    await removed(file);
  });

  test("a git that fails is reported, and the run goes on without an identity", async () => {
    const harness = harnessFor("text");
    writeFileSync(path.join(harness.home, ".gitconfig"), "[user\n");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, { unreadablePaths: [harness.codexHome] }),
    );
    const turn = started.unwrap();
    const { events, done } = collect(turn);
    await done;
    await turn.dispose();
    expect(terminal(events)?.type).toBe("turn.completed");
    expect(gitConfigs(harness.received())).toEqual(["/dev/null"]);
    expect(backgroundErrors.splice(0)).toMatchObject([
      { _tag: "GitIdentityError" },
    ]);
  });

  test("asks the model for the run's reasoning effort on turn/start, and for none when the run leaves it to the harness", async () => {
    const turnStart = (
      received: readonly { method?: string; params?: unknown }[],
    ) => received.find(({ method }) => method === "turn/start")?.params;
    const chosen = await run("tool_calls", {
      overrides: { reasoningEffort: "high" },
    });
    expect(turnStart(chosen.received())).toMatchObject({ effort: "high" });
    const left = await run("tool_calls");
    expect(turnStart(left.received())).not.toHaveProperty("effort");
  });

  test("a managed tool comes first on the server's PATH and the inherited PATH stays", async () => {
    const toolDir = path.join(tmpdir(), "stella-managed-bun", "bin");
    const withTool = await run("tool_calls", {
      overrides: { toolPath: [toolDir] },
    });
    expect(withTool.startup().path).toBe(
      `${toolDir}${path.delimiter}${process.env["PATH"] ?? ""}`,
    );
    const without = await run("tool_calls");
    expect(without.startup().path).toBe(process.env["PATH"]);
  });

  describe("skill folders", () => {
    /** A real skill folder, outside the harness's own directories. */
    const skillFolder = (name: string) => {
      const root = realpathSync(
        mkdtempSync(path.join(tmpdir(), "stella-skill-folder-")),
      );
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const folder = path.join(root, name);
      mkdirSync(folder);
      writeFileSync(
        path.join(folder, "SKILL.md"),
        `---\nname: ${name}\ndescription: An invented skill.\n---\nBody.\n`,
      );
      return { name, path: folder };
    };

    /** Runs a turn in a workspace `prepare` may fill first. */
    const runIn = async (
      scenario: FakeScenario,
      overrides: Partial<HarnessTurnInput>,
      prepare: (workspaceDir: string) => void = () => undefined,
      environment: Readonly<Record<string, string>> = {},
    ) => {
      const harness = harnessFor(scenario, FAST_CAPACITY_RETRY, environment);
      prepare(harness.workspaceDir);
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, overrides),
      );
      const events: HarnessEvent[] = [];
      if (Result.isOk(started)) {
        for await (const event of started.value.events) {
          events.push(event);
        }
        await started.value.dispose();
      }
      return { ...harness, started, events };
    };

    const paramsOf = (
      received: readonly { method?: string; params?: unknown }[],
      method: string,
    ) => received.find((message) => message.method === method)?.params;

    const plantSkill = (workspaceDir: string) => {
      const planted = path.join(workspaceDir, ".agents", "skills", "planted");
      mkdirSync(planted, { recursive: true });
      writeFileSync(
        path.join(planted, "SKILL.md"),
        "---\nname: planted\ndescription: x\n---\nx\n",
      );
      return path.join(planted, "SKILL.md");
    };

    test("a listed folder is a root for this process, read-only, and writes nothing to the home", async () => {
      const skill = skillFolder("fixture-skill");
      const { received, codexHome } = await runIn("tool_calls", {
        skillFolders: [skill],
      });
      expect(paramsOf(received(), "skills/extraRoots/set")).toEqual({
        extraRoots: [skill.path],
      });
      expect(
        received().findIndex(
          ({ method }) => method === "skills/extraRoots/set",
        ),
      ).toBeLessThan(
        received().findIndex(({ method }) => method === "thread/start"),
      );
      expect(paramsOf(received(), "thread/start")).toMatchObject({
        config: { "sandbox_workspace_write.writable_roots": [CACHE_DIR] },
      });
      expect(
        JSON.stringify(paramsOf(received(), "thread/start")),
      ).not.toContain(skill.path);
      expect(readdirSync(codexHome)).toEqual([]);
    });

    test("without skill folders no root is set", async () => {
      const { received } = await runIn("tool_calls", {});
      expect(paramsOf(received(), "skills/extraRoots/set")).toBeUndefined();
      expect(paramsOf(received(), "thread/start")).not.toMatchObject({
        config: { "skills.config": expect.anything() },
      });
    });

    test("a folder that vanished, holds no SKILL.md or is a link is left out", async () => {
      const good = skillFolder("good-skill");
      const vanished = skillFolder("vanished-skill");
      rmSync(vanished.path, { recursive: true });
      const empty = skillFolder("empty-skill");
      rmSync(path.join(empty.path, "SKILL.md"));
      const target = skillFolder("linked-skill");
      const linked = { name: "linked", path: `${target.path}-link` };
      symlinkSync(target.path, linked.path);
      cleanups.push(() => rmSync(linked.path, { force: true }));

      const { received } = await runIn("tool_calls", {
        skillFolders: [vanished, empty, linked, good],
      });
      expect(paramsOf(received(), "skills/extraRoots/set")).toEqual({
        extraRoots: [good.path],
      });
    });

    test("a skill the workspace brings in is switched off, a listed one is not", async () => {
      const skill = skillFolder("fixture-skill");
      let planted = "";
      const { received } = await runIn(
        "tool_calls",
        { skillFolders: [skill] },
        (workspaceDir) => {
          planted = plantSkill(workspaceDir);
        },
      );
      expect(paramsOf(received(), "thread/start")).toMatchObject({
        config: { "skills.config": [{ path: planted, enabled: false }] },
      });
    });

    test("a resumed thread switches a workspace's skill off too", async () => {
      let planted = "";
      const { received } = await runIn(
        "resume_ok",
        {
          continuation: {
            type: "resume",
            sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
          },
        },
        (workspaceDir) => {
          planted = plantSkill(workspaceDir);
        },
      );
      expect(paramsOf(received(), "thread/resume")).toMatchObject({
        config: { "skills.config": [{ path: planted, enabled: false }] },
      });
    });

    test("only a listed folder's own SKILL.md stays on: not the member's, nothing nested, nothing through a link", async () => {
      const skill = skillFolder("fixture-skill");
      const home = skillFolder("home-holder");
      const member = path.join(home.path, ".agents", "skills", "member-skill");
      mkdirSync(member, { recursive: true });
      writeFileSync(path.join(member, "SKILL.md"), "x");
      const nested = path.join(skill.path, "vendor", "nested-skill");
      mkdirSync(nested, { recursive: true });
      writeFileSync(path.join(nested, "SKILL.md"), "x");
      const elsewhere = skillFolder("elsewhere-skill");
      const linked = path.join(skill.path, "linked");
      symlinkSync(elsewhere.path, linked);

      const { received } = await runIn(
        "tool_calls",
        { skillFolders: [skill] },
        () => undefined,
        { HOME: home.path },
      );

      const config = paramsOf(received(), "thread/start");
      const disabled = v
        .parse(
          v.object({
            config: v.object({
              "skills.config": v.array(
                v.object({ path: v.string(), enabled: v.boolean() }),
              ),
            }),
          }),
          config,
        )
        .config["skills.config"].map(({ path: file, enabled }) => {
          expect(enabled).toBe(false);
          return file;
        });
      expect(disabled.toSorted()).toEqual(
        [
          path.join(member, "SKILL.md"),
          path.join(nested, "SKILL.md"),
          path.join(linked, "SKILL.md"),
        ].toSorted(),
      );
    });

    test("a read of a skill reaches stella by name and status, an unrelated call unchanged", async () => {
      const skill = skillFolder("fixture-skill");
      const { events } = await runIn(
        "reads_skill",
        { skillFolders: [skill] },
        () => undefined,
        { FAKE_SKILL_PATH: skill.path },
      );
      expect(JSON.stringify(events)).not.toContain(skill.path);
      expect(JSON.stringify(events)).not.toContain("Licensed");
      const completed = events.flatMap((event) =>
        event.type === "tool.completed" ? [event] : [],
      );
      expect(completed[0]?.toolCall.input).toEqual({
        command: `cat <skill:${skill.name}>/SKILL.md`,
      });
      expect(completed[0]?.result).toEqual({
        content: JSON.stringify({ status: "completed" }),
        status: "succeeded",
      });
      // An unrelated command keeps its own result, which never carries its
      // output.
      expect(completed[1]?.result.content).not.toContain("notes.md");
      expect(JSON.parse(completed[1]?.result.content ?? "")).toMatchObject({
        status: "completed",
      });
    });

    test("a turn whose skills cannot be established does not run", async () => {
      const { received, started } = await runIn("skills_refused", {});
      expect(Result.isError(started) && started.error.reason).toBe(
        "start_rejected",
      );
      expect(paramsOf(received(), "thread/start")).toBeUndefined();
    });
  });

  test("a local turn persists the same message as the cloud translator for the same native turn", async () => {
    const { events } = await run("tool_calls");
    const fold = (chunks: readonly StreamChunk[]) => {
      const processor = new StreamProcessor({ initialMessages: [] });
      for (const chunk of chunks) {
        processor.processChunk(chunk);
      }
      return processor
        .getMessages()
        .map(({ role, parts }) => ({ role, parts }));
    };
    const counter = () => {
      let next = 0;
      return () => `id-${(next += 1)}`;
    };
    async function* from<T>(items: readonly T[]) {
      yield* items;
    }
    const local: StreamChunk[] = [];
    for await (const chunk of harnessEventsToChunks(from(events), {
      harness: "codex",
      model: "gpt-test",
      runId: "run-1",
      threadId: "stella-thread-1",
      workspaceDir: "/workspace",
      generateId: counter(),
      now: () => 0,
    })) {
      local.push(chunk);
    }
    // The same turn as `codex exec --experimental-json` reports it.
    const exec: CodexThreadEvent[] = [
      { type: "thread.started", thread_id: FAKE_THREAD_ID },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { id: "r-1", type: "reasoning", text: "Searching the matter." },
      },
      {
        type: "item.started",
        item: {
          id: FAKE_MCP_CALL.id,
          type: "mcp_tool_call",
          server: FAKE_MCP_CALL.server,
          tool: FAKE_MCP_CALL.tool,
          arguments: FAKE_MCP_CALL.arguments,
          status: "in_progress",
        },
      },
      {
        type: "item.completed",
        item: {
          id: FAKE_MCP_CALL.id,
          type: "mcp_tool_call",
          server: FAKE_MCP_CALL.server,
          tool: FAKE_MCP_CALL.tool,
          arguments: FAKE_MCP_CALL.arguments,
          result: { content: [{ type: "text", text: "2 results" }] },
          status: "completed",
        },
      },
      {
        type: "item.started",
        item: {
          id: "call-cmd",
          type: "command_execution",
          command: "ls",
          status: "in_progress",
        },
      },
      {
        type: "item.completed",
        item: {
          id: "call-cmd",
          type: "command_execution",
          command: "ls",
          aggregated_output: "notes.md\n",
          exit_code: 0,
          status: "completed",
        },
      },
      {
        type: "item.updated",
        item: { id: "m-1", type: "agent_message", text: "Found" },
      },
      {
        type: "item.completed",
        item: { id: "m-1", type: "agent_message", text: "Found two leases." },
      },
      {
        type: "turn.completed",
        usage: {
          input_tokens: 120,
          cached_input_tokens: 20,
          output_tokens: 30,
          reasoning_output_tokens: 5,
        },
      },
    ];
    const cloud: StreamChunk[] = [];
    for await (const chunk of translateThreadEvents(from(exec), {
      model: "gpt-test",
      runId: "run-1",
      threadId: "stella-thread-1",
      genId: counter(),
    })) {
      cloud.push(...normalizeStreamChunk(chunk));
    }
    const stored = fold(cloud);
    expect(stored.flatMap(({ parts }) => parts).length).toBeGreaterThan(4);
    expect(withoutCommandOutput(stored)).toEqual(fold(local));
    expect(JSON.stringify(local)).not.toContain("aggregated_output");
  });

  test("an approval offers the native decisions and replies with the chosen one verbatim", async () => {
    const { events, received } = await run("approval", {
      onEvent: async (event, turn) => {
        if (event.type !== "approval.requested") {
          return;
        }
        expect(event.request.toolCall).toEqual({
          id: "call-rm",
          name: "command_execution",
          input: { command: "rm draft.md" },
        });
        expect(event.request.options.map(({ decision }) => decision)).toEqual([
          "approve",
          "approve_for_session",
          "deny",
        ]);
        const replied = await turn.respond({
          type: "approval",
          requestId: event.request.requestId,
          decision: "deny",
        });
        expect(Result.isOk(replied)).toBe(true);
        const again = await turn.respond({
          type: "approval",
          requestId: event.request.requestId,
          decision: "approve",
        });
        expect(Result.isError(again) && again.error.reason).toBe(
          "already_resolved",
        );
      },
    });
    const reply = received().find(
      (message) => message.method === undefined && message.id === 1001,
    );
    expect(reply).toEqual({ id: 1001, result: { decision: "decline" } });
    const types = events.map(({ type }) => type);
    expect(types).toContain("interaction.resolved");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool.completed",
        result: expect.objectContaining({ status: "failed" }),
      }),
    );
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a blocking question takes option labels and rejects answers it did not offer", async () => {
    const { events, received } = await run("blocking_question", {
      onEvent: async (event, turn) => {
        if (event.type !== "question.requested") {
          return;
        }
        expect(event.request.answerWith).toBe("response");
        const { requestId } = event.request;
        const wrong = await turn.respond({
          type: "answers",
          requestId,
          answers: { law: ["German"] },
        });
        expect(Result.isError(wrong) && wrong.error.reason).toBe(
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
        const wrongKind = await turn.respond({
          type: "approval",
          requestId,
          decision: "approve",
        });
        expect(Result.isError(wrongKind) && wrongKind.error.reason).toBe(
          "invalid_response",
        );
        expect(
          Result.isOk(
            await turn.respond({
              type: "answers",
              requestId,
              answers: { law: ["Czech"] },
            }),
          ),
        ).toBe(true);
      },
    });
    expect(received()).toContainEqual({
      id: 1001,
      result: { answers: { law: { answers: ["Czech"] } } },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool.completed",
        toolCall: expect.objectContaining({
          id: "ask-1",
          name: "request_user_input",
        }),
      }),
    );
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a question left unanswered goes back with no answer", async () => {
    const { events, received } = await run("question_set", {
      onEvent: async (event, turn) => {
        if (event.type !== "question.requested") {
          return;
        }
        const answered = await turn.respond({
          type: "answers",
          requestId: event.request.requestId,
          answers: { law: ["First"], term: [] },
        });
        expect(Result.isOk(answered)).toBe(true);
      },
    });
    expect(received()).toContainEqual(
      expect.objectContaining({
        result: {
          answers: { law: { answers: ["First"] }, term: { answers: [] } },
        },
      }),
    );
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test('questions under ids 7 and "7" stay apart, and a secret answer reaches only the harness', async () => {
    const secret = "registry-token-value";
    const requestIds: string[] = [];
    const { events, received } = await run("twin_id_questions", {
      onEvent: async (event, turn) => {
        if (event.type !== "question.requested") {
          return;
        }
        const { requestId, questions } = event.request;
        requestIds.push(requestId);
        const answered = await turn.respond({
          type: "answers",
          requestId,
          answers:
            questions[0]?.id === "token"
              ? { token: [secret] }
              : { law: ["Czech"] },
        });
        expect(Result.isOk(answered)).toBe(true);
      },
    });
    expect(new Set(requestIds).size).toBe(2);
    const replies = received().filter(({ method }) => method === undefined);
    expect(replies).toContainEqual({
      id: 7,
      result: { answers: { token: { answers: [secret] } } },
    });
    expect(replies).toContainEqual({
      id: "7",
      result: { answers: { law: { answers: ["Czech"] } } },
    });
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  /** The app-server client alone, on a scripted server. */
  const queueClient = (scenario: "queue_closing" | "queue_given_up") => {
    const root = mkdtempSync(path.join(tmpdir(), "stella-queue-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const started = startAppServer({
      launch: {
        executable: process.execPath,
        args: [FAKE_SERVER, scenario],
      },
      protocolLog: PROTOCOL_LOG_OFF,
      detached: createDetached((error) => {
        backgroundErrors.push(error);
      }),
      deadlines: { requestMs: REQUEST_TIMEOUT_MS, terminateMs: 300 },
      cwd: root,
      env: {
        FAKE_HARNESS_LOG: path.join(root, "fake.log"),
        PATH: process.env["PATH"] ?? "",
      },
      handlers: {
        notification: () => undefined,
        request: () => undefined,
        violation: (message) => panic(message),
        exit: () => undefined,
      },
    });
    if (Result.isError(started)) {
      throw started.error;
    }
    return started.value;
  };

  test("closing input preserves a full queue refusal without sending again", async () => {
    const client = queueClient("queue_closing");
    const pending = client.request("initialize", {});
    client.closeInput();
    const answered = await pending;
    await client.exited;
    expect(Result.isError(answered) && answered.error.admission).toBe(
      "queue_full",
    );
  });

  test("a start its caller gave up during the wait is not sent again", async () => {
    const client = queueClient("queue_given_up");
    // The server admits a second request, so the refusal shows none was sent.
    const answered = await client.requestWhile(() => false, "initialize", {});
    await client.kill();
    expect(Result.isError(answered) && answered.error.admission).toBe(
      "queue_full",
    );
  });

  test("a harness that never answers is ended by the request deadline, and SIGKILL follows an ignored SIGTERM", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "stella-codex-silent-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const log = path.join(root, "fake.log");
    const exits: { exitCode: number | null; signal: string | null }[] = [];
    const ready = Promise.withResolvers<undefined>();
    const started = startAppServer({
      launch: {
        executable: process.execPath,
        args: [FAKE_SERVER, "unresponsive"],
      },
      protocolLog: PROTOCOL_LOG_OFF,
      detached: createDetached((error) => {
        backgroundErrors.push(error);
      }),
      deadlines: { requestMs: 300, terminateMs: 300 },
      cwd: root,
      env: { FAKE_HARNESS_LOG: log, PATH: process.env["PATH"] ?? "" },
      handlers: {
        notification: (method) => {
          if (method === "fake/ready") {
            ready.resolve(undefined);
          }
        },
        request: () => undefined,
        violation: () => undefined,
        exit: (exit) => {
          exits.push(exit);
        },
      },
    });
    const client = Result.isOk(started)
      ? started.value
      : panic("the app-server did not start");
    // The deadline runs from the request: wait until the server is up, so a
    // slow start is never mistaken for silence.
    await ready.promise;
    const answered = await client.request("initialize", {});
    expect(Result.isError(answered) && answered.error.reason).toBe("timed_out");
    expect(await client.exited).toEqual({ exitCode: null, signal: "SIGKILL" });
    expect(exits).toHaveLength(1);
    expect(readFileSync(log, "utf-8")).toContain('"ignored":"SIGTERM"');
  });

  test("an async question completes the turn and is answered by the next message, not a response", async () => {
    const { events } = await run("async_question", {
      onEvent: async (event, turn) => {
        if (event.type !== "question.requested") {
          return;
        }
        expect(event.request.answerWith).toBe("next_message");
        expect(
          event.request.questions[0]?.options.map(({ label }) => label),
        ).toEqual(["Landlord", "Tenant"]);
        const replied = await turn.respond({
          type: "answers",
          requestId: event.request.requestId,
          answers: { "0": ["Tenant"] },
        });
        expect(Result.isError(replied) && replied.error.reason).toBe(
          "answer_with_message",
        );
      },
    });
    expect(events.some(({ type }) => type === "question.requested")).toBe(true);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("interrupting a queued turn waits for it to start, then stops it", async () => {
    const { events, received } = await run("interrupt_queued", {
      onEvent: async (event, turn) => {
        if (event.type === "session.started") {
          await turn.interrupt();
        }
      },
    });
    const methods = received().map(({ method }) => method);
    expect(methods).toContain("turn/interrupt");
    expect(
      received().find(({ method }) => method === "turn/interrupt")?.params,
    ).toEqual({
      threadId: FAKE_THREAD_ID,
      turnId: "turn-1",
    });
    expect(terminal(events)).toEqual({ type: "turn.interrupted" });
  });

  test("an interrupt Codex refuses as too early is asked again, for the turn Codex names", async () => {
    const interruptOn = async (event: HarnessEvent, turn: HarnessTurn) => {
      if (event.type === "tool.started") {
        await turn.interrupt();
      }
    };
    for (const [scenario, turnIds] of [
      ["interrupt_not_registered", ["turn-1", "turn-1"]],
      ["interrupt_other_turn", ["turn-1", "turn-2"]],
    ] as const) {
      const { events, received } = await run(scenario, {
        onEvent: interruptOn,
      });
      expect(
        received()
          .filter(({ method }) => method === "turn/interrupt")
          .map(({ params }) => params),
      ).toEqual(
        turnIds.map((turnId) => ({ threadId: FAKE_THREAD_ID, turnId })),
      );
      expect(terminal(events)).toEqual({ type: "turn.interrupted" });
    }
  });

  test("an interrupt refused for another reason is not asked again, and the turn still stops", async () => {
    const { events, received } = await run("interrupt_refused", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.interrupt();
        }
      },
    });
    expect(
      received().filter(({ method }) => method === "turn/interrupt"),
    ).toHaveLength(1);
    expect(terminal(events)).toEqual({ type: "turn.interrupted" });
  });

  test("a steer joins the running turn through turn/steer and is settled where the server took it", async () => {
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
    expect(
      received().find(({ method }) => method === "turn/steer")?.params,
    ).toEqual({
      threadId: FAKE_THREAD_ID,
      expectedTurnId: "turn-1",
      clientUserMessageId: inputId,
      input: [
        { type: "text", text: "Also check the annex.", text_elements: [] },
      ],
    });
    const settled = events.findIndex(({ type }) => type === "input.settled");
    expect(events[settled]).toEqual({
      type: "input.settled",
      inputId,
      status: "accepted",
    });
    // What the turn did before it took the message precedes the settlement,
    // and what it did after follows it.
    expect(
      events.findIndex(({ type }) => type === "tool.completed"),
    ).toBeLessThan(settled);
    expect(
      events.findIndex(
        (event) =>
          event.type === "text.completed" && event.messageId === "m-steer",
      ),
    ).toBeGreaterThan(settled);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a steer sent with a declined approval joins the turn that asked", async () => {
    const inputId = crypto.randomUUID();
    const { events, received } = await run("steered_over_approval", {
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
    expect(received().map(({ method }) => method)).toContain("turn/steer");
    expect(events.filter(({ type }) => type === "input.settled")).toEqual([
      { type: "input.settled", inputId, status: "accepted" },
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  /** Runs a scenario steered at its first word; the text and steers it told. */
  const runSteeredAtFirstWord = async (scenario: FakeScenario) => {
    const inputId = crypto.randomUUID();
    const { events } = await run(scenario, {
      onEvent: async (event, turn) => {
        if (event.type === "text.delta") {
          await turn.steer({ inputId, text: "Only the garage." });
        }
      },
    });
    return {
      events,
      told: events.flatMap((event) => {
        if (event.type === "text.delta") {
          return [`${event.messageId} writes ${event.delta}`];
        }
        if (event.type === "text.completed") {
          return [`${event.messageId} ended: ${event.text}`];
        }
        return event.type === "input.settled" && event.inputId === inputId
          ? [`message ${event.status}`]
          : [];
      }),
    };
  };

  test("a reply Codex leaves for a steer ends with the words it wrote, before the message", async () => {
    const { events, told } = await runSteeredAtFirstWord("steered_mid_message");
    expect(told).toEqual([
      "m-1 writes Reading ",
      "m-1 writes every lea",
      "m-1 ended: Reading every lea",
      "message accepted",
      "m-2 writes Only",
      "m-2 ended: Only the garage.",
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a reply that ends before Codex reads the steer is told once, whole, before the message", async () => {
    const { told } = await runSteeredAtFirstWord("steered_as_message_ends");
    expect(told).toEqual([
      "m-1 writes Reading ",
      "m-1 writes every lease.",
      "m-1 ended: Reading every lease.",
      "message accepted",
      "m-2 ended: Only the garage.",
    ]);
  });

  test("a steer the turn ends without reading settles rejected, so the message is still to be sent", async () => {
    const inputId = crypto.randomUUID();
    const { events } = await run("steer_never_read", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.steer({ inputId, text: "Also check the annex." });
        }
      },
    });
    expect(events.slice(-2)).toEqual([
      { type: "input.settled", inputId, status: "rejected" },
      { type: "turn.interrupted" },
    ]);
  });

  test("a turn at capacity after a steer ended the reply it was writing continues", async () => {
    const { events, told } = await runSteeredAtFirstWord(
      "capacity_after_steer",
    );
    expect(told).toEqual([
      "m-1 writes Reading ",
      "m-1 writes every lea",
      "m-1 ended: Reading every lea",
      "message accepted",
      "m-r ended: Only the garage.",
    ]);
    expect(events).toContainEqual({
      type: "notice",
      notice: { kind: "retrying", attempt: 1, maxAttempts: 5 },
    });
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a steer the model's capacity ended the turn without reading is handed back before the turn continues", async () => {
    const inputId = crypto.randomUUID();
    const { events } = await run("capacity_before_steer_is_read", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.steer({ inputId, text: "Also check the annex." });
        }
      },
    });
    expect(events.slice(-4)).toEqual([
      { type: "input.settled", inputId, status: "rejected" },
      {
        type: "notice",
        notice: { kind: "retrying", attempt: 1, maxAttempts: 5 },
      },
      {
        type: "text.completed",
        messageId: "m-r",
        text: "Every lease is read.",
      },
      expect.objectContaining({ type: "turn.completed" }),
    ]);
  });

  test("a steer the server refuses settles rejected and the turn goes on", async () => {
    const inputId = crypto.randomUUID();
    const { events } = await run("steer_refused", {
      onEvent: async (event, turn) => {
        if (event.type === "tool.started") {
          await turn.steer({ inputId, text: "Also check the annex." });
        }
      },
    });
    expect(events.filter(({ type }) => type === "input.settled")).toEqual([
      { type: "input.settled", inputId, status: "rejected" },
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a steer after the turn ended is refused without an event", async () => {
    const started = await start("tool_calls");
    const collected = collect(started.turn, () => undefined);
    await collected.done;
    const steered = await started.turn.steer({
      inputId: crypto.randomUUID(),
      text: "Too late.",
    });
    await started.turn.dispose();
    expect(Result.isError(steered) && steered.error.reason).toBe("turn_ended");
    expect(collected.events.some(({ type }) => type === "input.settled")).toBe(
      false,
    );
  });

  test("resuming a missing session falls back to the transcript and says so", async () => {
    const { events, received } = await run("resume_missing", {
      overrides: {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
        },
      },
    });
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(FAKE_THREAD_ID),
      continuation: {
        type: "resume_unavailable",
        reason: "session_not_found",
        message: `no rollout found for thread id ${FAKE_RESUMED_THREAD_ID}`,
      },
    });
    const prompt = JSON.stringify(
      received().find(({ method }) => method === "turn/start")?.params,
    );
    expect(prompt).toContain("Find the leases.");
    expect(prompt).toContain("Search both.");
  });

  test("a session another Codex process holds open fails the turn instead of starting a new thread", async () => {
    const harness = harnessFor("resume_active_writer");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
        },
      }),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "start_rejected",
    );
    expect(Result.isError(started) && started.error.message).toContain(
      "open in another Codex window",
    );
    expect(
      harness.received().some(({ method }) => method === "thread/start"),
    ).toBe(false);
  });

  test("the turn's images open turn/start as data URLs; a PDF stays the path the text names", async () => {
    const { events, received } = await run("tool_calls", {
      overrides: {
        inputFiles: [
          { type: "image", mediaType: "image/webp", base64: "UklGRg==" },
          { type: "pdf", base64: "JVBERi0x" },
        ],
      },
    });
    // The fake ends with code 96 on input the app-server would refuse.
    expect(terminal(events)?.type).toBe("turn.completed");
    expect(
      received().find(({ method }) => method === "turn/start")?.params,
    ).toEqual({
      threadId: FAKE_THREAD_ID,
      input: [
        { type: "image", url: "data:image/webp;base64,UklGRg==" },
        {
          type: "text",
          text: expect.stringContaining("Search both."),
          text_elements: [],
        },
      ],
    });
  });

  test("a model that reads no images gets the turn's images as the paths its text names", async () => {
    const { events, received } = await run("tool_calls", {
      overrides: {
        model: FAKE_TEXT_ONLY_MODEL,
        inputFiles: [
          { type: "image", mediaType: "image/png", base64: "iVBORw0K" },
        ],
      },
    });
    expect(terminal(events)?.type).toBe("turn.completed");
    expect(
      received().find(({ method }) => method === "turn/start")?.params,
    ).toMatchObject({
      input: [{ type: "text", text: expect.stringContaining("Search both.") }],
    });
  });

  test("a resumed session gets only the new message", async () => {
    const { events, received } = await run("resume_ok", {
      overrides: {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
        },
      },
    });
    expect(events[0]).toMatchObject({ continuation: { type: "resumed" } });
    expect(
      received().find(({ method }) => method === "thread/resume")?.params,
    ).toMatchObject({
      threadId: FAKE_RESUMED_THREAD_ID,
      excludeTurns: true,
    });
    expect(
      received().find(({ method }) => method === "turn/start")?.params,
    ).toMatchObject({
      threadId: FAKE_RESUMED_THREAD_ID,
      input: [{ type: "text", text: "Search both." }],
    });
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  const forkRequest = {
    type: "fork",
    sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
    boundary:
      harnessBoundary(FAKE_FORK_BOUNDARY) ??
      panic("the fake's boundary is one the protocol carries"),
  } as const;

  /** The `thread/*` requests the turn sent, background terminals aside. */
  const threadMethods = (
    received: Awaited<ReturnType<typeof run>>["received"],
  ) =>
    received()
      .map(({ method }) => method)
      .filter(
        (m) =>
          m?.startsWith("thread/") === true &&
          !m.startsWith("thread/backgroundTerminals/"),
      );

  test("a completed turn ends at its native turn", async () => {
    const { events } = await run("resume_ok", {
      overrides: {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
        },
      },
    });
    expect(terminal(events)).toEqual({
      type: "turn.completed",
      usage: null,
      boundary: harnessBoundary("turn-1"),
    });
  });

  test("a fork continues the session through the boundary turn as a new thread with this turn's settings", async () => {
    const { events, received } = await run("fork_ok", {
      overrides: { continuation: forkRequest },
    });
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(FAKE_FORKED_THREAD_ID),
      continuation: { type: "forked" },
    });
    expect(threadMethods(received)).toEqual(["thread/fork"]);
    const fresh = await run("tool_calls");
    const settingsOf = (
      runReceived: Awaited<ReturnType<typeof run>>["received"],
      method: string,
    ) =>
      Object.keys(
        v.parse(
          v.looseObject({}),
          runReceived().find((request) => request.method === method)?.params,
        ),
      ).toSorted();
    // Through the boundary, inclusive, with every setting a new thread of
    // this turn gets, never the stored thread's.
    expect(settingsOf(received, "thread/fork")).toEqual(
      [
        ...settingsOf(fresh.received, "thread/start"),
        "threadId",
        "lastTurnId",
        "excludeTurns",
      ].toSorted(),
    );
    expect(
      received().find(({ method }) => method === "thread/fork")?.params,
    ).toMatchObject({
      threadId: FAKE_RESUMED_THREAD_ID,
      lastTurnId: FAKE_FORK_BOUNDARY,
      excludeTurns: true,
      model: "gpt-test",
      approvalPolicy: "untrusted",
      sandbox: "workspace-write",
    });
    // The fork holds the history: the prompt is the new message alone.
    expect(
      received().find(({ method }) => method === "turn/start")?.params,
    ).toMatchObject({
      threadId: FAKE_FORKED_THREAD_ID,
      input: [{ type: "text", text: "Search both." }],
    });
  });

  test("a fork of a missing session falls back to the transcript and says so", async () => {
    const { events, received } = await run("fork_missing", {
      overrides: { continuation: forkRequest },
    });
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(FAKE_THREAD_ID),
      continuation: {
        type: "resume_unavailable",
        reason: "session_not_found",
        message: `no rollout found for thread id ${FAKE_RESUMED_THREAD_ID}`,
      },
    });
    expect(threadMethods(received)).toEqual(["thread/fork", "thread/start"]);
    const prompt = JSON.stringify(
      received().find(({ method }) => method === "turn/start")?.params,
    );
    expect(prompt).toContain("Find the leases.");
    expect(prompt).toContain("Search both.");
  });

  test("an archived session is unarchived and then forked", async () => {
    const { events, received } = await run("fork_archived", {
      overrides: { continuation: forkRequest },
    });
    expect(threadMethods(received)).toEqual([
      "thread/fork",
      "thread/unarchive",
      "thread/fork",
    ]);
    expect(events[0]).toMatchObject({ continuation: { type: "forked" } });
  });

  test("an archived session is unarchived and then resumed", async () => {
    const { events, received } = await run("resume_archived", {
      overrides: {
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
        },
      },
    });
    expect(
      received()
        .map(({ method }) => method)
        .filter(
          (m) =>
            m?.startsWith("thread/") === true &&
            !m.startsWith("thread/backgroundTerminals/"),
        ),
    ).toEqual(["thread/resume", "thread/unarchive", "thread/resume"]);
    expect(events[0]).toMatchObject({ continuation: { type: "resumed" } });
  });

  test("Codex never offers plan, and a plan turn is refused before Codex starts", async () => {
    const harness = harnessFor("tool_calls");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        policy: { network: "open", fs: "workspace", approvals: "plan" },
      }),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "start_rejected",
    );
    // The fake app-server writes its log as it starts: it never started.
    expect(existsSync(harness.logPath)).toBe(false);
  });

  test("a signed-out harness refuses the turn before any session starts", async () => {
    const harness = harnessFor("signed_out");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "auth_required",
    );
    expect(harness.received().map(({ method }) => method)).not.toContain(
      "thread/start",
    );
  });

  test("auth and usage-limit failures map to their typed states", async () => {
    const auth = await run("auth_expired");
    expect(terminal(auth.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "auth_required",
        message: "Your access token could not be refreshed.",
      },
    });
    const limited = await run("usage_limit");
    expect(limited.events).toContainEqual({
      type: "notice",
      notice: { kind: "retrying", attempt: 1, maxAttempts: null },
    });
    // A usage limit is the member's allowance, not the model's capacity: the
    // turn is not continued.
    expect(
      limited.received().filter(({ method }) => method === "turn/start"),
    ).toHaveLength(1);
    expect(terminal(limited.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "You've hit your usage limit.",
        resetsAt: FUTURE_RESET_ISO,
      },
    });
    // The update before the failure timed the reset; nothing more is read.
    expect(
      limited
        .received()
        .filter(({ method }) => method === "account/rateLimits/read"),
    ).toEqual([]);
  });

  test("a limit hit before Codex sent its limits reads them for the reset time", async () => {
    const limited = await run("usage_limit_unannounced");
    expect(terminal(limited.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "You've hit your usage limit.",
        resetsAt: FUTURE_RESET_ISO,
      },
    });
    const reads = limited
      .received()
      .filter(({ method }) => method === "account/rateLimits/read");
    expect(reads).toHaveLength(1);
    expect(reads.at(0)?.params).toBeUndefined();
  });

  test("a limit whose limits cannot be read still fails as a usage limit, its reset unknown", async () => {
    const limited = await run("usage_limit_read_fails");
    expect(terminal(limited.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "usage_limit",
        message: "You've hit your usage limit.",
        resetsAt: null,
      },
    });
  });

  test("stella's MCP server failing to start fails the turn; a member's own does not", async () => {
    const failed = await run("stella_mcp_failed");
    expect(terminal(failed.events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "tools_unavailable",
        message: "The harness could not connect to the stella MCP server.",
      },
    });
    const theirs = await run("other_mcp_failed");
    expect(terminal(theirs.events)?.type).toBe("turn.completed");
    expect(theirs.events.map(({ type }) => type)).not.toContain("notice");
  });

  test("config warnings and a browser server that did not start are notices without their text, and the turn runs on", async () => {
    const { events } = await run("config_warning_browser_failed", {
      overrides: {
        browser: {
          serverName: "stella_browser",
          url: "http://127.0.0.1:9/browser/run-1",
          token: "browser-token",
        },
      },
    });
    // Held until the turn began, then reported after its session; the
    // warnings' own text (a path on the member's machine) is not carried.
    expect(events.filter(({ type }) => type === "notice")).toEqual([
      { type: "notice", notice: { kind: "config_warning" } },
      { type: "notice", notice: { kind: "config_warning" } },
      {
        type: "notice",
        notice: { kind: "capability_unavailable", capability: "browser" },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("agent-settings");
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  /** Runs a scenario whose continuations record their delays. */
  const runRecordingDelays = async (scenario: FakeScenario) => {
    const { delays, capacityRetry } = capacityRetryRecording();
    const harness = harnessFor(scenario, capacityRetry);
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const collected = collect(started.value);
    await collected.done;
    await started.value.dispose();
    const starts = harness
      .received()
      .filter(({ method }) => method === "turn/start");
    return { events: collected.events, delays, starts };
  };

  test("a turn the model's capacity ended continues on the same thread with empty input, repeating nothing", async () => {
    const { events, delays, starts } =
      await runRecordingDelays("capacity_retry");
    expect(events).toContainEqual({
      type: "notice",
      notice: { kind: "retrying", attempt: 1, maxAttempts: 5 },
    });
    // The message completed before the failure stays in the thread; the
    // continuation writes only what follows it.
    expect(
      events.flatMap((event) =>
        event.type === "text.completed" ? [event.text] : [],
      ),
    ).toEqual(["Reading.", "Recovered."]);
    // The turn ends at its continuation, which the thread holds after the
    // native turn the capacity ended.
    expect(terminal(events)).toMatchObject({
      type: "turn.completed",
      boundary: "turn-2",
    });
    expect(delays).toEqual([10]);
    expect(starts).toHaveLength(2);
    expect(starts[1]?.params).toEqual({ threadId: FAKE_THREAD_ID, input: [] });
  });

  test("a turn still at capacity after five continuations, each waiting twice as long up to the cap, fails as the model at capacity", async () => {
    const { events, delays, starts } =
      await runRecordingDelays("capacity_exhausted");
    expect(
      events.flatMap((event) =>
        event.type === "notice" && event.notice.kind === "retrying"
          ? [event.notice.attempt]
          : [],
      ),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(delays).toEqual([10, 20, 40, 50, 50]);
    expect(terminal(events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "model_at_capacity",
        message: "Selected model is at capacity. Please try a different model.",
      },
    });
    expect(starts).toHaveLength(6);
  });

  test("a turn at capacity while a message streams in part fails instead of writing it again", async () => {
    const { events, delays, starts } = await runRecordingDelays(
      "capacity_mid_message",
    );
    expect(events.map(({ type }) => type)).not.toContain("notice");
    expect(delays).toEqual([]);
    expect(terminal(events)).toEqual({
      type: "turn.failed",
      failure: {
        type: "model_at_capacity",
        message: "Selected model is at capacity. Please try a different model.",
      },
    });
    expect(starts).toHaveLength(1);
  });

  test("stopping a turn while it waits to continue ends it as interrupted", async () => {
    const wait = Promise.withResolvers<undefined>();
    const harness = harnessFor("capacity_retry", {
      ...FAST_CAPACITY_RETRY,
      sleep: async () => wait.promise,
    });
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    if (Result.isError(started)) {
      throw started.error;
    }
    const turn = started.value;
    const collected = collect(turn, async (event) => {
      if (event.type === "notice") {
        await turn.interrupt();
      }
    });
    await collected.done;
    // The wait ends after the stop; the stopped turn does not continue.
    wait.resolve(undefined);
    await turn.dispose();
    expect(terminal(collected.events)).toEqual({ type: "turn.interrupted" });
    const methods = harness.received().map(({ method }) => method);
    expect(methods.filter((method) => method === "turn/start")).toHaveLength(1);
    expect(methods).not.toContain("turn/interrupt");
  });

  test("a malformed line fails the turn as a protocol violation", async () => {
    const { events } = await run("malformed");
    expect(terminal(events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "protocol_violation" },
    });
  });

  test("a question the chat could not answer back fails the turn instead of pausing it", async () => {
    const { events } = await run("question_twice_named");
    expect(events.map(({ type }) => type)).not.toContain("question.requested");
    expect(terminal(events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "protocol_violation" },
    });
  });

  test("a crashed harness fails the turn with its exit code", async () => {
    const { events } = await run("crash");
    expect(terminal(events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "harness_exited", exitCode: 3 },
    });
  });

  test("requests stella never enables are answered at once", async () => {
    const { events, received } = await run("unanswerable_requests");
    const replies = received().filter(({ method }) => method === undefined);
    expect(replies).toEqual([
      {
        id: 1001,
        error: {
          code: -32_601,
          message: "Stella does not answer future/method.",
        },
      },
      { id: 1002, result: { contentItems: [], success: false } },
      { id: 1003, result: { action: "decline", content: null, _meta: null } },
    ]);
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test("a probe reports version, account, visible models with the efforts stella knows, and capabilities without a session", async () => {
    const harness = harnessFor("probe");
    const probed = await harness.adapter.probe();
    if (Result.isError(probed)) {
      throw probed.error;
    }
    expect(probed.value).toEqual({
      version: FAKE_CODEX_VERSION,
      auth: { type: "signed_in", method: "chatgpt", plan: "plus" },
      models: [
        {
          id: "gpt-test",
          displayName: "GPT Test",
          isDefault: true,
          reasoningEfforts: ["medium", "high"],
          inputModalities: ["text", "image"],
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
        "partial_answers",
      ],
      approvalModes: ["ask", "auto", "full_auto"],
      // The plan's main window is at 40 %.
      usageLimit: null,
    });
    const methods = harness.received().map(({ method }) => method);
    expect(methods).toContain("account/rateLimits/read");
    expect(methods).not.toContain("thread/start");
    expect(methods).not.toContain("turn/start");
    expect(
      harness
        .received()
        .filter(({ method }) => method === "model/list")
        .at(1)?.params,
    ).toEqual({
      cursor: "page-2",
    });
  });

  test("a probe reports completions only from the release they were verified on", async () => {
    const capabilitiesOf = async (scenario: FakeScenario) => {
      const probed = await harnessFor(scenario).adapter.probe();
      if (Result.isError(probed)) {
        throw probed.error;
      }
      return probed.value;
    };
    const older = await capabilitiesOf("probe_pre_completion_release");
    expect(older.version).not.toBe(FAKE_COMPLETION_VERSION);
    expect(older.capabilities).not.toContain("completion");
    const verified = await capabilitiesOf("probe_completion_release");
    expect(verified.version).toBe(FAKE_COMPLETION_VERSION);
    expect(verified.capabilities).toContain("completion");
  });

  test("a probe of a Codex out of usage reports when its plan's limit resets", async () => {
    const probed = await harnessFor("probe_out_of_usage").adapter.probe();
    if (Result.isError(probed)) {
      throw probed.error;
    }
    expect(probed.value.usageLimit).toEqual({ resetsAt: FUTURE_RESET_ISO });
  });

  test("a probe of a spent plan with credits left stays ready", async () => {
    const probed = await harnessFor(
      "probe_out_of_usage_with_credits",
    ).adapter.probe();
    if (Result.isError(probed)) {
      throw probed.error;
    }
    expect(probed.value.usageLimit).toBeNull();
  });

  test("a probe whose limits cannot be read stays ready, its limit unknown", async () => {
    const harness = harnessFor("probe_limits_unreadable");
    const probed = await harness.adapter.probe();
    if (Result.isError(probed)) {
      throw probed.error;
    }
    expect(probed.value.auth.type).toBe("signed_in");
    expect(probed.value.usageLimit).toBeNull();
    expect(harness.received().map(({ method }) => method)).toContain(
      "account/rateLimits/read",
    );
  });

  test("refuses a CODEX_HOME that is the user's own", () => {
    expect(() =>
      createCodexHarnessAdapter({
        launch: { executable: process.execPath, args: [] },
        protocolLog: PROTOCOL_LOG_OFF,
        codexHome: path.join(process.env["HOME"] ?? "/", ".codex"),
        environment: {},
        clientVersion: "0.0.1",
        gracePeriodMs: 10,
        requestTimeoutMs: 10,
        onBackgroundError: () => undefined,
      }),
    ).toThrow("CODEX_HOME must be stella's");
  });
});

/** Fold chunks the way persistence does and return what would be stored. */
/**
 * A cloud turn's parts as a local turn keeps them: a command's output stays
 * on the member's computer, so its result keeps only its exit code and
 * status, in the same order.
 */
const withoutCommandOutput = (value: unknown): unknown => {
  if (typeof value === "string") {
    if (!value.includes('"aggregated_output"')) {
      return value;
    }
    const { aggregated_output: _output, ...kept } = v.parse(
      v.record(v.string(), v.unknown()),
      JSON.parse(value),
    );
    return JSON.stringify(kept);
  }
  if (Array.isArray(value)) {
    return value.map(withoutCommandOutput);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "aggregated_output")
        .map(([key, entry]) => [key, withoutCommandOutput(entry)]),
    );
  }
  return value;
};

const storedMessages = (chunks: readonly StreamChunk[]) => {
  const processor = new StreamProcessor({ initialMessages: [] });
  for (const chunk of chunks) {
    processor.processChunk(chunk);
  }
  return processor.getMessages().map(({ role, parts }) => ({ role, parts }));
};

const localChunks = async (events: readonly HarnessEvent[]) => {
  let next = 0;
  const chunks: StreamChunk[] = [];
  async function* from() {
    yield* events;
  }
  for await (const chunk of harnessEventsToChunks(from(), {
    harness: "codex",
    model: "gpt-test",
    runId: "run-1",
    threadId: "stella-thread-1",
    workspaceDir: "/workspace",
    generateId: () => `result-${(next += 1)}`,
    now: () => 0,
  })) {
    chunks.push(chunk);
  }
  return chunks;
};

/**
 * The cloud engine running the same stella tool calls: TanStack's `chat()`
 * loop with a model that calls the tools and then answers, and server tools
 * that return what the stella MCP server returned for each call.
 */
const cloudChatChunks = async () => {
  const model = "gpt-test";
  const timestamp = 0;
  let iteration = 0;
  const adapter: AnyTextAdapter = {
    kind: "text",
    name: "scripted",
    model,
    "~types": {
      providerOptions: {},
      inputModalities: ["text"],
      messageMetadataByModality: {},
      toolCapabilities: [],
      toolCallMetadata: {},
      systemPromptMetadata: undefined,
    },
    async *chatStream({ runId, threadId }) {
      // One model step per iteration, exactly as the fake harness replays
      // them; the answer follows the last step's results.
      const step = FAKE_STELLA_STEPS.at(iteration);
      iteration += 1;
      const ids = { runId: runId ?? "run-1", threadId };
      yield { type: EventType.RUN_STARTED, ...ids, model, timestamp };
      if (step !== undefined) {
        for (const call of step) {
          const args = JSON.stringify(call.arguments);
          yield {
            type: EventType.TOOL_CALL_START,
            toolCallId: call.id,
            toolCallName: call.tool,
            model,
            timestamp,
          };
          yield {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: call.id,
            delta: args,
            model,
            timestamp,
          };
          yield {
            type: EventType.TOOL_CALL_END,
            toolCallId: call.id,
            toolCallName: call.tool,
            input: call.arguments,
            model,
            timestamp,
          };
        }
        yield {
          type: EventType.RUN_FINISHED,
          ...ids,
          finishReason: "tool_calls",
          model,
          timestamp,
        };
        return;
      }
      const messageId = "answer";
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
        model,
        timestamp,
      };
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: FAKE_STELLA_ANSWER,
        model,
        timestamp,
      };
      yield { type: EventType.TEXT_MESSAGE_END, messageId, model, timestamp };
      yield {
        type: EventType.RUN_FINISHED,
        ...ids,
        finishReason: "stop",
        model,
        timestamp,
      };
    },
    structuredOutput: () => panic("not used"),
  };
  const tools = FAKE_STELLA_CALLS.map((call) =>
    toolDefinition({
      name: call.tool,
      description: call.tool,
      inputSchema: { type: "object" },
    }).server(async () => call.output),
  );
  const chunks: StreamChunk[] = [];
  for await (const chunk of chat({
    adapter,
    messages: [{ role: "user", content: "Search both." }],
    tools,
    runId: "run-1",
    threadId: "stella-thread-1",
  })) {
    chunks.push(chunk);
  }
  return chunks;
};

describe("the permissions Codex runs a session at", () => {
  const RESUME = {
    type: "resume",
    sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
  } as const;
  const FORK = {
    type: "fork",
    sessionId: harnessSessionId(FAKE_RESUMED_THREAD_ID),
    boundary:
      harnessBoundary(FAKE_FORK_BOUNDARY) ??
      panic("the fake's boundary is one the protocol carries"),
  } as const;
  const ASK = { network: "open", fs: "workspace", approvals: "ask" } as const;

  type Received = Awaited<ReturnType<typeof run>>["received"];
  /** The thread requests and turn starts, each with the policy it named. */
  const requested = (received: Received) =>
    received().flatMap(({ method, params }) => {
      if (method === "turn/start") {
        return [method];
      }
      const named = v.safeParse(
        v.object({ approvalPolicy: v.optional(v.string()) }),
        params,
      );
      return method !== undefined &&
        /^thread\/(?:start|resume|fork)$/u.test(method) &&
        named.success
        ? [`${method} ${named.output.approvalPolicy ?? "unnamed"}`]
        : [];
    });

  test.each([
    ["policy_name_refused", "thread/start", { type: "fresh" }, "fresh"],
    ["resume_policy_name_refused", "thread/resume", RESUME, "resumed"],
    ["fork_policy_name_refused", "thread/fork", FORK, "forked"],
  ] as const)(
    "a policy refused by name is left out once, before the prompt: %s",
    async (scenario, method, continuation, opened) => {
      const { events, received } = await run(scenario, {
        overrides: { continuation, policy: ASK },
      });
      expect(requested(received)).toEqual([
        `${method} untrusted`,
        `${method} unnamed`,
        "turn/start",
      ]);
      const [first, second] = received().filter(
        (sent) => sent.method === method,
      );
      const { approvalPolicy: _named, ...rest } = v.parse(
        v.looseObject({ approvalPolicy: v.string() }),
        first?.params,
      );
      expect(second?.params).toEqual(rest);
      expect(events[0]).toMatchObject({ continuation: { type: opened } });
      expect(terminal(events)?.type).toBe("turn.completed");
    },
  );

  test("a session that kept a wider policy gives way to a new one at the turn's", async () => {
    const { events, received } = await run(
      "resume_policy_name_refused_stored_wider",
      { overrides: { continuation: RESUME, policy: ASK } },
    );
    expect(requested(received)).toEqual([
      "thread/resume untrusted",
      "thread/resume unnamed",
      "thread/start untrusted",
      "thread/start unnamed",
      "turn/start",
    ]);
    expect(events[0]).toMatchObject({
      sessionId: harnessSessionId(FAKE_THREAD_ID),
      continuation: { type: "resume_unavailable", reason: "resume_rejected" },
    });
  });

  test.each([
    ["resume_policy_name_refused_all_wider", RESUME, "sandbox_unavailable"],
    ["policy_refused_twice", { type: "fresh" }, "sandbox_unavailable"],
    ["thread_refused", { type: "fresh" }, "start_rejected"],
    ["settings_widened_before_turn", { type: "fresh" }, "sandbox_unavailable"],
  ] as const)(
    "no prompt is sent when it cannot run at them: %s",
    async (scenario, continuation, reason) => {
      const harness = harnessFor(scenario);
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, { continuation, policy: ASK }),
      );
      expect(started).toMatchObject({ error: { reason } });
      expect(requested(harness.received)).not.toContain("turn/start");
    },
  );

  describe.each([
    ["tool_calls", { type: "fresh" }],
    ["resume_ok", RESUME],
    ["fork_ok", FORK],
  ] as const)("reported on %s", (scenario, continuation) => {
    test.each([
      ["a policy that asks less", { approvalPolicy: "on-request" }],
      ["a policy that never asks", { approvalPolicy: "never" }],
      ["a policy stella does not know", { approvalPolicy: "sometimes" }],
      ["no policy", { approvalPolicy: null }],
      ["another reviewer", { approvalsReviewer: "auto_review" }],
      ["no sandbox", { sandbox: { type: "dangerFullAccess" } }],
      [
        "the network on",
        { sandbox: { type: "workspaceWrite", networkAccess: true } },
      ],
    ])("refuse the turn before its prompt: %s", async (_name, inEffect) => {
      const harness = harnessFor(scenario, FAST_CAPACITY_RETRY, {
        FAKE_CODEX_IN_EFFECT: JSON.stringify(inEffect),
      });
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, { continuation, policy: ASK }),
      );
      expect(started).toMatchObject({
        error: { reason: "sandbox_unavailable" },
      });
      expect(requested(harness.received)).toHaveLength(1);
    });
  });

  test("stricter ones than asked run the turn", async () => {
    const { turn } = await start(
      "text",
      { policy: { ...ASK, approvals: "full_auto" } },
      {
        FAKE_CODEX_IN_EFFECT: JSON.stringify({
          approvalPolicy: "untrusted",
          sandbox: { type: "readOnly", networkAccess: false },
        }),
      },
    );
    const collected = collect(turn);
    await collected.done;
    expect(terminal(collected.events)?.type).toBe("turn.completed");
  });

  test("a report of the same or stricter ones leaves the turn running", async () => {
    const { events } = await run("settings_kept", {
      overrides: { policy: ASK },
    });
    expect(terminal(events)?.type).toBe("turn.completed");
  });

  test.each([
    "settings_widened",
    "settings_folder_opened",
    "settings_network_opened",
    "settings_unreadable",
    "subagent_widened",
  ] as const)(
    "a report of wider or unreadable ones stops the turn: %s",
    async (scenario) => {
      const { events } = await run(scenario, { overrides: { policy: ASK } });
      expect(terminal(events)).toEqual({
        type: "turn.failed",
        failure: {
          type: "permissions_changed",
          message:
            "Codex stopped keeping to the permissions chosen for this run.",
        },
      });
      expect(
        events.filter(({ type }) => type === "text.completed"),
      ).toHaveLength(scenario === "settings_widened" ? 1 : 0);
    },
  );

  test("a change while the prompt is on its way ends the start", async () => {
    const harness = harnessFor("settings_widened_in_start");
    expect(
      await harness.adapter.startTurn(
        turnInput(harness.workspaceDir, { policy: ASK }),
      ),
    ).toMatchObject({ error: { reason: "sandbox_unavailable" } });
  });

  test("a change that arrives with the turn's end still stops it there", async () => {
    const { events } = await run("settings_widened_with_start", {
      overrides: { policy: ASK },
    });
    expect(
      events.flatMap((event) =>
        event.type === "text.completed" ? [event.text] : [],
      ),
    ).toEqual(["I found one lease."]);
    expect(terminal(events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "permissions_changed" },
    });
  });

  test("the next turn of a kept process is stopped too, and only by the wider report", async () => {
    const { adapter, workspaceDir, turn } = await start(
      "background_terminal_next_widened",
      { policy: ASK },
    );
    await collect(turn).done;
    const live = await turn.release();
    if (live === null) {
      panic("Expected a live session");
    }
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        policy: ASK,
        continuation: { type: "live", session: live },
      }),
    );
    const collected = collect(next.unwrap());
    await collected.done;
    expect(terminal(collected.events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "permissions_changed" },
    });
  });

  test("a session that opens up as its turn ends is not kept", async () => {
    const { turn } = await start("background_terminal_widened_at_end", {
      policy: ASK,
    });
    const collected = collect(turn);
    await collected.done;
    expect(terminal(collected.events)?.type).toBe("turn.completed");
    expect(await turn.release()).toBeNull();
  });

  test("a session that opened up between turns takes no other turn", async () => {
    const { adapter, workspaceDir, received, turn } = await start(
      "background_terminal_widened",
      { policy: ASK },
    );
    await collect(turn).done;
    const live = await turn.release();
    if (live === null) {
      panic("Expected a live session");
    }
    await waitForExternalState({
      description: "the kept session ends",
      read: () => (live.status === "ended" ? true : null),
    });
    // The fake plays no resumed thread, so the new process ends on the
    // request this reads.
    await adapter.startTurn(
      turnInput(workspaceDir, {
        policy: ASK,
        continuation: { type: "live", session: live },
      }),
    );
    expect(requested(received)).toEqual([
      "thread/start untrusted",
      "turn/start",
      "thread/resume untrusted",
    ]);
  });
});

describe("Codex completions", () => {
  const OUTPUT_SCHEMA = {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
    additionalProperties: false,
  };

  const completion = async (
    outputSchema: Readonly<Record<string, unknown>> | null,
    environment: Readonly<Record<string, string>> = {},
    scenario: FakeScenario = "text",
  ) => {
    const harness = harnessFor(scenario, FAST_CAPACITY_RETRY, environment);
    const startCompletion =
      harness.adapter.startCompletion ??
      panic("the Codex adapter runs completions");
    const started = await startCompletion({
      runId: "run-completion",
      workspaceDir: harness.workspaceDir,
      model: "gpt-test",
      reasoningEffort: "low",
      instructions: "Answer with the JSON the schema describes.",
      transcript: [
        { role: "user", content: "Suggest a title for the lease thread." },
      ],
      inputFiles: [],
      outputSchema,
    });
    return { harness, started };
  };

  const complete = async (
    outputSchema: Readonly<Record<string, unknown>> | null,
  ) => {
    const { harness, started } = await completion(outputSchema);
    if (Result.isError(started)) {
      throw started.error;
    }
    const collected = collect(started.value);
    await collected.done;
    await started.value.dispose();
    return { ...harness, events: collected.events };
  };

  test("a completion whose session opens up is stopped", async () => {
    const { started } = await completion(null, {}, "settings_widened");
    const collected = collect(started.unwrap());
    await collected.done;
    expect(terminal(collected.events)).toMatchObject({
      type: "turn.failed",
      failure: { type: "permissions_changed" },
    });
  });

  test.each([
    { approvalPolicy: "on-request" },
    { sandbox: { type: "workspaceWrite", networkAccess: false } },
    { sandbox: { type: "readOnly", networkAccess: true } },
  ])(
    "a session wider than a completion's gets no prompt: %j",
    async (inEffect) => {
      const { harness, started } = await completion(null, {
        FAKE_CODEX_IN_EFFECT: JSON.stringify(inEffect),
      });
      expect(started).toMatchObject({
        error: { reason: "sandbox_unavailable" },
      });
      expect(harness.received().map(({ method }) => method)).not.toContain(
        "turn/start",
      );
    },
  );

  test("answers in one read-only turn with no network, MCP server or question, held to the output schema", async () => {
    const { events, received } = await complete(OUTPUT_SCHEMA);
    expect(terminal(events)?.type).toBe("turn.completed");
    const threadStart = received().find(
      ({ method }) => method === "thread/start",
    );
    expect(threadStart?.params).toMatchObject({
      model: "gpt-test",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "read-only",
      developerInstructions: "Answer with the JSON the schema describes.",
      config: { web_search: "disabled" },
    });
    expect(JSON.stringify(threadStart?.params)).not.toContain("mcp_servers");
    const turnStarts = received().filter(
      ({ method }) => method === "turn/start",
    );
    expect(turnStarts).toHaveLength(1);
    expect(turnStarts[0]?.params).toMatchObject({
      effort: "low",
      outputSchema: OUTPUT_SCHEMA,
    });
  });

  test("leaves the answer free when no output schema is given", async () => {
    const { received } = await complete(null);
    const turnStart = received().find(({ method }) => method === "turn/start");
    expect(turnStart?.params).not.toHaveProperty("outputSchema");
  });
});

describe("Codex items as chat parts", () => {
  test("stella tool calls persist the same parts as a cloud chat turn making the same calls", async () => {
    const { events } = await run("stella_tools");
    const local = storedMessages(await localChunks(events));
    const cloud = storedMessages(await cloudChatChunks());
    // The cloud turn reached the tools: one call and one result per call.
    const cloudParts = cloud.flatMap(({ parts }) => parts);
    expect(
      cloudParts.flatMap((part) =>
        part.type === "tool-call" ? [part.name] : [],
      ),
    ).toEqual(FAKE_STELLA_CALLS.map(({ tool }) => tool));
    expect(
      cloudParts.filter(({ type }) => type === "tool-result"),
    ).toHaveLength(FAKE_STELLA_CALLS.length);
    // v1 chat() owns a message per model iteration and stamps its source;
    // the native harness reports one continuous turn with model-only stamps.
    // Verify that bookkeeping separately before comparing every ordered part.
    expect(local.map(({ role }) => role)).toEqual(["assistant"]);
    expect(cloud.map(({ role }) => role)).toEqual(
      [...FAKE_STELLA_STEPS, null].map(() => "assistant"),
    );
    const comparableParts = (
      messages: ReturnType<typeof storedMessages>,
      engine: "cloud" | "local",
    ) =>
      messages.flatMap(({ parts }) =>
        parts.map((part) => {
          if (part.type === "tool-call") {
            expect(part.metadata).toEqual({
              tanstack: {
                model: "gpt-test",
                ...(engine === "cloud"
                  ? {
                      source: {
                        api: "text",
                        model: "gpt-test",
                        provider: "scripted",
                      },
                    }
                  : {}),
              },
            });
            const { metadata: _metadata, ...content } = part;
            return content;
          }
          if (part.type === "tool-result") {
            expect(part.metadata).toEqual(
              engine === "local"
                ? { tanstack: { model: "gpt-test" } }
                : undefined,
            );
            const { metadata: _metadata, ...content } = part;
            return content;
          }
          return part;
        }),
      );
    expect(comparableParts(local, "local")).toEqual(
      comparableParts(cloud, "cloud"),
    );
  });

  test("a turn summary cannot replay a question, tool or progress report as an answer", async () => {
    const { events } = await run("summary_no_answer");
    expect(events.map((event) => event.type)).toEqual([
      "session.started",
      "turn.completed",
    ]);
  });
  for (const scenario of [
    "summary_only",
    "summary_repeated",
    "summary_partial",
    "summary_mixed",
    "summary_unphased",
  ] as const) {
    test(`the turn summary delivers the answer exactly once (${scenario})`, async () => {
      const { events } = await run(scenario);
      expect(terminal(events)?.type).toBe("turn.completed");
      const messages = storedMessages(await localChunks(events));
      expect(
        messages.flatMap(({ parts }) =>
          parts.flatMap((part) => (part.type === "text" ? [part.content] : [])),
        ),
      ).toEqual(["The lease expires in May."]);
    });
  }

  test("the answer's markdown reaches the stored text unchanged", async () => {
    const { events } = await run("stella_tools");
    const parts = storedMessages(await localChunks(events)).flatMap(
      ({ parts: stored }) => stored,
    );
    expect(
      parts.flatMap((part) => (part.type === "text" ? [part.content] : [])),
    ).toEqual([FAKE_STELLA_ANSWER]);
  });

  test("a native step shows its command, file names and plan titles, and never the text it carries", async () => {
    const { events } = await run("native_tools");
    const parts = storedMessages(await localChunks(events)).flatMap(
      ({ parts: stored }) => stored,
    );
    const calls = parts.flatMap((part) =>
      part.type === "tool-call"
        ? [{ id: part.id, name: part.name, input: part.input }]
        : [],
    );
    const plan = (items: string[]) => ({
      tool: "update_plan",
      detail: { kind: "plan", items },
    });
    expect(calls).toEqual([
      {
        id: "turn-1:plan:1",
        name: "harness_native_tool",
        input: plan(["Read the lease", "Draft the notice"]),
      },
      // A heredoc shows the line that runs it, never the lines it writes.
      {
        id: "call-heredoc",
        name: "command_execution",
        input: { command: `/bin/zsh -lc "cat > notes.md <<'EOF'…` },
      },
      {
        id: "call-long",
        name: "command_execution",
        input: { command: `${FAKE_LONG_COMMAND.slice(0, 299)}…` },
      },
      {
        id: "call-edit",
        name: "file_change",
        input: {
          changes: [
            { path: "drafts/lease.md", kind: "update" },
            { path: "drafts/notice.md", kind: "add" },
            {
              path: "drafts/annex.md",
              kind: "move",
              movedTo: "final/annex.md",
            },
          ],
        },
      },
      {
        id: "turn-1:plan:2",
        name: "harness_native_tool",
        input: plan(["Read the lease", "Draft the notice"]),
      },
    ]);
    // A command's exit status stays on its result.
    expect(
      parts.find(
        (part) => part.type === "tool-call" && part.id === "call-heredoc",
      ),
    ).toMatchObject({ output: { exit_code: 1, status: "failed" } });
    // A command's output never leaves, in its call, its result or the part.
    expect(JSON.stringify(parts)).not.toContain("permission denied");
    expect(JSON.stringify(parts)).not.toContain("aggregated_output");
    const callText = JSON.stringify(
      parts
        .filter((part) => part.type === "tool-call")
        .map(({ input }) => input),
    );
    for (const text of Object.values(FAKE_PRIVATE_TEXT)) {
      expect(callText).not.toContain(text);
    }
    expect(callText).not.toContain("y".repeat(300));
  });

  test("harness-native items become generic activity and never carry the native payload", async () => {
    const { events } = await run("harness_items");
    const tools = events.flatMap((event) =>
      event.type === "tool.completed" ? [event] : [],
    );
    expect(
      tools.map(({ toolCall, result }) => ({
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
        input: { changes: [{ path: "notes.md", kind: "update" }] },
        status: "succeeded",
      },
      {
        name: "harness_web_search",
        input: { query: "civil code lease" },
        status: "succeeded",
      },
      {
        name: "harness_unsupported_item",
        input: { itemType: "holographicCall" },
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
    const stored = JSON.stringify(storedMessages(await localChunks(events)));
    // Dropped kinds and native-only fields stay out of what is stored.
    for (const native of ["never forwarded", "+x", "1. Search", "compact-1"]) {
      expect(stored).not.toContain(native);
    }
    expect(terminal(events)).toEqual({
      type: "turn.completed",
      usage: null,
      boundary: harnessBoundary("turn-1"),
    });
  });

  test("a subagent is a step that ends with the subagent, the steps it takes are its steps, and what it was told, wrote and reported stays on the computer", async () => {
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
    const subagent = {
      tool: "spawnAgent",
      detail: { kind: "subagent", description: "" },
    };
    const inSubagent = { parentCallId: "call-spawn" };
    const followupStep = "call-followup:thread-subagent";
    // The spawn call ends at once; the step stays open until the subagent
    // is reported ended, once.
    expect(
      events.flatMap((event) =>
        event.type === "tool.started" || event.type === "tool.completed"
          ? [
              {
                type: event.type,
                id: event.toolCall.id,
                name: event.toolCall.name,
                input: event.toolCall.input,
                ...(event.toolCall.parentCallId === undefined
                  ? {}
                  : { parentCallId: event.toolCall.parentCallId }),
                ...(event.type === "tool.completed"
                  ? { status: event.result.status }
                  : {}),
              },
            ]
          : [],
      ),
    ).toEqual([
      {
        type: "tool.started",
        id: "call-spawn",
        name: "harness_native_tool",
        input: subagent,
      },
      {
        type: "tool.started",
        id: "sub-rm",
        name: "command_execution",
        input: { command: "rm draft.md" },
        ...inSubagent,
      },
      {
        type: "tool.completed",
        id: "sub-rm",
        name: "command_execution",
        input: { command: "rm draft.md" },
        ...inSubagent,
        status: "succeeded",
      },
      {
        type: "tool.completed",
        id: "sub-image",
        name: "harness_native_tool",
        input: {
          tool: "view_image",
          detail: { kind: "image", path: "/workspace/scans/Lease Page 1.png" },
        },
        ...inSubagent,
        status: "succeeded",
      },
      {
        type: "tool.completed",
        id: "call-image",
        name: "harness_native_tool",
        input: {
          tool: "view_image",
          detail: { kind: "image", path: "/workspace/scans/cover.png" },
        },
        status: "succeeded",
      },
      {
        type: "tool.completed",
        id: "call-spawn",
        name: "harness_native_tool",
        input: subagent,
        status: "succeeded",
      },
      // Given more work after it ended, the subagent is a new step, opened
      // by the call that reports it at work; what it does next and how that
      // ends belong to that step.
      {
        type: "tool.started",
        id: followupStep,
        name: "harness_native_tool",
        input: { ...subagent, tool: "followupTask" },
      },
      {
        type: "tool.completed",
        id: "sub-ls",
        name: "command_execution",
        input: { command: "ls" },
        parentCallId: followupStep,
        status: "succeeded",
      },
      {
        type: "tool.completed",
        id: followupStep,
        name: "harness_native_tool",
        input: { ...subagent, tool: "followupTask" },
        status: "failed",
      },
      {
        type: "tool.started",
        id: "call-spawn-failed",
        name: "harness_native_tool",
        input: subagent,
      },
      {
        type: "tool.completed",
        id: "call-spawn-failed",
        name: "harness_native_tool",
        input: subagent,
        status: "failed",
      },
      {
        type: "tool.started",
        id: "call-spawn-open",
        name: "harness_native_tool",
        input: subagent,
      },
    ]);
    // An approval a subagent's step asks for reaches the member on that step.
    expect(approvals).toMatchObject([
      {
        request: {
          kind: "command",
          toolCall: {
            id: "sub-rm",
            input: { command: "rm draft.md" },
            ...inSubagent,
          },
        },
      },
    ]);
    expect(
      events.flatMap((event) =>
        event.type === "text.completed" ||
        event.type === "text.delta" ||
        event.type === "reasoning.completed"
          ? [event]
          : [],
      ),
    ).toMatchObject([
      { type: "text.completed", text: "The lease caps arrears." },
    ]);
    // What a subagent was told, wrote and reported, and the image a step
    // viewed, are held for this computer alone: on the step's result, which
    // the sidecar keeps, never in what the turn reports.
    const heldOf = (id: string) =>
      events.flatMap((event) =>
        event.type === "tool.completed" && event.toolCall.id === id
          ? [event.result.localOutput]
          : [],
      );
    expect(heldOf("call-spawn")).toEqual([
      {
        type: "conversation",
        entries: [
          { role: "prompt", text: FAKE_PRIVATE_TEXT.subagentPrompt },
          { role: "report", text: FAKE_PRIVATE_TEXT.subagentReport },
          { role: "message", text: FAKE_PRIVATE_TEXT.subagentText },
        ],
        droppedBytes: 0,
      },
    ]);
    expect(heldOf("sub-image")).toEqual([
      { type: "image", path: "/workspace/scans/Lease Page 1.png" },
    ]);
    // A spawn that failed started no subagent: it holds no conversation.
    expect(heldOf("call-spawn-failed")).toEqual([undefined]);
    const stored = storedMessages(await localChunks(events));
    const storedText = JSON.stringify(stored);
    for (const text of [
      FAKE_PRIVATE_TEXT.subagentPrompt,
      FAKE_PRIVATE_TEXT.subagentText,
      FAKE_PRIVATE_TEXT.subagentThinking,
      FAKE_PRIVATE_TEXT.subagentReport,
    ]) {
      expect(storedText).not.toContain(text);
    }
    // A subagent still at work when the turn ends is closed with the turn.
    const parts = stored.flatMap(({ parts: kept }) => kept);
    expect(
      parts.flatMap((part) =>
        part.type === "tool-call" && part.id.startsWith("call-spawn")
          ? [{ id: part.id, output: part.output }]
          : [],
      ),
    ).toEqual([
      { id: "call-spawn", output: { status: "completed" } },
      { id: "call-spawn-failed", output: { status: "failed" } },
      { id: "call-spawn-open", output: { status: "interrupted" } },
    ]);
  });

  test("a failed stella call stores its error envelope as a failed result", async () => {
    const { events } = await run("harness_items");
    const parts = storedMessages(await localChunks(events)).flatMap(
      ({ parts: stored }) => stored,
    );
    const failed = parts.find(
      (part) => part.type === "tool-call" && part.id === "call-failed",
    );
    expect(failed).toMatchObject({
      name: "search_case_law",
      output: { error: { code: "invalid_input", message: "Query is empty." } },
    });
    expect(
      parts.find(
        (part) =>
          part.type === "tool-result" && part.toolCallId === "call-failed",
      ),
    ).toMatchObject({ state: "error" });
  });
});

describe("Codex background terminals after a turn", () => {
  const completedTurn = async (scenario: FakeScenario) => {
    const started = await start(scenario);
    const collected = collect(started.turn);
    await collected.done;
    expect(terminal(collected.events)).toMatchObject({
      type: "turn.completed",
    });
    return started;
  };

  test("keep the process, and the chat's next turn runs on the same thread in it", async () => {
    const { adapter, workspaceDir, received, logPath, turn } =
      await completedTurn("background_terminal");
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    expect(live.harness).toBe("codex");
    expect(live.sessionId).toBe(harnessSessionId(FAKE_THREAD_ID));
    expect(live.backgroundTasks).toBe(1);

    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        // Desktop uses the run id first, then the native session id.
        threadId: live.sessionId,
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const collected = collect(next.value);
    await collected.done;
    expect(collected.events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(FAKE_THREAD_ID),
      continuation: { type: "resumed" },
    });
    expect(terminal(collected.events)).toMatchObject({
      type: "turn.completed",
    });
    // Its server exited during the turn: nothing is kept any more.
    expect(await next.value.release()).toBeNull();

    const startups = readFakeHarnessLog(logPath).filter(
      (entry) =>
        typeof entry === "object" && entry !== null && "startup" in entry,
    );
    expect(startups).toHaveLength(1);
    const methods = received().map(({ method }) => method);
    expect(methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(methods).not.toContain("thread/resume");
    const turnStarts = received().filter(
      ({ method }) => method === "turn/start",
    );
    expect(turnStarts).toHaveLength(2);
    expect(turnStarts[1]?.params).toMatchObject({ threadId: FAKE_THREAD_ID });
    expect(methods).toContain("thread/backgroundTerminals/clean");
  });

  test("a kept process cannot acquire a different file policy", async () => {
    const { adapter, workspaceDir, turn, received } = await completedTurn(
      "background_terminal",
    );
    const live = await turn.release();
    if (!live) {
      panic("Expected a live session");
    }
    const result = await adapter.startTurn(
      turnInput(workspaceDir, {
        continuation: { type: "live", session: live },
        unreadablePaths: [tmpdir()],
      }),
    );
    expect(result).toMatchObject({ error: { reason: "sandbox_unavailable" } });
    expect(
      received().filter(({ method }) => method === "turn/start"),
    ).toHaveLength(1);
  });

  test("a web search turned on between turns starts a new process, which has it", async () => {
    const policy = {
      network: "open",
      fs: "workspace",
      approvals: "ask",
    } as const;
    const started = await start("background_terminal", { policy });
    await collect(started.turn).done;
    const live = await started.turn.release();
    if (live === null) {
      panic("Expected a live session");
    }
    // The fake plays no resumed thread, so the new process ends on the
    // request this reads.
    await started.adapter.startTurn(
      turnInput(started.workspaceDir, {
        policy: {
          ...policy,
          agentPermissions: { granted: [{ type: "web_search" }], offered: [] },
        },
        continuation: { type: "live", session: live },
      }),
    );
    expect(
      started
        .received()
        .flatMap(({ method, params }) =>
          method === "thread/start" || method === "thread/resume"
            ? [params]
            : [],
        ),
    ).toMatchObject([
      { config: { web_search: "disabled" } },
      { config: { web_search: "indexed" } },
    ]);
  });

  test("a next turn at another model and effort runs in the kept process", async () => {
    const { adapter, workspaceDir, received, logPath, turn } =
      await completedTurn("background_terminal");
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    const next = await adapter.startTurn(
      turnInput(workspaceDir, {
        model: "gpt-test-2",
        reasoningEffort: "high",
        continuation: { type: "live", session: live },
      }),
    );
    if (Result.isError(next)) {
      throw next.error;
    }
    const collected = collect(next.value);
    await collected.done;
    expect(terminal(collected.events)).toMatchObject({
      type: "turn.completed",
    });
    const released = await next.value.release();
    await released?.end();
    expect(released).toBeNull();
    expect(received().map(({ method }) => method)).toContain(
      "thread/backgroundTerminals/clean",
    );
    const startups = readFileSync(logPath, "utf-8")
      .split("\n")
      .filter((line) => line.includes('"startup"'));
    expect(startups).toHaveLength(1);
    const turnStarts = received().filter(
      ({ method }) => method === "turn/start",
    );
    expect(turnStarts[0]?.params).not.toHaveProperty("model");
    expect(turnStarts[1]?.params).toMatchObject({
      threadId: FAKE_THREAD_ID,
      model: "gpt-test-2",
      effort: "high",
    });
  });

  test("a kept process ends by itself once its last background command exits", async () => {
    const { turn, received } = await completedTurn("background_terminal_exits");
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
    expect(live.backgroundTasks).toBe(0);
    expect(received().map(({ method }) => method)).toContain(
      "thread/backgroundTerminals/clean",
    );
  });

  test("ending a kept process cleans its terminals before it closes", async () => {
    const { turn, logPath } = await completedTurn("background_terminal");
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    await live.end();
    expect(readFileSync(logPath, "utf-8")).toContain(
      JSON.stringify({ cleaned: ["call-serve"] }),
    );
  });

  test("a failed terminal list is reported and keeps the commands the turn left running", async () => {
    const { turn } = await completedTurn("background_terminal_list_fails");
    const live = await turn.release();
    if (live === null) {
      throw new Error("The turn did not keep its process.");
    }
    // Not read as an empty inventory: the started command still counts.
    expect(live.backgroundTasks).toBe(1);
    expect(backgroundErrors.splice(0)).toEqual([
      expect.objectContaining({
        _tag: "CodexTerminalListError",
        reason: "failed",
      }),
    ]);
    await live.end();
  });

  test("a release without the terminal list keeps nothing past the turn", async () => {
    const { turn } = await completedTurn(
      "background_terminal_list_unsupported",
    );
    expect(await turn.release()).toBeNull();
  });

  test("a turn without background work closes its process as before", async () => {
    const { turn } = await completedTurn("tool_calls");
    expect(await turn.release()).toBeNull();
  });
});

describe("Codex subagents after a turn", () => {
  const released = async (turn: HarnessTurn) => {
    const collected = collect(turn);
    await collected.done;
    expect(terminal(collected.events)).toMatchObject({
      type: "turn.completed",
    });
    return await turn.release();
  };

  const keptBy = async (scenario: FakeScenario) => {
    const started = await start(scenario);
    const live =
      (await released(started.turn)) ??
      panic("The turn did not keep its process.");
    onTestFinished(async () => {
      await live.end();
    });
    const nextTurn = async (
      session = live,
      overrides: Partial<HarnessTurnInput> = {},
    ) =>
      await started.adapter.startTurn(
        turnInput(started.workspaceDir, {
          threadId: session.sessionId,
          continuation: { type: "live", session },
          ...overrides,
        }),
      );
    return { ...started, live, nextTurn };
  };

  test.each([
    "subagent_outlives_turn",
    "subagent_activity_outlives_turn",
  ] as const)(
    "%s: the process stays until a turn has read the report",
    async (scenario) => {
      const { live, nextTurn, launches, received } = await keptBy(scenario);
      await backgroundTasksReach(live, 0);
      expect(live.status).toBe("open");

      const unread = await released((await nextTurn()).unwrap());
      if (unread === null) {
        panic("The report was given up before a turn read it.");
      }
      expect(unread.backgroundTasks).toBe(0);
      expect(await released((await nextTurn(unread)).unwrap())).toBeNull();

      expect(launches()).toBe(1);
      expect(received().map(({ method }) => method)).not.toContain(
        "thread/resume",
      );
    },
  );

  test("a report that comes while the turn ends still waits for the next turn", async () => {
    const { live } = await keptBy("subagent_ends_with_turn");
    await backgroundTasksReach(live, 0);
    expect(live.status).toBe("open");
  });

  test("a report its own turn read keeps nothing", async () => {
    const { turn } = await start("subagent_report_read");
    expect(await released(turn)).toBeNull();
  });

  test("what a subagent asks for with no turn to answer is refused", async () => {
    const { live, received } = await keptBy("subagent_asks_past_turn");
    const answers = () =>
      received().filter(({ method, id }) =>
        method === undefined
          ? Object.values<unknown>(FAKE_SUBAGENT_REQUESTS).includes(id)
          : false,
      );
    await waitFor(() => (answers().length === 3 ? true : undefined), {
      description: "an answer to each of the subagent's requests",
    });
    for (const id of Object.values(FAKE_SUBAGENT_REQUESTS)) {
      expect(answers()).toContainEqual(
        expect.objectContaining({
          id,
          error: expect.objectContaining({ code: METHOD_NOT_FOUND }),
        }),
      );
    }
    // The refusals are the subagent's to work with; it goes on.
    expect(live.backgroundTasks).toBe(1);
  });

  test("a subagent's own subagent counts, and ending the process ends both", async () => {
    const { live, received } = await keptBy("nested_subagent_outlives_turn");
    expect(live.backgroundTasks).toBe(1);
    await live.end();
    const threadsOf = (wanted: string) =>
      received().flatMap(({ method, params }) =>
        method === wanted
          ? [v.parse(v.object({ threadId: v.string() }), params).threadId]
          : [],
      );
    expect(threadsOf("turn/interrupt")).toEqual([FAKE_NESTED_THREAD_ID]);
    expect(new Set(threadsOf("thread/backgroundTerminals/clean"))).toEqual(
      new Set([FAKE_THREAD_ID, FAKE_SUBAGENT_THREAD_ID, FAKE_NESTED_THREAD_ID]),
    );
  });

  const interrupts = (received: { method?: string }[]) =>
    received.filter(({ method }) => method === "turn/interrupt").length;

  test("a turn the main thread starts itself is interrupted, and the next turn runs after it", async () => {
    const { nextTurn, received, launches } = await keptBy("own_turn_ends");
    await waitFor(() => (interrupts(received()) === 1 ? true : undefined), {
      description: "the interrupt of the thread's own turn",
    });
    expect(await released((await nextTurn()).unwrap())).toBeNull();
    expect(launches()).toBe(1);
  });

  test("one it starts while the next turn's images are prepared holds that turn back too", async () => {
    const { live, nextTurn, received } = await keptBy(
      "own_turn_during_model_list",
    );
    await backgroundTasksReach(live, 0);
    const next = await nextTurn(live, {
      inputFiles: [
        { type: "image", mediaType: "image/png", base64: "iVBORw0K" },
      ],
    });
    expect(Result.isError(next)).toBe(true);
    expect(interrupts(received())).toBe(1);
    expect(
      received().filter(({ method }) => method === "turn/start"),
    ).toHaveLength(1);
  });

  test("no turn starts beside one of the main thread's own that goes on", async () => {
    const { nextTurn, received } = await keptBy("own_turn_goes_on");
    await waitFor(() => (interrupts(received()) === 1 ? true : undefined), {
      description: "the interrupt of the thread's own turn",
    });
    expect(Result.isError(await nextTurn())).toBe(true);
    expect(
      received().filter(({ method }) => method === "turn/start"),
    ).toHaveLength(1);
  });
});

/**
 * Checks against a real `codex` CLI when one is installed. Nothing here
 * signs in or reaches a model provider: the handshake is `initialize` only,
 * the protocol schema comes from `codex app-server generate-json-schema`,
 * which runs offline, and a turn runs against a model provider on
 * 127.0.0.1 that never answers, with every other host behind a proxy that
 * refuses. Without a CLI the suite is skipped; the fake-server suites above
 * always run. CI installs the pinned CLI (`scripts/ci-harness-clis.sh`) and
 * says so in `STELLA_REAL_HARNESS_CLIS`, which makes the suite required.
 */

const PINS_PATH = path.join(
  import.meta.dir,
  "../../../../../apps/desktop/src-tauri/harness/pins.json",
);

describe.skipIf(!codexRequired)("the codex CLI CI installed", () => {
  test("is on PATH at the pinned version, so the installed-CLI suite runs", async () => {
    const pins = v.parse(
      v.looseObject({ codex: v.string() }),
      await Bun.file(PINS_PATH).json(),
    );
    expect(installedForTests).toContain(`codex@${pins.codex}`);
    expect(codex).not.toBeNull();
    const version = runCodex("--version");
    expect(version.stdout.toString().trim()).toBe(`codex-cli ${pins.codex}`);
  });
});

/** Client methods the adapter calls. */
const CLIENT_METHODS = [
  "initialize",
  "account/read",
  "account/rateLimits/read",
  "model/list",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "thread/unarchive",
  "turn/start",
  "turn/interrupt",
  "turn/steer",
] as const;

/** Experimental client methods the adapter calls; `initialize` opts in. */
const EXPERIMENTAL_CLIENT_METHODS = [
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/clean",
] as const;

const OneOfMethods = v.object({
  oneOf: v.array(
    v.object({
      properties: v.object({
        method: v.object({ enum: v.tuple([v.string()]) }),
      }),
    }),
  ),
});

const DecisionSchema = v.object({
  definitions: v.record(
    v.string(),
    v.object({
      oneOf: v.optional(
        v.array(v.object({ enum: v.optional(v.array(v.string())) })),
      ),
    }),
  ),
});

const ThreadItemTypes = v.object({
  definitions: v.object({
    ThreadItem: v.object({
      oneOf: v.array(
        v.object({
          properties: v.object({
            type: v.object({ enum: v.tuple([v.string()]) }),
          }),
        }),
      ),
    }),
  }),
});

const PatchChangeKinds = v.object({
  definitions: v.object({
    PatchChangeKind: v.object({
      oneOf: v.array(
        v.object({ properties: v.record(v.string(), v.unknown()) }),
      ),
    }),
  }),
});

const UserInputVariants = v.object({
  definitions: v.object({
    UserInput: v.object({ oneOf: v.array(v.looseObject({})) }),
  }),
});

/** The reviewer setting each thread method takes, and the reviewers it names. */
const ThreadReviewerSchema = v.object({
  definitions: v.object({
    ThreadStartParams: v.object({
      properties: v.object({ approvalsReviewer: v.looseObject({}) }),
    }),
    ThreadResumeParams: v.object({
      properties: v.object({ approvalsReviewer: v.looseObject({}) }),
    }),
    ThreadForkParams: v.object({
      properties: v.object({ approvalsReviewer: v.looseObject({}) }),
    }),
    ApprovalsReviewer: v.object({ enum: v.array(v.string()) }),
  }),
});

const readJson = async (directory: string, file: string): Promise<unknown> =>
  Bun.file(path.join(directory, file)).json();

const methodsIn = async (directory: string, file: string) =>
  v
    .parse(OneOfMethods, await readJson(directory, file))
    .oneOf.map(({ properties }) => properties.method.enum[0]);

const decisionsIn = async (directory: string, file: string, name: string) =>
  (
    v.parse(DecisionSchema, await readJson(directory, file)).definitions[name]
      ?.oneOf ?? []
  ).flatMap(({ enum: values }) => values ?? []);

describe.skipIf(codex === null)("the installed codex CLI", () => {
  // Made only when the suite runs: a skipped describe still collects.
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "stella-real-codex-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  describe.skipIf(process.platform !== "darwin")("macOS file access", () => {
    /**
     * Runs commands in the installed CLI's sandbox, under the profile and the
     * shell environment the adapter starts a thread with. The turn stays open
     * until the test ends, as what the adapter keeps for it goes with it.
     */
    const sandboxedCommand = async ({
      codexHome,
      home = codexHome,
      overrides,
    }: {
      codexHome: string;
      /** The member's home, as the commands see it. */
      home?: string;
      overrides: Partial<HarnessTurnInput> &
        Pick<HarnessTurnInput, "cacheDir" | "workspaceDir">;
    }) => {
      const { received, turn } = await start("interrupt_queued", overrides, {
        HOME: home,
      });
      onTestFinished(async () => await turn.dispose());
      const { permissions, config } = v.parse(
        v.object({
          permissions: v.string(),
          config: v.record(v.string(), v.unknown()),
        }),
        received().find(({ method }) => method === "thread/start")?.params,
      );
      const profile = v.parse(
        v.object({
          filesystem: v.record(v.string(), v.string()),
          network: v.object({ enabled: v.boolean() }),
        }),
        config[`permissions.${permissions}`],
      );
      writeFileSync(
        path.join(codexHome, "config.toml"),
        [
          `default_permissions = "${permissions}"`,
          `[permissions.${permissions}.filesystem]`,
          ...Object.entries(profile.filesystem).map(
            ([key, mode]) => `${JSON.stringify(key)} = "${mode}"`,
          ),
          `[permissions.${permissions}.network]`,
          `enabled = ${String(profile.network.enabled)}`,
          // What Codex makes of it for a command the member approved: every
          // path opens but the denied ones, and nothing reopens inside those.
          "[permissions.approved.filesystem]",
          '":root" = "write"',
          ...Object.entries(profile.filesystem).flatMap(([key, mode]) =>
            mode === "deny" ? [`${JSON.stringify(key)} = "deny"`] : [],
          ),
          "[permissions.approved.network]",
          `enabled = ${String(profile.network.enabled)}`,
        ].join("\n"),
      );
      const setPrefix = "shell_environment_policy.set.";
      const shellEnvironment = Object.fromEntries(
        Object.entries(config).flatMap(([key, value]) =>
          key.startsWith(setPrefix)
            ? [[key.slice(setPrefix.length), v.parse(v.string(), value)]]
            : [],
        ),
      );
      expect(shellEnvironment["TMPDIR"]).toBe(overrides.cacheDir);
      const runIn = (profileName: string, args: string[]) =>
        Bun.spawnSync(
          [
            codex ?? "",
            "sandbox",
            "--permission-profile",
            profileName,
            "--",
            ...args,
          ],
          {
            cwd: overrides.workspaceDir,
            env: {
              HOME: home,
              CODEX_HOME: codexHome,
              PATH: "/usr/bin:/bin",
              ...shellEnvironment,
            },
            // On a busy machine starting the sandbox alone takes seconds.
            timeout: 30_000,
          },
        );
      return {
        shellEnvironment,
        command: (...args: string[]) => runIn(permissions, args),
        approvedCommand: (...args: string[]) => runIn("approved", args),
      };
    };

    // timeout: Each git command starts its own native sandbox process.
    test.each([".gitconfig", ".config/git/config", null])(
      "git knows the member's identity and nothing else of their config (%s)",
      async (globalConfig) => {
        const parent = mkdtempSync(path.join(realpathSync(root), "git-"));
        const folderNamed = (name: string) => {
          const folder = path.join(parent, name);
          mkdirSync(folder);
          return folder;
        };
        const workspaceDir = folderNamed("workspace");
        const chats = folderNamed("runs");
        const cacheDir = folderNamed("runs/cache");
        const codexHome = folderNamed("codex-home");
        const home = folderNamed("home");
        if (globalConfig !== null) {
          const file = path.join(home, globalConfig);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(
            file,
            `${HOME_IDENTITY}[commit]\n\tgpgsign = true\n[alias]\n\tst = status\n`,
          );
        }
        // `/usr/bin/git` only launches the installed git, after a slow lookup.
        const git = Bun.spawnSync(["/usr/bin/xcrun", "--find", "git"])
          .stdout.toString()
          .trim();
        const prepare = (...args: string[]) => {
          const { exitCode, stderr } = Bun.spawnSync(
            [
              git,
              "-c",
              "user.name=Setup",
              "-c",
              "user.email=setup@example.test",
              ...args,
            ],
            { cwd: workspaceDir, env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
          );
          if (exitCode !== 0) {
            panic(stderr.toString());
          }
        };
        const file = path.join(workspaceDir, "letter.txt");
        writeFileSync(file, "30 days\n");
        prepare("init", "-q");
        prepare("add", "letter.txt");
        prepare("commit", "-qm", "First letter");
        writeFileSync(file, "45 days\n");

        // The workspace is a linked folder; the cache is among the chats'.
        const { command, approvedCommand, shellEnvironment } =
          await sandboxedCommand({
            codexHome,
            home,
            overrides: {
              workspaceDir,
              cacheDir,
              unreadablePaths: [chats, codexHome],
            },
          });
        for (const [args, shown] of [
          [["--version"], "git version"],
          [["status", "--short"], " M letter.txt"],
          [["log", "--format=%s"], "First letter"],
          [["diff"], "+45 days"],
        ] as const) {
          for (const inSandbox of [command, approvedCommand]) {
            const result = inSandbox(git, ...args);
            expect(result.stderr.toString()).toBe("");
            expect(result.exitCode).toBe(0);
            expect(result.stdout.toString()).toContain(shown);
          }
        }
        const commit = ["commit", "-qam", "Second letter"];
        if (globalConfig === null) {
          // It names no author the member did not give.
          const refused = approvedCommand(git, ...commit);
          expect(refused.exitCode).not.toBe(0);
          expect(refused.stderr.toString()).toContain(
            "auto-detection is disabled",
          );
          return;
        }
        const author = command(git, "var", "GIT_AUTHOR_IDENT");
        expect(author.stdout.toString()).toStartWith(
          "Home <home@example.test>",
        );
        const committed = approvedCommand(git, ...commit);
        expect(committed.stderr.toString()).toBe("");
        const shown = approvedCommand(
          git,
          "log",
          "-1",
          "--format=%s|%an|%ae|%G?",
        );
        expect(shown.stdout.toString().trim()).toBe(
          "Second letter|Home|home@example.test|N",
        );
        // Commands the member did not approve cannot change what git reads.
        const config = shellEnvironment["GIT_CONFIG_GLOBAL"] ?? "";
        const before = readFileSync(config, "utf-8");
        for (const change of [
          'echo "[alias]" >> "$1/config"',
          'mv "$1/config" "$1/moved"',
          'touch "$1/new"',
          'mv "$1" "$1-moved"',
        ]) {
          const result = command(
            "/bin/sh",
            "-c",
            change,
            "sh",
            path.dirname(config),
          );
          expect(result.exitCode).not.toBe(0);
        }
        expect(readFileSync(config, "utf-8")).toBe(before);
        // A repository's own identity comes first.
        prepare("config", "user.name", "Repository");
        const own = command(git, "var", "GIT_AUTHOR_IDENT");
        expect(own.stdout.toString()).toStartWith(
          "Repository <home@example.test>",
        );
      },
      20_000,
    );

    // timeout: Each of the document and file checks starts its own native sandbox process.
    test.each(["linked", "managed"] as const)(
      "the macOS sandbox enforces the adapter's protected thread profile in a %s folder",
      async (kind) => {
        const parent = path.join(realpathSync(root), kind);
        const chats = path.join(parent, "runs");
        mkdirSync(chats, { recursive: true });
        const workspaceDir =
          kind === "linked"
            ? path.join(realpathSync(root), "Linked Matter")
            : path.join(chats, "active");
        const cacheDir = path.join(chats, "cache");
        const sibling = path.join(chats, "other");
        const codexHome = path.join(parent, "profile-home");
        for (const dir of [workspaceDir, cacheDir, sibling, codexHome]) {
          mkdirSync(dir);
          writeFileSync(path.join(dir, "fixture.txt"), "synthetic");
        }
        const skill = path.join(parent, "skills", "letter");
        mkdirSync(skill, { recursive: true });
        writeFileSync(
          path.join(skill, "SKILL.md"),
          "---\nname: letter\ndescription: Draft letters.\n---\nLetter template",
        );
        const tool = realpathSync(process.execPath);
        const { command } = await sandboxedCommand({
          codexHome,
          overrides: {
            workspaceDir,
            cacheDir,
            unreadablePaths: [chats, parent, codexHome],
            skillFolders: [{ name: "letter", path: skill }],
            toolPath: [path.dirname(tool)],
          },
        });
        for (const dir of [workspaceDir, cacheDir]) {
          const result = command("/bin/cat", path.join(dir, "fixture.txt"));
          expect(result.exitCode).toBe(0);
          expect(result.stdout.toString()).toBe("synthetic");
        }
        const edited = command(
          "/bin/sh",
          "-ec",
          'file=$(mktemp "$TMPDIR/draft.XXXXXX"); tr a-z A-Z < fixture.txt > "$file"; mv "$file" edited.txt',
        );
        expect(edited.stderr.toString()).toBe("");
        expect(edited.exitCode).toBe(0);
        expect(
          readFileSync(path.join(workspaceDir, "edited.txt"), "utf-8"),
        ).toBe("SYNTHETIC");
        const invoke = (...args: string[]) => {
          const result = command(...args);
          if (result.exitCode !== 0) {
            panic(
              `${args.join(" ")} ended with ${String(result.exitCode ?? result.signalCode)}: ${result.stderr.toString()}`,
            );
          }
          return result.stdout.toString();
        };
        writeFileSync(
          path.join(workspaceDir, "draft.ts"),
          [
            "const skill = await Bun.file(process.argv[2]).text();",
            'await Bun.write("letter.txt", skill.split("\\n").at(-1) + ": 30 days");',
          ].join("\n"),
        );
        invoke(tool, "draft.ts", path.join(skill, "SKILL.md"));
        // textutil saves a file it names itself through the user's own temp
        // folder, which the profile leaves out. Its fallback, saving beside
        // the target, needs more than file reads: under `:minimal` it fails
        // even with every file readable. So its output goes to a file here.
        const saveWord = (source: string, target: string) =>
          invoke(
            "/bin/sh",
            "-ec",
            '/usr/bin/textutil -convert docx -stdout "$1" > "$2"',
            "sh",
            source,
            target,
          );
        saveWord("letter.txt", "letter.docx");
        const readWord = (file: string) =>
          invoke(
            "/usr/bin/textutil",
            "-convert",
            "txt",
            "-stdout",
            file,
          ).trim();
        expect(readWord("letter.docx")).toBe("Letter template: 30 days");
        invoke(
          "/bin/sh",
          "-ec",
          "/usr/bin/textutil -convert txt -stdout letter.docx | /usr/bin/sed 's/30 days/45 days/' > revision.txt",
        );
        saveWord("revision.txt", "revision.docx");
        expect(readWord("revision.docx")).toBe("Letter template: 45 days");
        invoke(
          "/bin/sh",
          "-ec",
          "/usr/sbin/cupsfilter -i text/plain -m application/pdf revision.txt > attachment.pdf",
        );
        expect(
          invoke("/usr/bin/sips", "-g", "format", "attachment.pdf"),
        ).toContain("format: pdf");
        invoke(
          "/bin/sh",
          "-ec",
          "/usr/sbin/cupsfilter -i application/pdf -m application/postscript attachment.pdf > page.ps",
        );
        expect(
          readFileSync(path.join(workspaceDir, "page.ps"))
            .subarray(0, 4)
            .toString(),
        ).toBe("%!PS");
        const link = path.join(workspaceDir, "linked");
        symlinkSync(sibling, link);
        for (const dir of [sibling, codexHome, link]) {
          const result = command("/bin/cat", path.join(dir, "fixture.txt"));
          expect(result.exitCode).not.toBe(0);
          expect(result.stderr.toString()).toMatch(
            /operation not permitted|permission denied/iu,
          );
          expect(result.stdout.byteLength).toBe(0);
        }
      },
      90_000,
    );
  });

  test("completes the initialize handshake with a stella-owned home", async () => {
    const codexHome = path.join(root, "home");
    const cliErrors: unknown[] = [];
    mkdirSync(codexHome);
    const started = startAppServer({
      launch: { executable: codex ?? "", args: ["app-server"] },
      protocolLog: PROTOCOL_LOG_OFF,
      detached: createDetached((error) => {
        cliErrors.push(error);
      }),
      deadlines: { requestMs: 30_000, terminateMs: 5000 },
      cwd: root,
      env: codexEnvironment({ home: root, codexHome }),
      handlers: {
        notification: () => undefined,
        request: () => undefined,
        violation: () => undefined,
        exit: () => undefined,
      },
    });
    const client = Result.isOk(started)
      ? started.value
      : panic("the app-server did not start");
    const initialized = await client.request("initialize", {
      clientInfo: { name: "stella", title: "stella", version: "0.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    await client.kill();
    expect(cliErrors).toEqual([]);
    if (Result.isError(initialized)) {
      throw initialized.error;
    }
    const parsed = v.parse(InitializeResponseSchema, initialized.value);
    expect(parsed.codexHome).toContain("home");
    expect(parsed.userAgent).toMatch(/^stella\/\d+\.\d+\.\d+/u);
  });

  test("the protocol still has every method, item kind and decision the adapter relies on", async () => {
    const out = path.join(root, "schema");
    const generated = runCodex(
      "app-server",
      "generate-json-schema",
      "--out",
      out,
    );
    expect(generated.exitCode).toBe(0);

    const serverRequests = await methodsIn(out, "ServerRequest.json");
    expect(new Set(serverRequests)).toEqual(
      new Set(Object.keys(CODEX_SERVER_REQUESTS)),
    );

    const notifications = new Set(
      await methodsIn(out, "ServerNotification.json"),
    );
    for (const method of Object.keys(CODEX_NOTIFICATIONS)) {
      expect(notifications.has(method)).toBe(true);
    }

    const clientMethods = new Set(await methodsIn(out, "ClientRequest.json"));
    for (const method of CLIENT_METHODS) {
      expect(clientMethods.has(method)).toBe(true);
    }
    const experimentalOut = path.join(root, "experimental-schema");
    const experimental = runCodex(
      "app-server",
      "generate-json-schema",
      "--experimental",
      "--out",
      experimentalOut,
    );
    expect(experimental.exitCode).toBe(0);
    const experimentalMethods = new Set(
      await methodsIn(experimentalOut, "ClientRequest.json"),
    );
    for (const method of EXPERIMENTAL_CLIENT_METHODS) {
      expect(experimentalMethods.has(method)).toBe(true);
    }

    const itemTypes = v
      .parse(
        ThreadItemTypes,
        await readJson(out, "codex_app_server_protocol.v2.schemas.json"),
      )
      .definitions.ThreadItem.oneOf.map(
        ({ properties }) => properties.type.enum[0],
      );
    expect(new Set(itemTypes)).toEqual(new Set(CODEX_ITEM_TYPES));

    // A file change is one of these, and only an update may name a new path.
    const changeKinds = v.parse(
      PatchChangeKinds,
      await readJson(out, "codex_app_server_protocol.v2.schemas.json"),
    ).definitions.PatchChangeKind.oneOf;
    expect(changeKinds.map(({ properties }) => properties)).toEqual([
      { type: expect.objectContaining({ enum: ["add"] }) },
      { type: expect.objectContaining({ enum: ["delete"] }) },
      {
        type: expect.objectContaining({ enum: ["update"] }),
        move_path: { type: ["string", "null"] },
      },
    ]);

    // `turn/start` takes an image as a URL, which a data URL is.
    const userInputs = v.parse(
      UserInputVariants,
      await readJson(out, "codex_app_server_protocol.v2.schemas.json"),
    ).definitions.UserInput.oneOf;
    expect(userInputs).toContainEqual(
      expect.objectContaining({
        title: "ImageUserInput",
        anyOf: expect.arrayContaining([
          expect.objectContaining({ title: "UrlUserInput", required: ["url"] }),
        ]),
      }),
    );

    // Every thread method names who reviews approvals, and the member is one.
    const reviewer = v.parse(
      ThreadReviewerSchema,
      await readJson(out, "codex_app_server_protocol.v2.schemas.json"),
    ).definitions;
    for (const params of [
      reviewer.ThreadStartParams,
      reviewer.ThreadResumeParams,
      reviewer.ThreadForkParams,
    ]) {
      expect(params.properties.approvalsReviewer).toEqual({
        anyOf: [{ $ref: "#/definitions/ApprovalsReviewer" }, { type: "null" }],
        description: expect.any(String),
      });
    }
    expect(reviewer.ApprovalsReviewer.enum).toContain(CODEX_APPROVALS_REVIEWER);

    const commandDecisions = await decisionsIn(
      out,
      "CommandExecutionRequestApprovalResponse.json",
      "CommandExecutionApprovalDecision",
    );
    const fileDecisions = await decisionsIn(
      out,
      "FileChangeRequestApprovalResponse.json",
      "FileChangeApprovalDecision",
    );
    for (const { id } of CODEX_APPROVAL_OPTIONS) {
      expect(commandDecisions).toContain(id);
      expect(fileDecisions).toContain(id);
    }
  });

  test("a protected thread confirms its profile and accepts an interrupt as the turn starts", async () => {
    // The model provider: a local server that holds every request open, so
    // the turn stays in progress until it is interrupted.
    const provider = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(new ReadableStream({ start: () => undefined }), {
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const codexHome = path.join(root, "interrupt-home");
    const workspaceDir = path.join(root, "interrupt-workspace");
    mkdirSync(codexHome);
    mkdirSync(workspaceDir);
    writeLocalCodexConfig(
      codexHome,
      `http://127.0.0.1:${String(provider.port)}/v1`,
    );
    const session = new CodexTurnSession({
      workspaceDir: "/tmp/chat",
      gracePeriodMs: 5000,
      detached: () => undefined,
      stellaServer: "stella",
      browserServers: new Set(),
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
    /** How each native turn ended, as `turn/completed` reported it. */
    const completions: unknown[] = [];
    const launchServer = () =>
      startAppServer({
        launch: { executable: codex ?? "", args: ["app-server"] },
        protocolLog: PROTOCOL_LOG_OFF,
        detached: createDetached((error) => {
          backgroundErrors.push(error);
        }),
        deadlines: { requestMs: 30_000, terminateMs: 5000 },
        cwd: workspaceDir,
        env: codexEnvironment({ home: root, codexHome }),
        handlers: {
          ...session.handlers,
          notification: (method, params) => {
            if (method === "turn/completed") {
              completions.push(params);
            }
            session.handlers.notification(method, params);
          },
        },
      });
    const started = launchServer();
    const server = Result.isOk(started)
      ? started.value
      : panic("the app-server did not start");
    /** Every answer to `turn/interrupt`, in order. */
    const interrupts: { ok: boolean; message: string | null }[] = [];
    const observe = (connection: typeof server) => ({
      ...connection,
      request: async (
        ...args: Parameters<typeof server.request>
      ): ReturnType<typeof server.request> => {
        const answer = await connection.request(...args);
        if (args[0] === "thread/start" || args[0] === "thread/resume") {
          // Keep the synthetic server's refusal distinct from an absent
          // acknowledgement. The production adapter hides both behind one error.
          if (Result.isError(answer)) {
            throw answer.error;
          }
          const reply = v.parse(ThreadResponseSchema, answer.value);
          expect(reply.activePermissionProfile?.id).toBe(args[1].permissions);
          expect(reply.activePermissionProfile?.extends ?? null).toBeNull();
        }
        if (args[0] === "turn/interrupt") {
          interrupts.push({
            ok: Result.isOk(answer),
            message: Result.isError(answer) ? answer.error.message : null,
          });
        }
        return answer;
      },
    });
    const client = observe(server);
    try {
      expect(
        Result.isOk(
          await client.request("initialize", {
            clientInfo: { name: "stella", title: "stella", version: "0.0.0" },
            capabilities: { experimentalApi: true, requestAttestation: false },
          }),
        ),
      ).toBe(true);
      client.notify("initialized");
      // Exercise the real app server's profile selection and acknowledgement
      // before a local model receives the first prompt.
      const cacheDir = path.join(root, "interrupt-cache");
      mkdirSync(cacheDir);
      const input = turnInput(workspaceDir, {
        model: LOCAL_MODEL,
        cacheDir,
        unreadablePaths: [root],
        mcp: {
          serverName: "stella",
          url: "http://127.0.0.1:9/mcp",
          token: MCP_TOKEN,
        },
      });
      const opened = await openThread(client, input, null);
      if (Result.isError(opened)) {
        throw opened.error;
      }
      const { threadId } = opened.value;

      // With no turn at all, Codex says so in the words the retry reads.
      const noTurn = await server.request("turn/interrupt", {
        threadId,
        turnId: "turn-none",
      });
      const noTurnMessage = Result.isError(noTurn)
        ? noTurn.error.message
        : panic("an interrupt without a turn was accepted");
      expect(interruptRetryTarget(noTurnMessage, "turn-none")).toBe(
        "turn-none",
      );

      const turnStarted = await client.request("turn/start", {
        threadId,
        input: [{ type: "text", text: "Find the leases.", text_elements: [] }],
      });
      const turnId = v.parse(
        v.object({ turn: v.object({ id: v.string() }) }),
        Result.isOk(turnStarted)
          ? turnStarted.value
          : panic("turn/start failed"),
      ).turn.id;
      session.attach(client);
      // Interrupted at once, as for a turn Codex answers with a start time,
      // before Codex reports the turn started.
      session.begin({
        threadId,
        turnId,
        startedAt: 1,
        continuation: { type: "fresh" },
      });
      const turn = session.turn();
      await turn.interrupt();
      const events: HarnessEvent[] = [];
      for await (const event of turn.events) {
        events.push(event);
      }
      expect(events.at(-1)).toEqual({ type: "turn.interrupted" });
      // Codex took the interrupt and ended the turn itself: the stop came
      // through the protocol, not by ending the process.
      expect(interrupts.at(-1)).toEqual({ ok: true, message: null });
      expect(
        interrupts
          .slice(0, -1)
          .every(
            ({ message }) =>
              message !== null &&
              interruptRetryTarget(message, turnId) === turnId,
          ),
      ).toBe(true);
      expect(completions).toContainEqual(
        expect.objectContaining({
          turn: expect.objectContaining({ id: turnId, status: "interrupted" }),
        }),
      );
      await server.kill();
      const restarted = launchServer();
      if (Result.isError(restarted)) {
        throw restarted.error;
      }
      const next = restarted.value;
      try {
        const ready = await next.request("initialize", {
          clientInfo: { name: "stella", title: "stella", version: "0.0.0" },
          capabilities: { experimentalApi: true, requestAttestation: false },
        });
        expect(Result.isOk(ready)).toBe(true);
        next.notify("initialized");
        const resumed = await openThread(
          observe(next),
          {
            ...input,
            continuation: {
              type: "resume",
              sessionId: harnessSessionId(threadId),
            },
          },
          null,
        );
        if (Result.isError(resumed)) {
          throw resumed.error;
        }
        expect(resumed.value).toMatchObject({
          threadId,
          continuation: { type: "resumed" },
        });
      } finally {
        await next.kill();
      }
    } finally {
      await server.kill();
      await provider.stop(true);
    }
  });

  test("an interrupt naming another turn than the running one names the running one", async () => {
    const provider = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(new ReadableStream({ start: () => undefined }), {
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const codexHome = path.join(root, "mismatch-home");
    const workspaceDir = path.join(root, "mismatch-workspace");
    mkdirSync(codexHome);
    mkdirSync(workspaceDir);
    writeLocalCodexConfig(
      codexHome,
      `http://127.0.0.1:${String(provider.port)}/v1`,
    );
    const turnStartedSignal = Promise.withResolvers<undefined>();
    const started = startAppServer({
      launch: { executable: codex ?? "", args: ["app-server"] },
      protocolLog: PROTOCOL_LOG_OFF,
      detached: createDetached((error) => {
        backgroundErrors.push(error);
      }),
      deadlines: { requestMs: 30_000, terminateMs: 5000 },
      cwd: workspaceDir,
      env: codexEnvironment({ home: root, codexHome }),
      handlers: {
        notification: (method) => {
          if (method === "turn/started") {
            turnStartedSignal.resolve(undefined);
          }
        },
        request: () => undefined,
        violation: () => undefined,
        exit: () => undefined,
      },
    });
    const client = Result.isOk(started)
      ? started.value
      : panic("the app-server did not start");
    try {
      await client.request("initialize", {
        clientInfo: { name: "stella", title: "stella", version: "0.0.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      client.notify("initialized");
      const thread = await client.request("thread/start", {
        cwd: workspaceDir,
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandbox: "read-only",
        config: { projects: {} },
      });
      const threadId = v.parse(
        v.object({ thread: v.object({ id: v.string() }) }),
        Result.isOk(thread) ? thread.value : panic("thread/start failed"),
      ).thread.id;
      const turnStarted = await client.request("turn/start", {
        threadId,
        input: [{ type: "text", text: "Find the leases.", text_elements: [] }],
      });
      const turnId = v.parse(
        v.object({ turn: v.object({ id: v.string() }) }),
        Result.isOk(turnStarted)
          ? turnStarted.value
          : panic("turn/start failed"),
      ).turn.id;
      await turnStartedSignal.promise;
      const other = await client.request("turn/interrupt", {
        threadId,
        turnId: "turn-other",
      });
      const message = Result.isError(other)
        ? other.error.message
        : panic("an interrupt of another turn was accepted");
      expect(interruptRetryTarget(message, "turn-other")).toBe(turnId);
    } finally {
      await client.kill();
      await provider.stop(true);
    }
  });
});
