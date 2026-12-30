import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  ChatAnswers,
  createAcpHarnessAdapter,
  createClaudeCodeHarnessAdapter,
  createCodexHarnessAdapter,
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessTurn,
  type HarnessTurnInput,
  listStellaTools,
} from "@stll/agent-engine";

import {
  listServedMcpToolDefinitions,
  listStaticMcpToolDefinitions,
} from "@/api/mcp/static-tool-definitions";

/**
 * Every tool of the stella MCP server, called by each coding agent at each
 * permission level through its real adapter and a stand-in for its CLI
 * (`packages/agent-engine/scripts/fake-*.ts`), which asks where the pinned
 * release does. What must ask comes from the registry's own `access`, so a
 * new tool is held to it with no edit here.
 */

// timeout: each case starts a Bun process for the stand-in and has it call
// every tool, twice where the harness runs subagents.
setDefaultTimeout(60_000);

const TOKEN = "run-token";
/** Served without annotations, like a tool nothing classifies. */
const UNCLASSIFIED_TOOL = "unclassified_tool";

const registered = [
  ...new Map(
    [
      ...listServedMcpToolDefinitions({
        mode: "default",
        session: { sessionCredentialType: "agent_run" },
      }),
      ...listStaticMcpToolDefinitions("advanced"),
    ].map((tool) => [tool.name, tool]),
  ).values(),
];
const everyTool = [...registered.map(({ name }) => name), UNCLASSIFIED_TOOL];
const mayWrite = [
  ...registered
    .filter(({ access }) => access !== "read")
    .map(({ name }) => name),
  UNCLASSIFIED_TOOL,
];

const ListRequestSchema = v.object({ method: v.literal("tools/list") });

/** The registry's `tools/list`. */
const serveRegistry = () => {
  const tools = [
    ...registered.map(({ name, annotations }) => ({ name, annotations })),
    { name: UNCLASSIFIED_TOOL },
  ];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return new Response(null, { status: 401 });
      }
      v.parse(ListRequestSchema, await request.json());
      return Response.json({ jsonrpc: "2.0", id: 1, result: { tools } });
    },
  });
  return {
    binding: {
      serverName: "stella",
      url: `http://127.0.0.1:${String(server.port)}/mcp`,
      token: TOKEN,
    },
    stop: async () => await server.stop(true),
  };
};

const FAKES = path.join(
  import.meta.dir,
  "../../../../packages/agent-engine/scripts",
);
type AdapterOptions = {
  home: string;
  logPath: string;
  scenario: "every_stella_tool" | "every_stella_tool_kept";
};

const common = ({ logPath }: AdapterOptions) => ({
  environment: { PATH: process.env["PATH"] ?? "", FAKE_HARNESS_LOG: logPath },
  gracePeriodMs: 1000,
  requestTimeoutMs: 20_000,
  onBackgroundError: (error: unknown) => {
    throw error;
  },
  protocolLog: { type: "off" } as const,
});

const launchOf = (fake: string, { scenario }: AdapterOptions) => ({
  executable: process.execPath,
  args: [path.join(FAKES, fake), scenario],
});

const HARNESSES = {
  codex: {
    agents: ["main", "subagent"],
    adapter: (options) =>
      createCodexHarnessAdapter({
        ...common(options),
        launch: launchOf("fake-codex-app-server.ts", options),
        codexHome: options.home,
        clientVersion: "0.0.1",
      }),
  },
  "claude-code": {
    agents: ["main", "subagent"],
    adapter: (options) =>
      createClaudeCodeHarnessAdapter({
        ...common(options),
        launch: launchOf("fake-claude-code-cli.ts", options),
        claudeConfigDir: options.home,
        platform: "darwin",
      }),
  },
  acp: {
    agents: ["main"],
    adapter: (options) =>
      createAcpHarnessAdapter({
        ...common(options),
        definition: {
          harness: "antigravity",
          displayName: "Fake agent",
          args: () => [path.join(FAKES, "fake-acp-agent.ts"), options.scenario],
          environment: () => ({}),
          removedEnvironment: [],
          approvalModes: ["ask", "auto"],
          sessionModes: { ask: "default", auto: "default" },
          storedSignIn: null,
          webSearchTool: null,
          sourceLinkRedirect: null,
          ownTempDir: false,
          probeCacheMs: 0,
          steers: () => false,
          brokenSession: () => false,
          discardSession: null,
          minimumVersion: null,
        },
        executable: process.execPath,
        configDir: options.home,
        clientVersion: "0.0.1",
        chatAnswers: new ChatAnswers(),
        platform: "darwin",
        stdioMcpBridge: null,
      }),
  },
} as const satisfies Record<
  string,
  {
    agents: readonly string[];
    adapter: (options: AdapterOptions) => HarnessAdapter;
  }
