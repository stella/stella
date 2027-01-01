import { panic, Result } from "better-result";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  FolderNotRemovedError,
  removeFolder,
} from "@stll/concurrency/remove-folder";
import type { Fetcher } from "@stll/fetch";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { Temporal } from "@stll/time";

import {
  AGY_CLI_VERSION,
  FAKE_ACP_CHILD_SESSION,
  FAKE_ACP_MODEL,
  FAKE_ACP_OTHER_MODEL,
  FAKE_ACP_REPLAYED_TEXT,
  FAKE_ACP_RESUMED_SESSION,
  FAKE_ACP_SESSION,
  FAKE_ACP_SOURCE_LINK,
  FAKE_ACP_STRAY_SESSION,
  FAKE_ACP_VERSION,
  type FakeAcpScenario,
} from "../../../scripts/fake-acp-agent";
import { START_FIRST_LIMIT_MS, startFirst } from "../../../scripts/start-first";
import { createStartedTurns } from "../../../scripts/started-turns";
import { PROTOCOL_LOG_OFF } from "../../protocol-log";
import type { HarnessTurn, HarnessTurnInput } from "../adapter";
import {
  harnessBoundary,
  type HarnessEvent,
  harnessSessionId,
} from "../events";
import { HARNESS_TOOL_NAMES } from "../tool-parts";
import {
  type AcpHarnessAdapterOptions,
  createAcpHarnessAdapter,
} from "./adapter";
import { ANTIGRAVITY_CLI } from "./antigravity";
import { CHAT_ANSWERS_MAX, ChatAnswers } from "./chat-answers";
import type { AcpAgentDefinition } from "./definition";
import {
  isSessionBroken,
  markSessionBroken,
  sweepProbeDirs,
} from "./state-dir";

// timeout: each test starts a Bun process for the stand-in agent and waits
// on its exit, which a loaded CI runner can take seconds to schedule.
setDefaultTimeout(30_000);

const FAKE_AGENT = path.join(
  import.meta.dir,
  "../../../scripts/fake-acp-agent.ts",
);
const MCP_TOKEN = "run-token-acp";
const CACHE_DIR = path.join(tmpdir(), "stella-agent-package-cache");

/** Any harness id: the fake stands in for whichever agent a definition names. */
const DEFINITION: AcpAgentDefinition = {
  harness: "opencode",
  displayName: "Fake agent",
  args: () => [],
  environment: ({ configDir }) => ({ FAKE_AGENT_HOME: configDir }),
  removedEnvironment: ["FAKE_AGENT_SECRET"],
  approvalModes: ["ask", "auto"],
  sessionModes: { ask: "default", auto: "accept_edits" },
  storedSignIn: null,
  ownTempDir: false,
  probeCacheMs: 0,
  steers: () => false,
  brokenSession: (message) => message.includes("thinking.signature"),
  webSearchTool: null,
  sourceLinkRedirect: null,
  discardSession: null,
  minimumVersion: null,
};

/** Signed in once `signed-in` is in the agent's state directory. */
const STORED_SIGN_IN = {
  methodId: "fake-login",
  signedIn: (configDir: string) =>
    existsSync(path.join(configDir, "signed-in")),
};

const cleanups: (() => Promise<void> | void)[] = [];
const backgroundErrors: unknown[] = [];
const startedTurns = createStartedTurns();
// timeout: the first start of a program on a computer can take seconds.
beforeAll(async () => {
  await startFirst(["acp"]);
}, START_FIRST_LIMIT_MS);
afterEach(async () => {
  await startedTurns.end();
  expect(backgroundErrors.splice(0)).toEqual([]);
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

type Received = {
  jsonrpc?: string;
  method?: string;
  id?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

const harnessFor = (
  scenario: FakeAcpScenario,
  definition: Partial<AcpAgentDefinition> = {},
  {
    chatAnswers = new ChatAnswers(),
    sourceLinkFetch,
    stdioMcpBridge = null,
    adapterOptions = {},
  }: {
    chatAnswers?: ChatAnswers;
    sourceLinkFetch?: Fetcher;
    stdioMcpBridge?: readonly string[] | null;
    adapterOptions?: Partial<
      Pick<
        AcpHarnessAdapterOptions,
        "onBackgroundError" | "onProcess" | "removeFolder"
      >
    >;
  } = {},
) => {
  const root = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "stella-acp-")),
  );
  cleanups.push(async () => {
    (await removeFolder(root)).unwrap();
  });
  const configDir = path.join(root, "agent-home");
  const workspaceDir = path.join(root, "workspace");
  const unreadableDir = path.join(root, "other-chat");
  const logPath = path.join(root, "fake.log");
  mkdirSync(configDir);
  mkdirSync(workspaceDir);
  const plain = createAcpHarnessAdapter({
    // The fake runs as `bun <script> <scenario>`: the executable is Bun.
    definition: {
      ...DEFINITION,
      ...definition,
      args: () => [FAKE_AGENT, scenario],
    },
    executable: process.execPath,
    configDir,
    environment: {
      PATH: process.env["PATH"] ?? "",
      FAKE_HARNESS_LOG: logPath,
      FAKE_AGENT_SECRET: "must-not-reach-the-agent",
      FAKE_ACP_WORKSPACE: workspaceDir,
      FAKE_ACP_UNREADABLE: unreadableDir,
    },
    clientVersion: "0.9.90",
    gracePeriodMs: 1000,
    requestTimeoutMs: 10_000,
    onBackgroundError: (error) => {
      backgroundErrors.push(error);
    },
    protocolLog: PROTOCOL_LOG_OFF,
    chatAnswers,
    platform: process.platform,
    stdioMcpBridge,
    ...(sourceLinkFetch === undefined ? {} : { sourceLinkFetch }),
    ...adapterOptions,
  });
  const adapter = startedTurns.track(plain);
  const lines = () =>
    readFileSync(logPath, "utf-8")
      .split("\n")
      .filter((line) => line !== "");
  const received = (): Received[] =>
    lines().flatMap((line) => {
      const entry: { received?: Received } = JSON.parse(line);
      return entry.received === undefined ? [] : [entry.received];
    });
  const startup = () => {
    const first: {
      startup: { cwd: string; env: Record<string, string | undefined> };
    } = JSON.parse(lines()[0] ?? "{}");
    return first.startup;
  };
  return {
    adapter,
    logPath,
    configDir,
    workspaceDir,
    unreadableDir,
    received,
    startup,
  };
};