>;

/** What asks at each level a harness runs at. */
const CASES = [
  { harness: "codex", approvals: "ask", asks: mayWrite },
  { harness: "codex", approvals: "auto", asks: mayWrite },
  { harness: "codex", approvals: "full_auto", asks: [] },
  { harness: "claude-code", approvals: "plan", asks: everyTool },
  { harness: "claude-code", approvals: "ask", asks: mayWrite },
  { harness: "claude-code", approvals: "auto", asks: mayWrite },
  { harness: "claude-code", approvals: "full_auto", asks: [] },
  { harness: "acp", approvals: "ask", asks: mayWrite },
  { harness: "acp", approvals: "auto", asks: mayWrite },
] as const;

const RanSchema = v.object({
  ran: v.object({ agent: v.string(), tool: v.string() }),
});
const AskedInputSchema = v.object({ called: v.string() });

let registry: ReturnType<typeof serveRegistry>;
let root: string;

beforeAll(() => {
  registry = serveRegistry();
  root = mkdtempSync(path.join(tmpdir(), "stella-tool-approvals-"));
});
afterAll(async () => {
  await registry.stop();
  rmSync(root, { recursive: true, force: true });
});

type ToolCall = { agent: string; tool: string };

const sorted = (calls: readonly ToolCall[]) =>
  calls.map(({ agent, tool }) => `${agent} ${tool}`).toSorted();

/** The calls the stand-in ran. */
const ranTools = (logPath: string) =>
  readFileSync(logPath, "utf-8")
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => {
      const entry = v.safeParse(RanSchema, JSON.parse(line));
      return entry.success ? [entry.output.ran] : [];
    });

type Scenario = Pick<(typeof CASES)[number], "harness" | "approvals">;

/** One harness on a computer of its own, whose turns call every tool. */
const computer = (
  harness: Scenario["harness"],
  scenario: AdapterOptions["scenario"],
) => {
  const dir = mkdtempSync(path.join(root, `${harness}-`));
  const home = path.join(dir, "home");
  const workspaceDir = path.join(dir, "workspace");
  const logPath = path.join(dir, "fake.log");
  mkdirSync(home);
  mkdirSync(workspaceDir);
  const adapter = HARNESSES[harness].adapter({ home, logPath, scenario });
  const startTurn = async (
    approvals: Scenario["approvals"],
    continuation: HarnessTurnInput["continuation"],
  ) => {
    const started = await adapter.startTurn({
      runId: "run-1",
      threadId: "thread-1",
      workspaceDir,
      cacheDir: path.join(dir, "cache"),
      unreadablePaths: [],
      skillFolders: [],
      networkHosts: [],
      toolPath: [],
      model: harness === "acp" ? "fake-model-pro" : "gpt-test",
      reasoningEffort: null,
      instructions: "Use the stella MCP server.",
      policy: { network: "open", fs: "workspace", approvals },
      mcp: registry.binding,
      stellaTools: async () => await listStellaTools(registry.binding),
      browser: null,
      transcript: [{ role: "user", content: "Tidy the matter." }],
      inputFiles: [],
      continuation,
    });
    return Result.isOk(started) ? started.value : panic(started.error.message);
  };
  return { logPath, startTurn };
};

/**
 * What the turn asked. The member allows what `allows`, for as long as the
 * card offers.
 */