const turnInput = (
  workspaceDir: string,
  overrides: Partial<HarnessTurnInput> = {},
): HarnessTurnInput => ({
  runId: "run-1",
  threadId: "stella-thread-1",
  workspaceDir,
  cacheDir: CACHE_DIR,
  unreadablePaths: [],
  skillFolders: [],
  networkHosts: [],
  toolPath: [],
  model: FAKE_ACP_MODEL,
  reasoningEffort: "medium",
  instructions: "Use the stella MCP server.",
  policy: { network: "open", fs: "workspace", approvals: "ask" },
  mcp: {
    serverName: "stella",
    url: "https://mcp.example.test/mcp",
    token: MCP_TOKEN,
  },
  stellaTools: async () => Result.ok({ all: new Set(), reads: new Set() }),
  browser: null,
  transcript: [
    { role: "user", content: "Find the leases." },
    { role: "assistant", content: "There are two folders." },
    { role: "user", content: "Search both." },
  ],
  inputFiles: [],
  continuation: { type: "fresh" },
  ...overrides,
});

/** A turn at Auto on the other model and effort: the session is configured. */
const CONFIGURED = {
  model: FAKE_ACP_OTHER_MODEL,
  reasoningEffort: "high",
  policy: { network: "open", fs: "workspace", approvals: "auto" },
} as const satisfies Partial<HarnessTurnInput>;

const run = async (
  scenario: FakeAcpScenario,
  options: {
    definition?: Partial<AcpAgentDefinition>;
    chatAnswers?: ChatAnswers;
    sourceLinkFetch?: Fetcher;
    /** Before the turn starts. */
    prepare?: (harness: ReturnType<typeof harnessFor>) => void;
    overrides?: (
      harness: ReturnType<typeof harnessFor>,
    ) => Partial<HarnessTurnInput>;
    onEvent?: (event: HarnessEvent, turn: HarnessTurn) => Promise<void> | void;
  } = {},
) => {
  const { chatAnswers, sourceLinkFetch } = options;
  const harness = harnessFor(scenario, options.definition, {
    ...(chatAnswers === undefined ? {} : { chatAnswers }),
    ...(sourceLinkFetch === undefined ? {} : { sourceLinkFetch }),
  });
  options.prepare?.(harness);
  const started = await harness.adapter.startTurn(
    turnInput(harness.workspaceDir, options.overrides?.(harness)),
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

const ofType = <TType extends HarnessEvent["type"]>(
  events: readonly HarnessEvent[],
  type: TType,
) =>
  events.filter(
    (event): event is Extract<HarnessEvent, { type: TType }> =>
      event.type === type,
  );

describe("ACP adapter over a stdio agent", () => {
  test("probe reports the agent's version, models, efforts and what it can do", async () => {
    const { adapter, received, configDir } = harnessFor("probe");
    const probed = await adapter.probe();
    expect(Result.isOk(probed) ? probed.value : probed.error).toEqual({
      version: FAKE_ACP_VERSION,
      auth: { type: "signed_in", method: "agent", plan: null },
      models: [
        {
          id: FAKE_ACP_MODEL,
          displayName: "Fake Pro",
          isDefault: true,
          reasoningEfforts: ["low", "medium", "high"],
          inputModalities: ["text", "image"],
        },
        {
          id: FAKE_ACP_OTHER_MODEL,
          displayName: "Fake Flash",
          isDefault: false,
          reasoningEfforts: [],
          inputModalities: ["text", "image"],
        },
      ],
      capabilities: [
        "approvals",
        "completion",
        "interrupt",
        "resume",
        "image_input",
      ],
      approvalModes: ["ask", "auto"],
      usageLimit: null,
    });
    const [initialize] = received();
    expect(initialize).toMatchObject({
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "stella", version: "0.9.90" },
      },
    });
    await waitForExternalState({
      description: "the probe's session folder is removed",
      read: () => readdirSync(configDir).length === 0,
    });
  });

  test.each([
    ["an agent that answers", true],
    ["an agent the desktop refuses", false],
  ] as const)(
    "a probe does not wait for a folder that is held: %s",
    async (_name, authorized) => {
      const held = Promise.withResolvers<Result<void, FolderNotRemovedError>>();
      const reported = Promise.withResolvers<unknown>();
      const asked: string[] = [];
      const { adapter, configDir } = harnessFor(
        "probe",
        {},
        {
          adapterOptions: {
            onProcess: async () => authorized,
            removeFolder: async (folder) => {
              asked.push(folder);
              return await held.promise;
            },
            onBackgroundError: (error, context) => {
              reported.resolve({ error, context });
            },
          },
        },
      );
      const probed = await adapter.probe();
      expect(Result.isOk(probed)).toBe(authorized);
      expect(asked).toEqual(
        readdirSync(configDir).map((name) => path.join(configDir, name)),
      );
      expect(asked).toHaveLength(1);

      const error = new FolderNotRemovedError({
        message: "held",
        code: "EBUSY",
        cause: null,
      });
      held.resolve(Result.err(error));
      expect(await reported.promise).toEqual({
        error,
        context: "acp-agent.probe",
      });
    },
  );

  test("a folder that stays is swept by later probes and named once", async () => {
    const errors: unknown[] = [];
    const swept: string[] = [];
    const error = new FolderNotRemovedError({
      message: "held",
      code: "EBUSY",
      cause: null,
    });
    const { adapter, configDir } = harnessFor(
      "probe",
      {},
      {
        adapterOptions: {
          removeFolder: async (folder, options) => {
            if (options?.limitMs !== 0) {
              return await removeFolder(folder, options);
            }
            swept.push(folder);
            return Result.err(error);
          },
          onBackgroundError: (...reported) => {
            errors.push(reported);
          },
        },
      },
    );
    const old = mkdtempSync(path.join(configDir, "probe-"));
    utimesSync(old, 0, 0);
    for (const probes of [1, 2, 3]) {
      // Sequential: each probe is a later one.
      expect(Result.isOk(await adapter.probe())).toBe(true);
      await waitForExternalState({
        description: "the sweep tried the old folder",
        read: () => swept.length === probes,
      });
    }
    expect(swept).toEqual([old, old, old]);
    expect(errors).toEqual([[error, "acp-agent.probe"]]);
  });

  test("no sweep takes a probe's folder before its session is discarded", async () => {
    const swept: unknown[] = [];
    const { adapter, configDir } = harnessFor("probe", {
      discardSession: ({ cwd }) => {
        // As after a day's sleep, with the agent gone.
        utimesSync(cwd, 0, 0);
        swept.push(
          sweepProbeDirs({
            configDir,
            nowMs: Temporal.Now.instant().epochMilliseconds,
            remove: async (dir) => panic(`swept ${dir}`),
          }),
        );
      },
    });
    expect(Result.isOk(await adapter.probe())).toBe(true);
    expect(await Promise.all(swept)).toEqual([[]]);
  });

  test("a probe's session is discarded before its folder is removed", async () => {
    const steps: string[] = [];
    const { adapter } = harnessFor(
      "probe",
      {
        discardSession: ({ cwd }) => {
          steps.push(`discard, folder there: ${String(existsSync(cwd))}`);
        },
      },
      {
        adapterOptions: {
          removeFolder: async (folder) => {
            steps.push("remove");
            return await removeFolder(folder);
          },
        },
      },
    );
    expect(Result.isOk(await adapter.probe())).toBe(true);
    expect(steps).toEqual(["discard, folder there: true", "remove"]);
  });

  test("a limited network is not offered and never starts the agent", async () => {
    const harness = harnessFor("probe");
    const probed = await harness.adapter.probe();
    expect(Result.isOk(probed) && probed.value.capabilities).not.toContain(
      "network_policy",
    );
    expect(Result.isOk(probed)).toBe(true);
    const fresh = harnessFor("probe");
    const started = await fresh.adapter.startTurn(
      turnInput(fresh.workspaceDir, {
        policy: { network: "closed", fs: "workspace", approvals: "ask" },
      }),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "network_policy_unavailable",
    );
    expect(existsSync(fresh.logPath)).toBe(false);
  });

  test("an installed version older than the agent's ACP server is reported, never started", async () => {
    const harness = harnessFor("probe", {
      minimumVersion: { version: "1.5.0", read: async () => "1.3.5" },
    });
    const probed = await harness.adapter.probe();
    expect(Result.isOk(probed) && probed.value).toMatchObject({
      version: "1.3.5",
      auth: { type: "signed_out" },
      models: [],
    });
    expect(existsSync(harness.logPath)).toBe(false);
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "start_rejected",
    );
  });

  test("an installed agent that does not say its version is unavailable, never started", async () => {
    const harness = harnessFor("probe", {
      minimumVersion: { version: "1.5.0", read: async () => null },
    });
    const probed = await harness.adapter.probe();
    expect(Result.isError(probed) && probed.error.reason).toBe(
      "harness_unavailable",
    );
    expect(existsSync(harness.logPath)).toBe(false);
  });

  test("probe reports a signed-out agent without models", async () => {
    const probed = await harnessFor("probe_signed_out").adapter.probe();
    expect(Result.isOk(probed) && probed.value.auth).toEqual({
      type: "signed_out",
    });
  });

  test("probe uses auth/status when advertised and skips session/new when unauthenticated", async () => {
    const harness = harnessFor("probe_auth_status_signed_out");
    const probed = await harness.adapter.probe();
    expect(Result.isOk(probed) && probed.value.auth).toEqual({
      type: "signed_out",
    });
    expect(harness.received().map(({ method }) => method)).toEqual([
      "initialize",
      "auth/status",
    ]);
  });

  test("probe continues to session/new when auth/status reports authenticated", async () => {
    const harness = harnessFor("probe_auth_status_signed_in");
    const probed = await harness.adapter.probe();
    expect(Result.isOk(probed) && probed.value).toMatchObject({
      version: FAKE_ACP_VERSION,
      auth: { type: "signed_in", method: "agent", plan: null },
    });
    expect(Result.isOk(probed) ? probed.value.models.length : 0).toBe(2);
    expect(harness.received().map(({ method }) => method)).toEqual([
      "initialize",
      "auth/status",
      "session/new",
    ]);
  });

  test("probe falls back to session/new when auth/status answers method not found", async () => {
    const harness = harnessFor("probe_auth_status_method_not_found");
    const probed = await harness.adapter.probe();
    expect(Result.isOk(probed) && probed.value.auth).toEqual({
      type: "signed_in",
      method: "agent",
      plan: null,
    });
    expect(harness.received().map(({ method }) => method)).toEqual([
      "initialize",
      "auth/status",
      "session/new",
    ]);
  });

  describe("the member's Antigravity CLI says itself whether it is signed in", () => {
    /** The CLI's definition, minus what reaches outside the test. */
    const agyCli = (scenario: "agy_signed_in" | "agy_signed_out") =>
      harnessFor(
        scenario,
        { ...ANTIGRAVITY_CLI, minimumVersion: null, discardSession: null },
        { stdioMcpBridge: [process.execPath] },
      );

    test("a CLI signed in where stella cannot see (the keychain) probes as signed in", async () => {
      const harness = agyCli("agy_signed_in");
      const probed = await harness.adapter.probe();
      expect(Result.isOk(probed) && probed.value).toMatchObject({
        version: AGY_CLI_VERSION,
        auth: { type: "signed_in", method: "agent" },
      });
      // Asked of a signed-in CLI, `authenticate` would start a new sign-in.
      expect(harness.received().map(({ method }) => method)).toEqual([
        "initialize",
        "session/new",
      ]);
    });

    test("a CLI with no sign-in probes as signed out, and is asked again next time", async () => {
      const harness = agyCli("agy_signed_out");
      const first = await harness.adapter.probe();
      const second = await harness.adapter.probe();
      for (const probed of [first, second]) {
        expect(Result.isOk(probed) && probed.value).toMatchObject({
          version: AGY_CLI_VERSION,
          auth: { type: "signed_out" },
          models: [],
        });
      }
      expect(harness.received().map(({ method }) => method)).toEqual([
        "initialize",
        "session/new",
        "initialize",
        "session/new",
      ]);
    });

    test("a turn on a CLI with no sign-in ends needing a sign-in", async () => {
      const harness = agyCli("agy_signed_out");
      const started = await harness.adapter.startTurn(
        turnInput(harness.workspaceDir),
      );
      expect(Result.isError(started) && started.error.reason).toBe(
        "auth_required",
      );
      expect(
        harness.received().some(({ method }) => method === "authenticate"),
      ).toBe(false);
    });
  });

  test("an agent that takes no MCP servers over HTTP is unavailable", async () => {
    const probed = await harnessFor("probe_no_http").adapter.probe();
    expect(Result.isError(probed) && probed.error.reason).toBe(
      "harness_unavailable",
    );
  });

  test("a turn streams text, reasoning, tool calls and a plan, and completes with usage", async () => {
    const { events, received, startup, workspaceDir, configDir } = await run(
      "turn",
      { overrides: () => CONFIGURED },
    );
    expect(startup().cwd).toBe(workspaceDir);
    expect(startup().env["FAKE_AGENT_HOME"]).toBe(configDir);
    expect(startup().env["FAKE_AGENT_SECRET"]).toBeUndefined();
    const sent = received();
    expect(sent.find(({ method }) => method === "session/new")?.params).toEqual(
      {
        cwd: workspaceDir,
        mcpServers: [
          {
            type: "http",
            name: "stella",
            url: "https://mcp.example.test/mcp",
            headers: [{ name: "Authorization", value: `Bearer ${MCP_TOKEN}` }],
          },
        ],
      },
    );
    expect(
      sent.find(({ method }) => method === "session/set_mode")?.params,
    ).toEqual({
      sessionId: FAKE_ACP_SESSION,
      modeId: "accept_edits",
    });
    expect(
      sent.find(({ method }) => method === "session/set_model")?.params,
    ).toEqual({
      sessionId: FAKE_ACP_SESSION,
      modelId: FAKE_ACP_OTHER_MODEL,
    });
    expect(
      sent.find(({ method }) => method === "session/set_config_option")?.params,
    ).toEqual({
      sessionId: FAKE_ACP_SESSION,
      configId: "thinking",
      value: "high",
    });
    const prompt = sent.find(({ method }) => method === "session/prompt");
    expect(prompt?.params).toEqual({
      sessionId: FAKE_ACP_SESSION,
      prompt: [
        {
          type: "text",
          text: "<stella-instructions>\nUse the stella MCP server.\n</stella-instructions>",
        },
        {
          type: "text",
          text: expect.stringContaining("Current request:\nSearch both."),
        },
      ],
    });

    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(FAKE_ACP_SESSION),
      continuation: { type: "fresh" },
    });
    expect(
      ofType(events, "reasoning.completed").map(({ text }) => text),
    ).toEqual(["Thinking about the leases."]);
    expect(ofType(events, "text.completed").map(({ text }) => text)).toEqual([
      "Looking now.",
      "Done.",
    ]);
    expect(
      ofType(events, "tool.started").map(({ toolCall }) => toolCall),
    ).toEqual([
      {
        id: "call-1",
        name: HARNESS_TOOL_NAMES.commandExecution,
        input: { command: "ls -la" },
      },
      {
        id: "call-2",
        name: HARNESS_TOOL_NAMES.nativeTool,
        input: {
          tool: "Read lease.md",
          detail: { kind: "read", path: "lease.md" },
        },
      },
      {
        id: "call-3",
        name: "search_across_matters",
        input: { query: "lease" },
        servedBy: "stella",
      },
      {
        id: `${FAKE_ACP_SESSION}:plan:1`,
        name: HARNESS_TOOL_NAMES.nativeTool,
        input: {
          tool: "plan",
          detail: { kind: "plan", items: ["Read the lease", "Summarize"] },
        },
      },
    ]);
    const completed = ofType(events, "tool.completed");
    expect(completed.map(({ toolCall }) => toolCall.id)).toEqual([
      "call-1",
      "call-2",
      "call-3",
      `${FAKE_ACP_SESSION}:plan:1`,
    ]);
    expect(completed[0]?.result).toEqual({
      content: JSON.stringify({ exit_code: 0, status: "completed" }),
      status: "succeeded",
      localOutput: { type: "command", output: "a.txt\nb.txt" },
    });
    expect(completed[2]?.result).toEqual({
      content: '{"results":[]}',
      status: "succeeded",
    });
    expect(events.at(-1)).toEqual({
      type: "turn.completed",
      usage: {
        inputTokens: 120,
        cachedInputTokens: 7,
        outputTokens: 30,
        reasoningOutputTokens: 5,
        context: { usedTokens: 5000, windowTokens: 200_000 },
      },
      boundary: null,
    });
  });

  test("a file change keeps each diff as the step's output", async () => {
    const { events, workspaceDir } = await run("edit", {
      overrides: () => CONFIGURED,
    });
    const [edit] = ofType(events, "tool.completed");
    expect(edit?.toolCall).toEqual({
      id: "edit-1",
      name: HARNESS_TOOL_NAMES.fileChange,
      input: {
        changes: [
          { path: path.join(workspaceDir, "notes.md"), kind: "update" },
          { path: path.join(workspaceDir, "new.md"), kind: "add" },
        ],
      },
    });
    expect(edit?.result.localOutput).toEqual({
      type: "diff",
      files: [
        { path: path.join(workspaceDir, "notes.md"), diff: "@@\n-old\n+new" },
        { path: path.join(workspaceDir, "new.md"), diff: "+fresh" },
      ],
    });
  });

  test.each([
    ["ask", [], ["first query", "second query"]],
    ["ask", [{ type: "web_search" }], []],
    ["auto", [], []],
  ] as const)(
    "at %s with the permissions %j its web searches ask about %j",
    async (approvals, granted, expected) => {
      const { events } = await run("web_searches", {
        definition: {
          harness: "antigravity",
          sessionModes: {},
          webSearchTool: ANTIGRAVITY_CLI.webSearchTool,
        },
        overrides: () => ({
          policy: {
            network: "open",
            fs: "workspace",
            approvals,
            agentPermissions: { granted: [...granted], offered: [] },
          },
        }),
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
      expect(
        ofType(events, "approval.requested").map(
          ({ request }) => request.toolCall.input,
        ),
      ).toEqual(expected.map((query) => ({ query })));
      expect(events.at(-1)?.type).toBe("turn.completed");
    },
  );

  test.each([
    {
      name: "Antigravity's sources carry their real addresses",
      sourceLinkRedirect: ANTIGRAVITY_CLI.sourceLinkRedirect,
      source: "https://source.example/page",
      requests: [FAKE_ACP_SOURCE_LINK],
    },
    {
      name: "an agent without a redirect keeps its links, unasked",
      sourceLinkRedirect: null,
      source: FAKE_ACP_SOURCE_LINK,
      requests: [],
    },
  ])("$name", async ({ sourceLinkRedirect, source, requests }) => {
    const asked: string[] = [];
    const { events } = await run("source_link", {
      definition: { sourceLinkRedirect },
      sourceLinkFetch: async (input) => {
        asked.push(new Request(input).url);
        return new Response(null, {
          status: 302,
          headers: { location: "https://source.example/page" },
        });
      },
    });
    const answer = `Open daily ([site](${source})).`;
    expect(ofType(events, "text.completed").map(({ text }) => text)).toEqual([
      answer,
    ]);
    expect(
      ofType(events, "text.delta")
        .map(({ delta }) => delta)
        .join(""),
    ).toBe(answer);
    expect(asked).toEqual([...requests]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  describe("web search allowed in the chat", () => {
    const NOT_STORED = { granted: [], offered: ["web_search"] } as const;
    const STORED = {
      granted: [{ type: "web_search" }],
      offered: ["web_search"],
    } as const;
    const LIMITED = { granted: [], offered: [] } as const;
    const BOTH = ["first query", "second query"];

    /** One turn, on an adapter of its own as each run has; what it asked. */
    const turn = async (
      chatAnswers: ChatAnswers,
      {
        approvals = "ask",
        cacheDir = CACHE_DIR,
        continuation = "resume",
        decision = "approve",
        permissions = NOT_STORED,
        scenario = "web_searches_resumed",
      }: {
        approvals?: HarnessTurnInput["policy"]["approvals"];
        cacheDir?: string;
        continuation?: "resume" | "fork" | "fresh";
        decision?: "approve" | "approve_for_session" | "deny";
        permissions?: typeof NOT_STORED | typeof STORED | typeof LIMITED;
        scenario?: FakeAcpScenario;
      } = {},
    ) => {
      const sessionId = harnessSessionId(FAKE_ACP_RESUMED_SESSION);
      const boundary =
        harnessBoundary("turn-1") ?? panic("A boundary of plain characters");
      const { events } = await run(scenario, {
        chatAnswers,
        definition: {
          harness: "antigravity",
          approvalModes: ["plan", "ask", "auto"],
          sessionModes: {},
          webSearchTool: ANTIGRAVITY_CLI.webSearchTool,
        },
        overrides: () => ({
          cacheDir,
          continuation: {
            resume: { type: "resume", sessionId } as const,
            fork: { type: "fork", sessionId, boundary } as const,
            fresh: { type: "fresh" } as const,
          }[continuation],
          policy: {
            network: "open",
            fs: "workspace",
            approvals,
            agentPermissions: {
              granted: [...permissions.granted],
              offered: [...permissions.offered],
            },
          },
        }),
        onEvent: async (event, running) => {
          if (event.type === "approval.requested") {
            const answered = await running.respond({
              type: "approval",
              requestId: event.request.requestId,
              decision,
            });
            expect(Result.isOk(answered)).toBe(true);
          }
        },
      });
      expect(events.at(-1)?.type).toBe("turn.completed");
      return ofType(events, "approval.requested")
        .map(({ request }) =>
          v.parse(v.object({ query: v.string() }), request.toolCall.input),
        )
        .map(({ query }) => query);
    };

    const allowed = async () => {
      const answers = new ChatAnswers();
      expect(await turn(answers, { decision: "approve_for_session" })).toEqual([
        "first query",
      ]);
      return answers;
    };

    test("holds in the chat's later turns", async () => {
      const answers = await allowed();
      expect(await turn(answers)).toEqual([]);
      expect(await turn(answers)).toEqual([]);
    });

    test("does not reach another chat", async () => {
      const answers = await allowed();
      expect(
        await turn(answers, { cacheDir: `${CACHE_DIR}-other-chat` }),
      ).toEqual(BOTH);
      expect(await turn(answers)).toEqual([]);
    });

    test.each([
      ["a fresh start", "fresh", "web_searches"],
      ["a fork", "fork", "web_searches"],
      ["a session that is gone", "resume", "web_searches_replaced"],
    ] as const)(
      "holds where %s opens a new session in the chat",
      async (_, continuation, scenario) => {
        const answers = await allowed();
        expect(await turn(answers, { continuation, scenario })).toEqual([]);
        expect(await turn(answers)).toEqual([]);
      },
    );

    test("asks again while a limit is set, and holds once it is lifted", async () => {
      const answers = await allowed();
      expect(await turn(answers, { permissions: LIMITED })).toEqual(BOTH);
      expect(await turn(answers)).toEqual([]);
    });

    test("is not used at Plan", async () => {
      const answers = await allowed();
      expect(await turn(answers, { approvals: "plan" })).toEqual(BOTH);
    });

    test.each(["ask", "auto", "plan"] as const)(
      "ends with a turn at %s that carries the stored permission, so removing that asks again",
      async (approvals) => {
        const answers = await allowed();
        await turn(answers, { approvals, permissions: STORED });
        expect(await turn(answers)).toEqual(BOTH);
      },
    );

    test.each([
      ["one search approved", { decision: "approve" }, BOTH],
      ["a refusal", { decision: "deny" }, BOTH],
      ["the stored permission", { permissions: STORED }, []],
      ["a level that searches unasked", { approvals: "auto" }, []],
    ] as const)("is not written by %s", async (_, options, asked) => {
      const answers = new ChatAnswers();
      expect(await turn(answers, options)).toEqual([...asked]);
      expect([...answers.of(CACHE_DIR)]).toEqual([]);
    });

    test("is kept for the chats used last", () => {
      const answers = new ChatAnswers();
      const chat = (index: number) => `/chats/${String(index)}.cache`;
      for (let index = 0; index < CHAT_ANSWERS_MAX; index += 1) {
        answers.allow(chat(index), "web_search");
      }
      // Used again, so the second chat is now the oldest.
      expect(answers.of(chat(0)).size).toBe(1);
      answers.allow(chat(CHAT_ANSWERS_MAX), "web_search");
      expect(
        [0, 1, 2, CHAT_ANSWERS_MAX].map(
          (index) => answers.of(chat(index)).size,
        ),
      ).toEqual([1, 0, 1, 1]);
    });
  });

  test("a permission request goes to the member unless stella can answer it", async () => {
    const { events, received } = await run("permission", {
      overrides: ({ unreadableDir }) => ({
        policy: { network: "open", fs: "workspace", approvals: "ask" },
        unreadablePaths: [unreadableDir],
      }),
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          expect(
            Result.isOk(
              await turn.respond({
                type: "approval",
                requestId: event.request.requestId,
                decision: "deny",
              }),
            ),
          ).toBe(true);
        }
      },
    });
    const [asked] = ofType(events, "approval.requested");
    expect(asked?.request).toEqual({
      requestId: "acp-permission-1",
      kind: "command",
      toolCall: {
        id: "call-rm",
        name: HARNESS_TOOL_NAMES.commandExecution,
        input: { command: "rm -rf build" },
      },
      paths: [],
      fields: [],
      grants: [],
      lasting: { option: "Always allow" },
      toolNamedBy: "agent",
      reason: null,
      // `reject_always` is never offered.
      options: [
        { id: "allow", decision: "approve" },
        { id: "always", decision: "approve_for_session" },
        { id: "reject", decision: "deny" },
      ],
    });
    expect(ofType(events, "approval.requested")).toHaveLength(1);
    const answers = received()
      .filter(
        ({ id }) => typeof id === "string" && id.startsWith("permission-"),
      )
      .map(({ id, result }) => ({ id, result }));
    expect(answers).toEqual([
      {
        id: "permission-1",
        result: { outcome: { outcome: "selected", optionId: "reject" } },
      },
      {
        id: "permission-2",
        result: { outcome: { outcome: "selected", optionId: "allow" } },
      },
      {
        id: "permission-3",
        result: { outcome: { outcome: "selected", optionId: "reject" } },
      },
    ]);
    const declined = ofType(events, "tool.completed").find(
      ({ toolCall }) => toolCall.id === "call-rm",
    );
    expect(declined?.result).toEqual({
      content: JSON.stringify({ status: "declined" }),
      status: "failed",
    });
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a step that may be a stella tool is approved once only", async () => {
    const { events } = await run("unnamed_permission", {
      overrides: () => ({
        stellaTools: async () =>
          Result.ok({ all: new Set(["save_document"]), reads: new Set() }),
      }),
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
      ofType(events, "approval.requested").map(({ request }) => [
        request.toolCall.id,
        request.options.map(({ decision }) => decision),
      ]),
    ).toEqual([
      ["call-no-kind", ["approve", "deny"]],
      ["call-other", ["approve", "deny"]],
      ["call-tool-name", ["approve", "deny"]],
      ["call-edit", ["approve", "approve_for_session", "deny"]],
      ["call-command", ["approve", "approve_for_session", "deny"]],
    ]);
  });

  test("an interrupt cancels the session, withdraws pending requests and ends the turn interrupted", async () => {
    const { events, received } = await run("cancel", {
      onEvent: async (event, turn) => {
        if (event.type === "approval.requested") {
          await turn.interrupt();
        }
      },
    });
    const sent = received();
    expect(
      sent.find(({ method }) => method === "session/cancel")?.params,
    ).toEqual({
      sessionId: FAKE_ACP_SESSION,
    });
    expect(sent.find(({ id }) => id === "permission-1")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(ofType(events, "interaction.resolved")).toHaveLength(1);
    const long = ofType(events, "tool.completed").find(
      ({ toolCall }) => toolCall.id === "call-long",
    );
    expect(long?.result.status).toBe("cancelled");
    expect(events.at(-1)).toEqual({ type: "turn.interrupted" });
  });

  test("a refusal is a failure, not a completed turn", async () => {
    const { events } = await run("refusal");
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "provider_error",
        code: "refusal",
        message: "The agent refused to continue this request.",
      },
    });
  });

  test("a stop reason the protocol does not name fails the turn, never completes it", async () => {
    const { events } = await run("unknown_stop");
    expect(ofType(events, "turn.completed")).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "provider_error", code: "unknown_stop_reason" },
    });
  });

  test("stella takes compaction and notices as session updates, and neither becomes answer text", async () => {
    const { events, received } = await run("compaction_and_notices");
    expect(
      received().find(({ method }) => method === "initialize")?.params,
    ).toMatchObject({
      clientCapabilities: { session: { compaction: {}, notices: {} } },
    });
    expect(ofType(events, "text.completed").map(({ text }) => text)).toEqual([
      "Done.",
    ]);
    expect(ofType(events, "notice")).toEqual([
      { type: "notice", notice: { kind: "agent_notice" } },
    ]);
    expect(JSON.stringify(events)).not.toContain("Summary of the earlier");
    expect(JSON.stringify(events)).not.toContain("/home/member");
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a subagent's child session shows under the subagent's step, and a session never announced is not the turn's", async () => {
    const { events, received } = await run("subagents");
    expect(
      received().find(({ method }) => method === "initialize")?.params,
    ).toMatchObject({ clientCapabilities: { subagents: {} } });
    // The subagent's step sits in the call that started it.
    const step = {
      id: `${FAKE_ACP_CHILD_SESSION}:subagent:1`,
      name: HARNESS_TOOL_NAMES.nativeTool,
      input: {
        tool: "subagent",
        detail: { kind: "subagent", description: "Reads the leases." },
      },
      parentCallId: "task-1",
    };
    expect(
      ofType(events, "tool.started").map(({ toolCall }) => toolCall),
    ).toEqual([
      expect.objectContaining({ id: "task-1" }),
      step,
      expect.objectContaining({
        id: `${FAKE_ACP_CHILD_SESSION}:call-1`,
        parentCallId: step.id,
      }),
    ]);
    // The child's permission request is answered as the turn's own would be.
    expect(
      received()
        .filter(({ id }) => id === "permission-1")
        .map(({ result }) => result),
    ).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }]);
    const completed = ofType(events, "tool.completed");
    expect(completed.map(({ toolCall }) => toolCall.id)).toEqual([
      `${FAKE_ACP_CHILD_SESSION}:call-1`,
      step.id,
      "task-1",
    ]);
    expect(completed.at(1)?.result).toMatchObject({
      status: "succeeded",
      localOutput: {
        type: "conversation",
        entries: [
          { role: "prompt", text: "Read both leases." },
          { role: "message", text: "Both leases end in 2027." },
        ],
      },
    });
    // What the subagent wrote is its step's, never answer text.
    expect(ofType(events, "text.completed").map(({ text }) => text)).toEqual([
      "The leases end in 2027.",
    ]);
    expect(JSON.stringify(events)).not.toContain("stray");
    expect(JSON.stringify(events)).not.toContain(FAKE_ACP_STRAY_SESSION);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a subagent's report that goes on after its step ended shows whole in a step of its own, before the call that started it ends", async () => {
    const { events } = await run("subagent_late_message");
    const first = `${FAKE_ACP_CHILD_SESSION}:subagent:1`;
    const second = `${FAKE_ACP_CHILD_SESSION}:subagent:2`;
    expect(
      ofType(events, "tool.started").map(({ toolCall }) => [
        toolCall.id,
        toolCall.parentCallId,
      ]),
    ).toEqual([
      ["task-1", undefined],
      [first, "task-1"],
      [second, "task-1"],
    ]);
    const completed = ofType(events, "tool.completed");
    expect(
      completed.map(({ toolCall, result }) => [toolCall.id, result.status]),
    ).toEqual([
      [first, "succeeded"],
      [second, "succeeded"],
      ["task-1", "succeeded"],
    ]);
    expect(completed.map(({ result }) => result.localOutput)).toEqual([
      {
        type: "conversation",
        entries: [{ role: "report", text: "Both leases end in 2027." }],
        droppedBytes: 0,
      },
      {
        type: "conversation",
        entries: [
          {
            role: "report",
            text: "Both leases end in 2027. The second one renews for a year.",
          },
        ],
        droppedBytes: 0,
      },
      undefined,
    ]);
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("a subagent that still works when the prompt answers keeps the turn open, and its report shows before the turn completes", async () => {
    const { events } = await run("subagent_after_answer");
    const step = `${FAKE_ACP_CHILD_SESSION}:subagent:1`;
    const completed = ofType(events, "tool.completed");
    expect(
      completed.map(({ toolCall, result }) => [toolCall.id, result.status]),
    ).toEqual([
      ["task-1", "succeeded"],
      [step, "succeeded"],
    ]);
    expect(completed.at(-1)?.result.localOutput).toEqual({
      type: "conversation",
      entries: [{ role: "report", text: "Both leases end in 2027." }],
      droppedBytes: 0,
    });
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  describe("an agent that takes a system prompt", () => {
    const SYSTEM_PROMPT = {
      mode: "append",
      content: [{ type: "text", text: "Use the stella MCP server." }],
    };
    const RESUMED = {
      overrides: (): Partial<HarnessTurnInput> => ({
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_ACP_RESUMED_SESSION),
        },
      }),
    };

    test("gets the instructions appended to its own on session/new, not in the prompt", async () => {
      const { events, received } = await run("system_prompt");
      const sent = received();
      expect(
        sent.find(({ method }) => method === "session/new")?.params,
      ).toMatchObject({ systemPrompt: SYSTEM_PROMPT });
      expect(
        sent.find(({ method }) => method === "session/prompt")?.params,
      ).toEqual({
        sessionId: FAKE_ACP_SESSION,
        prompt: [
          {
            type: "text",
            text: expect.stringContaining("Current request:\nSearch both."),
          },
        ],
      });
      expect(JSON.stringify(sent)).not.toContain("<stella-instructions>");
      expect(events.at(-1)?.type).toBe("turn.completed");
    });

    test("gets this turn's instructions again on session/resume", async () => {
      const { received } = await run("system_prompt_resume", RESUMED);
      const sent = received();
      expect(
        sent.find(({ method }) => method === "session/resume")?.params,
      ).toMatchObject({
        sessionId: FAKE_ACP_RESUMED_SESSION,
        systemPrompt: SYSTEM_PROMPT,
      });
      expect(
        sent.find(({ method }) => method === "session/prompt")?.params,
      ).toEqual({
        sessionId: FAKE_ACP_RESUMED_SESSION,
        prompt: [{ type: "text", text: "Search both." }],
      });
    });

    test("gets this turn's instructions again on session/load", async () => {
      const { received } = await run("system_prompt_load", RESUMED);
      const sent = received();
      expect(
        sent.find(({ method }) => method === "session/load")?.params,
      ).toMatchObject({
        sessionId: FAKE_ACP_RESUMED_SESSION,
        systemPrompt: SYSTEM_PROMPT,
      });
      expect(JSON.stringify(sent)).not.toContain("<stella-instructions>");
    });

    test("an agent without the capability gets no system prompt", async () => {
      const { received } = await run("resume", RESUMED);
      const sent = received();
      expect(
        sent.find(({ method }) => method === "session/resume")?.params,
      ).not.toHaveProperty("systemPrompt");
      expect(
        sent.find(({ method }) => method === "session/prompt")?.params,
      ).toMatchObject({
        prompt: [
          {
            type: "text",
            text: "<stella-instructions>\nUse the stella MCP server.\n</stella-instructions>",
          },
          { type: "text", text: "Search both." },
        ],
      });
    });
  });

  test("a prompt the agent refuses for sign-in fails as auth_required with stella's own words", async () => {
    const { events } = await run("prompt_auth");
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "auth_required",
        message: "Fake agent is not signed in.",
      },
    });
  });

  test("a session the agent refuses for sign-in does not start", async () => {
    const harness = harnessFor("start_auth");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "auth_required",
    );
  });

  test("an agent that exits mid-turn fails it and ends its open steps", async () => {
    const { events } = await run("crash");
    const crashed = ofType(events, "tool.completed").find(
      ({ toolCall }) => toolCall.id === "call-crash",
    );
    expect(crashed?.result.status).toBe("cancelled");
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "harness_exited", exitCode: 3 },
    });
  });

  test("a resumed session gets only the new message", async () => {
    const { events, received } = await run("resume", {
      overrides: () => ({
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_ACP_RESUMED_SESSION),
        },
      }),
    });
    const sent = received();
    expect(
      sent.find(({ method }) => method === "session/resume")?.params,
    ).toMatchObject({
      sessionId: FAKE_ACP_RESUMED_SESSION,
    });
    expect(
      sent.find(({ method }) => method === "session/prompt")?.params,
    ).toMatchObject({
      sessionId: FAKE_ACP_RESUMED_SESSION,
      prompt: [{ type: "text" }, { type: "text", text: "Search both." }],
    });
    expect(events[0]).toMatchObject({ continuation: { type: "resumed" } });
  });

  test("a session the agent no longer has starts anew from the transcript", async () => {
    const { events, received } = await run("resume_missing", {
      overrides: () => ({
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_ACP_RESUMED_SESSION),
        },
      }),
    });
    expect(events[0]).toEqual({
      type: "session.started",
      sessionId: harnessSessionId(FAKE_ACP_SESSION),
      continuation: {
        type: "resume_unavailable",
        reason: "session_not_found",
        message: "Session not found",
      },
    });
    expect(
      received().find(({ method }) => method === "session/prompt")?.params,
    ).toMatchObject({
      prompt: [
        { type: "text" },
        { text: expect.stringContaining("The conversation so far:") },
      ],
    });
  });

  test("a loaded session's replayed history is not part of the turn", async () => {
    const { events } = await run("load", {
      overrides: () => ({
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_ACP_RESUMED_SESSION),
        },
      }),
    });
    const texts = ofType(events, "text.completed").map(({ text }) => text);
    expect(texts).toEqual(["Loaded."]);
    expect(texts).not.toContain(FAKE_ACP_REPLAYED_TEXT);
  });

  test("a stored sign-in is read before the session", async () => {
    const { events, received } = await run("stored_sign_in", {
      definition: { storedSignIn: STORED_SIGN_IN },
      prepare: ({ configDir }) => {
        writeFileSync(path.join(configDir, "signed-in"), "");
      },
    });
    expect(
      received().find(({ method }) => method === "authenticate")?.params,
    ).toEqual({ methodId: "fake-login" });
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("without a stored sign-in the turn does not start the agent", async () => {
    const harness = harnessFor("stored_sign_in", {
      storedSignIn: STORED_SIGN_IN,
    });
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "auth_required",
    );
    expect(existsSync(harness.logPath)).toBe(false);
  });

  test("a stored sign-in the agent refuses probes as signed out", async () => {
    const harness = harnessFor("probe_sign_in_refused", {
      storedSignIn: STORED_SIGN_IN,
    });
    writeFileSync(path.join(harness.configDir, "signed-in"), "");
    const probed = await harness.adapter.probe();
    expect(Result.isOk(probed) && probed.value.auth).toEqual({
      type: "signed_out",
    });
  });

  test("a slow agent's probe stands until its sign-in changes", async () => {
    const harness = harnessFor("probe_stored_sign_in", {
      storedSignIn: STORED_SIGN_IN,
      probeCacheMs: 60_000,
    });
    writeFileSync(path.join(harness.configDir, "signed-in"), "");
    const first = await harness.adapter.probe();
    const second = await harness.adapter.probe();
    expect(Result.isOk(second) && second.value).toEqual(
      Result.isOk(first) && first.value,
    );
    const initializes = () =>
      harness.received().filter(({ method }) => method === "initialize");
    expect(initializes()).toHaveLength(1);
    rmSync(path.join(harness.configDir, "signed-in"));
    const signedOut = await harness.adapter.probe();
    expect(Result.isOk(signedOut) && signedOut.value.auth).toEqual({
      type: "signed_out",
    });
    expect(initializes()).toHaveLength(2);
  });

  test("an agent with a temporary directory of its own gets it removed after it exits", async () => {
    const { startup, configDir } = await run("blank_lines", {
      definition: { ownTempDir: true },
    });
    const name = process.platform === "win32" ? "TEMP" : "TMPDIR";
    const tempDir = startup().env[name] ?? "";
    expect(path.dirname(tempDir)).toBe(path.join(configDir, "stella-tmp"));
    await waitForExternalState({
      description: "the agent's temporary directory is removed",
      read: () => !existsSync(tempDir),
    });
  });

  test("a steering agent takes a message into the running turn", async () => {
    const { events, received } = await run("steer", {
      overrides: () => CONFIGURED,
      definition: { steers: (version) => version === FAKE_ACP_VERSION },
      onEvent: async (event, turn) => {
        if (event.type === "text.delta" && event.delta === "Working.") {
          expect(
            Result.isOk(
              await turn.steer({ inputId: "input-1", text: "Also check B." }),
            ),
          ).toBe(true);
        }
      },
    });
    expect(ofType(events, "input.settled")).toEqual([
      { type: "input.settled", inputId: "input-1", status: "accepted" },
    ]);
    const prompts = received().filter(
      ({ method }) => method === "session/prompt",
    );
    expect(prompts[1]?.params).toEqual({
      sessionId: FAKE_ACP_SESSION,
      prompt: [{ type: "text", text: "Also check B." }],
    });
    expect(ofType(events, "text.completed").map(({ text }) => text)).toEqual([
      "Working.",
      "Steered.",
    ]);
    // One terminal event, after the steered prompt; usage adds both.
    expect(events.filter(({ type }) => type.startsWith("turn."))).toEqual([
      {
        type: "turn.completed",
        usage: {
          inputTokens: 200,
          cachedInputTokens: 7,
          outputTokens: 40,
          reasoningOutputTokens: 5,
          context: null,
        },
        boundary: null,
      },
    ]);
  });

  test("an agent that does not steer leaves the message for the next turn", async () => {
    const { events } = await run("cancel", {
      onEvent: async (event, turn) => {
        if (event.type === "text.delta") {
          expect(
            Result.isOk(
              await turn.steer({ inputId: "input-1", text: "More." }),
            ),
          ).toBe(true);
        }
        if (event.type === "approval.requested") {
          await turn.interrupt();
        }
      },
    });
    expect(ofType(events, "input.settled")).toEqual([
      { type: "input.settled", inputId: "input-1", status: "rejected" },
    ]);
  });

  test("a session the agent can no longer continue is not resumed again", async () => {
    const broken = await run("broken", { overrides: () => CONFIGURED });
    expect(broken.events.at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "provider_error" },
    });
    expect(isSessionBroken(broken.configDir, FAKE_ACP_SESSION)).toBe(true);

    const { events, received } = await run("fresh", {
      prepare: ({ configDir }) => {
        markSessionBroken(configDir, FAKE_ACP_RESUMED_SESSION);
      },
      overrides: () => ({
        ...CONFIGURED,
        continuation: {
          type: "resume",
          sessionId: harnessSessionId(FAKE_ACP_RESUMED_SESSION),
        },
      }),
    });
    expect(received().some(({ method }) => method === "session/resume")).toBe(
      false,
    );
    expect(events[0]).toMatchObject({
      continuation: { type: "resume_unavailable", reason: "resume_rejected" },
    });
  });

  test("blank lines between messages are not protocol violations", async () => {
    const { events } = await run("blank_lines");
    expect(events.at(-1)?.type).toBe("turn.completed");
  });

  test("an approval mode the agent does not run in is refused before it starts", async () => {
    const harness = harnessFor("turn");
    const started = await harness.adapter.startTurn(
      turnInput(harness.workspaceDir, {
        policy: { network: "open", fs: "workspace", approvals: "full_auto" },
      }),
    );
    expect(Result.isError(started) && started.error.reason).toBe(
      "start_rejected",
    );
  });

  test("startCompletion opens a tool-free session and completes with answer text", async () => {
    const harness = harnessFor("blank_lines");
    const startCompletion = harness.adapter.startCompletion;
    expect(startCompletion).toBeDefined();
    if (startCompletion === undefined) {
      return;
    }
    const started = await startCompletion({
      runId: "run-acp-completion-1",
      workspaceDir: harness.workspaceDir,
      model: FAKE_ACP_MODEL,
      reasoningEffort: null,
      instructions: "Answer concisely.",
      transcript: [{ role: "user", content: "Summarize the clause." }],
      inputFiles: [],
      outputSchema: null,
    });
    expect(Result.isOk(started)).toBe(true);
    if (Result.isError(started)) {
      return;
    }
    const events: unknown[] = [];
    for await (const event of started.value.events) {
      events.push(event);
    }
    await started.value.dispose();
    const newSessionReq = harness
      .received()
      .find(({ method }) => method === "session/new");
    expect(newSessionReq?.params).toMatchObject({ mcpServers: [] });
    expect(events.at(-1)).toMatchObject({ type: "turn.completed" });
  });
});