const answerTurn = async (
  turn: HarnessTurn,
  allows: (call: ToolCall) => boolean,
) => {
  const asked: ToolCall[] = [];
  const offered = new Set<string>();
  let last: HarnessEvent | null = null;
  for await (const event of turn.events) {
    last = event;
    if (event.type !== "approval.requested") {
      continue;
    }
    const { request } = event;
    expect(request.kind).toBe("mcp_tool");
    // The member sees the call itself: its tool and its arguments.
    const { called: tool } = v.parse(AskedInputSchema, request.toolCall.input);
    expect([tool, `mcp__stella__${tool}`]).toContain(request.toolCall.name);
    const agent = request.toolCall.id.startsWith("main-") ? "main" : "subagent";
    asked.push({ agent, tool });
    for (const { decision } of request.options) {
      offered.add(decision);
    }
    const lasting = request.options.find(
      ({ decision }) => decision === "approve_for_session",
    );
    const answered = await turn.respond({
      type: "approval",
      requestId: request.requestId,
      decision: allows({ agent, tool })
        ? (lasting?.decision ?? "approve")
        : "deny",
    });
    if (Result.isError(answered)) {
      throw answered.error;
    }
  }
  expect(last?.type).toBe("turn.completed");
  return { asked, offered };
};

const byEachAgent = (
  harness: (typeof CASES)[number]["harness"],
  tools: readonly string[],
): ToolCall[] =>
  HARNESSES[harness].agents.flatMap((agent) =>
    tools.map((tool) => ({ agent, tool })),
  );

describe("stella tools in a coding agent on the member's computer", () => {
  test("the registry has tools of each kind, the generic executors included", () => {
    expect(mayWrite).toContain("write_capability");
    expect(mayWrite).toContain("save_matter");
    expect(mayWrite).not.toContain("read_capability");
    expect(mayWrite).not.toContain("list_matters");
    expect(mayWrite.length).toBeLessThan(everyTool.length);
  });

  test("a tool is annotated read-only exactly when its access is read", async () => {
    const listed = await listStellaTools(registry.binding);
    const reads = Result.isOk(listed)
      ? listed.value.reads
      : panic("No tool list");
    expect([...reads].toSorted()).toEqual(
      everyTool.filter((name) => !mayWrite.includes(name)).toSorted(),
    );
  });

  test.each(CASES)(
    "$harness at $approvals asks about exactly the tools the level says, a subagent's included",
    async (scenario) => {
      const allows = ({ tool }: ToolCall) => everyTool.indexOf(tool) % 2 === 0;
      const { logPath, startTurn } = computer(
        scenario.harness,
        "every_stella_tool",
      );
      const turn = await startTurn(scenario.approvals, { type: "fresh" });
      const { asked, offered } = await answerTurn(turn, allows);
      await turn.dispose();
      const ran = ranTools(logPath);
      const mustAsk = new Set<string>(scenario.asks);
      const calls = byEachAgent(scenario.harness, everyTool);
      expect(sorted(asked)).toEqual(
        sorted(calls.filter(({ tool }) => mustAsk.has(tool))),
      );
      // No answer covers a later call.
      expect(offered).not.toContain("approve_for_session");
      // What the member refused never ran, and everything else did.
      expect(sorted(ran)).toEqual(
        sorted(calls.filter((call) => !mustAsk.has(call.tool) || allows(call))),
      );
    },
  );

  test("a stella write approved in plan asks again at Ask in the process Claude Code keeps", async () => {
    const { startTurn } = computer("claude-code", "every_stella_tool_kept");
    const planned = await startTurn("plan", { type: "fresh" });
    const inPlan = await answerTurn(planned, () => true);
    expect(sorted(inPlan.asked)).toEqual(
      sorted(byEachAgent("claude-code", everyTool)),
    );
    const session = await planned.release();
    const next = await startTurn("ask", {
      type: "live",
      session: session ?? panic("The turn did not keep its process."),
    });
    const atAsk = await answerTurn(next, () => true);
    await next.dispose();
    expect(sorted(atAsk.asked)).toEqual(
      sorted(byEachAgent("claude-code", mayWrite)),
    );
  });

  test("a tool list that cannot be read is an error, never an empty list", async () => {
    const listed = await listStellaTools({
      ...registry.binding,
      token: "expired",
    });
    expect(Result.isError(listed)).toBe(true);
  });
});
