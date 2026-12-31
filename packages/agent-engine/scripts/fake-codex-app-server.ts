import { panic } from "better-result";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { pushEach } from "@stll/collections";

import { PACKAGE_CACHE_FOLDERS } from "../src/harness/package-cache";
import { bundledRecommendedVersion } from "../src/harness/recommended-release";
import { browseAsAgent, codexMcpEndpoints } from "./fake-browser";
import { fakeHarnessLog, openFakeHarnessPeer } from "./fake-harness-peer";
import { listedStellaTools } from "./fake-stella-tools";
import {
  FAKE_STELLA_ANSWER,
  FAKE_STELLA_SERVER,
  FAKE_STELLA_STEPS,
  type FakeStellaCall,
} from "./fake-stella-turn";

/**
 * A stand-in for `codex app-server` that replays a handwritten transcript
 * over real stdio, so the adapter's process, framing and protocol handling
 * run unmodified in tests without a model provider. Every message it
 * receives is appended to `$FAKE_HARNESS_LOG` for the test to inspect, and a
 * `turn/start` whose input the real server or its model would refuse ends it
 * with code 96.
 *
 * Usage: `bun scripts/fake-codex-app-server.ts <scenario>`.
 */

/** A notification the client is sent, or a pause. */
type FakeOutput = { notify: string; params: unknown } | { sleep: number };

export type FakeStep =
  /** Wait for the client's next request with this method and answer it. */
  | {
      expect: string;
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
      /** Never answered. */
      unanswered?: true;
    }
  | { notify: string; params: unknown }
  /**
   * Send a server request and wait for the client's response; `wait: false`
   * leaves it outstanding for a later `awaitResponse`.
   */
  | { request: string; params: unknown; id?: string | number; wait?: false }
  | { awaitResponse: true }
  /**
   * The turn takes the message of the last `turn/steer`: Codex reports it as
   * an item once the turn reads it, which may be long after its answer.
   */
  | { takeSteer: true }
  /** Survive SIGTERM, as a server that ignores it would. */
  | { ignoreTerm: true }
  /**
   * Start a long-lived process, as an agent's command does, and log its pid.
   * `in: "own_group"` starts it in a process group of its own, as Codex runs
   * commands; `in: "orphan"` starts it in the background of a shell that
   * exits at once, as `command &` does; `in: "own_session"` starts it in a
   * session of its own, as a daemon leaves its terminal.
   */
  | { spawn: readonly string[]; in?: SpawnPlacement }
  | { raw: string }
  | { sleep: number }
  /**
   * The thread's background terminals from now on, by item id: commands
   * left running past the turn, which `thread/backgroundTerminals/list`
   * reports until they exit or `thread/backgroundTerminals/clean` ends them.
   */
  | { terminals: readonly string[] }
  | { exit: number }
  /**
   * Send these while watching for `turn/interrupt`: one answers it, ends the
   * turn `interrupted` and the scenario. No later step may expect a request.
   */
  | { untilInterrupted: readonly FakeOutput[] }
  /**
   * Play `approved` when the client's answer to the last request approved
   * it (`accept` or `acceptForSession`), `denied` otherwise.
   */
  | {
      byDecision: {
        approved: readonly FakeStep[];
        denied: readonly FakeStep[];
      };
    }
  /**
   * Write `text` to `file` under the working directory, as an agent's edit
   * does on disk, and log the path written.
   */
  | { writeFile: string; text: string }
  /**
   * Browse the fixture library through the browser and stella MCP servers
   * `thread/start` configured, and report each call and the answer.
   */
  | { browse: true }
  /** Call every tool of the stella server `thread/start` configured. */
  | { callStellaTools: true };

/** Requests answered at any time, the script's own steps done or not. */
const ALWAYS_ANSWERED: ReadonlySet<string> = new Set([
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/clean",
  "account/rateLimits/read",
  "skills/list",
  "turn/interrupt",
]);

const InterruptedThreadSchema = v.object({ threadId: v.string() });

/** Unix seconds well after any test runs. */
export const FAKE_FUTURE_RESET = 1_893_456_000;

/** The plan's allowance as Codex reports it, the main window at `used`. */
const planLimits = (usedPercent: number, resetsAt = FAKE_FUTURE_RESET) => ({
  limitId: "codex",
  limitName: null,
  primary: { usedPercent, windowDurationMins: 300, resetsAt },
  secondary: {
    usedPercent: 40,
    windowDurationMins: 10_080,
    resetsAt: resetsAt - 3600,
  },
  credits: null,
  individualLimit: null,
  planType: "plus",
  rateLimitReachedType: null,
});

/** `account/rateLimits/read`, keyed by limit id as current servers do. */
const rateLimitsRead = (codex: object) => ({
  rateLimits: codex,
  rateLimitsByLimitId: {
    codex,
    // Another model's allowance never stands for the plan's.
    "codex-other": { ...planLimits(100), limitId: "codex-other" },
  },
});

/** A background terminal as the app-server lists it. */
const backgroundTerminal = (itemId: string) => ({
  itemId,
  processId: `process-${itemId}`,
  command: "bun run dev",
  cwd: "/workspace",
  osPid: null,
  cpuPercent: null,
  rssKb: null,
});

const userAgent = (version: string) =>
  `stella/${version} (Mac OS 27.0; arm64) test`;
/** The first Codex release a completion runs on. */
export const FAKE_COMPLETION_VERSION = "0.172.0";
/** A version older than the bundled compatibility policy supports. */
export const FAKE_OUTDATED_VERSION = "0.150.0";
export const FAKE_THREAD_ID = "thread-a";
export const FAKE_RESUMED_THREAD_ID = "thread-old";
/** The thread `thread/fork` makes of the resumed one. */
export const FAKE_FORKED_THREAD_ID = "thread-forked";
/** The turn of the resumed thread a fork keeps through. */
export const FAKE_FORK_BOUNDARY = "019a5e1c-7f3d-7c2a-9b4e-2f6d8a1c3e5b";
const FAKE_TURN_ID = "turn-1";
/** The server name the holder registers the browser tools under. */
const FAKE_BROWSER_SERVER = "stella_browser";

const usageLimitError = {
  message: "You've hit your usage limit.",
  codexErrorInfo: "usageLimitExceeded",
  additionalDetails: null,
};

const signedIn = {
  account: { type: "chatgpt", email: null, planType: "plus" },
  requiresOpenaiAuth: false,
};

/** The release the desktop installs, as the app-server reports it. */
export const FAKE_CODEX_VERSION = bundledRecommendedVersion("codex");

export const handshake = (
  account: unknown = signedIn,
  version = FAKE_CODEX_VERSION,
): FakeStep[] => [
  {
    expect: "initialize",
    result: {
      userAgent: userAgent(version),
      codexHome: "/fake-home",
      platformFamily: "unix",
      platformOs: "macos",
    },
  },
  { expect: "account/read", result: account },
];

const turn = (
  status: string,
  error: unknown = null,
  startedAt: number | null = 1,
) => ({
  id: FAKE_TURN_ID,
  items: [],
  status,
  error,
  startedAt,
});

const startTurn = (startedAt: number | null = 1): FakeStep[] => [
  {
    expect: "turn/start",
    result: { turn: turn("inProgress", null, startedAt) },
  },
];

const freshTurn = (startedAt: number | null = 1): FakeStep[] => [
  ...handshake(),
  { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
  ...startTurn(startedAt),
];

/** What a newer Codex could say to a policy it no longer takes by name. */
const FAKE_POLICY_REFUSAL =
  "Invalid request: unknown variant `untrusted`, expected `on-request` or `never`";
const refusal = (message: string) => ({ code: -32_600, message });

/** Codex says what a thread runs at from now on. */
const settingsUpdated = (
  settings: {
    approvalPolicy: string;
    sandbox?: string;
    network?: boolean;
    writable?: readonly string[];
  },
  threadId = FAKE_THREAD_ID,
): FakeStep => ({
  notify: "thread/settings/updated",
  params: {
    threadId,
    threadSettings: {
      approvalPolicy: settings.approvalPolicy,
      approvalsReviewer: "user",
      cwd: process.cwd(),
      sandboxPolicy: {
        type: settings.sandbox ?? "workspaceWrite",
        networkAccess: settings.network ?? false,
        writableRoots: settings.writable ?? [],
        excludeSlashTmp: true,
        excludeTmpdirEnvVar: true,
      },
    },
  },
});
/** Longer than any test waits: only a stop ends it. */
const RUNS_ON = { sleep: 600_000 } as const satisfies FakeStep;

const item = (phase: "started" | "completed", body: object): FakeStep => ({
  notify: `item/${phase}`,
  params: { threadId: FAKE_THREAD_ID, turnId: FAKE_TURN_ID, item: body },
});

const completed = (status = "completed", error: unknown = null): FakeStep => ({
  notify: "turn/completed",
  params: { threadId: FAKE_THREAD_ID, turn: turn(status, error) },
});

const command = (id: string, status: string, extra: object = {}) => ({
  type: "commandExecution",
  id,
  command: "ls",
  cwd: "/workspace",
  status,
  aggregatedOutput: null,
  exitCode: null,
  ...extra,
});

/** Text a native step carries that chat must never show. */
export const FAKE_PRIVATE_TEXT = {
  heredoc: "Tenant owes 4,200 in arrears.",
  diff: "-Rent is due monthly.\n+Rent is due quarterly.",
  explanation: "Working through the private plan",
  subagentPrompt: "Read the lease and list every clause on arrears.",
  subagentText: "Clause 4 covers arrears.",
  subagentThinking: "The arrears clause may be void.",
  subagentReport: "Report: clause 4 caps arrears at 4,200.",
} as const;

/** The thread and turn the subagent of the subagent scenario works on. */
export const FAKE_SUBAGENT_THREAD_ID = "thread-subagent";
const FAKE_SUBAGENT_TURN_ID = "turn-subagent";

/** An item of the subagent's own thread. */
const subagentItem = (
  phase: "started" | "completed",
  body: object,
): FakeStep => ({
  notify: `item/${phase}`,
  params: {
    threadId: FAKE_SUBAGENT_THREAD_ID,
    turnId: FAKE_SUBAGENT_TURN_ID,
    item: body,
  },
});

/** A call to one of the tools an agent manages its subagents with. */
const subagentToolCall = (
  id: string,
  tool: string,
  status: string,
  agents: Readonly<Record<string, string>>,
) => ({
  type: "collabAgentToolCall",
  id,
  tool,
  status,
  senderThreadId: FAKE_THREAD_ID,
  receiverThreadIds: Object.keys(agents),
  prompt: FAKE_PRIVATE_TEXT.subagentPrompt,
  model: null,
  reasoningEffort: null,
  agentsStates: Object.fromEntries(
    Object.entries(agents).map(([threadId, state]) => [
      threadId,
      { status: state, message: FAKE_PRIVATE_TEXT.subagentReport },
    ]),
  ),
});

/** A command longer than chat shows. */
export const FAKE_LONG_COMMAND = `echo ${"y".repeat(400)}`;

/** A connector tool: any MCP server other than the stella binding. */
export const FAKE_MCP_CALL = {
  type: "mcpToolCall",
  id: "call-mcp",
  server: "docs",
  tool: "search",
  arguments: { query: "lease" },
};

/**
 * A stella tool call as Codex reports it: the tool's validated output as
 * `structuredContent`, and its JSON as the one text block
 * (`serializeToolResult`).
 */
const stellaCall = (call: FakeStellaCall, phase: "started" | "completed") => ({
  type: "mcpToolCall",
  id: call.id,
  server: FAKE_STELLA_SERVER,
  tool: call.tool,
  arguments: call.arguments,
  status: phase === "started" ? "inProgress" : "completed",
  result:
    phase === "started"
      ? null
      : {
          content: [{ type: "text", text: JSON.stringify(call.output) }],
          structuredContent: call.output,
        },
  error: null,
});

const agentMessage = (id: string, text: string, extra: object = {}) => ({
  type: "agentMessage",
  id,
  text,
  phase: null,
  memoryCitation: null,
  delivery: null,
  questions: null,
  ...extra,
});

const finalReply = agentMessage("m-final", "The lease expires in May.", {
  phase: "final_answer",
});
const summaryOf = (...items: object[]): FakeStep => ({
  notify: "turn/completed",
  params: {
    threadId: FAKE_THREAD_ID,
    turn: { ...turn("completed"), itemsView: "summary", items },
  },
});

/** The selected model was at capacity: the turn ends and may continue. */
const OVERLOADED = {
  message: "Selected model is at capacity. Please try a different model.",
  codexErrorInfo: "serverOverloaded",
  additionalDetails: null,
};
const CONTINUED_TURN_ID = "turn-2";

const continuedTurn = (status: string, error: unknown = null) => ({
  id: CONTINUED_TURN_ID,
  items: [],
  status,
  error,
  startedAt: 2,
});

/** A continuation: `turn/start` on the same thread, then its outcome. */
const continuation = (outcome: FakeStep[]): FakeStep[] => [
  { expect: "turn/start", result: { turn: continuedTurn("inProgress") } },
  ...outcome,
];

/** What the approval scenarios answer once the command ran. */
const FAKE_APPROVED_ANSWER = "Removed draft.md.";
const FAKE_DENIED_ANSWER = "Left it in place.";
/** What `steered_over_approval` answers the message steered over its request. */
const FAKE_STEERED_OVER_APPROVAL = "Left the draft and checked the annex.";

/** The command the approval scenarios ask to run, and the request for it. */
const removeDraft = (reason: string | null): FakeStep[] => [
  item("started", {
    ...command("call-rm", "inProgress"),
    command: "rm draft.md",
  }),
  {
    request: "item/commandExecution/requestApproval",
    params: {
      kind: "command",
      threadId: FAKE_THREAD_ID,
      turnId: FAKE_TURN_ID,
      itemId: "call-rm",
      startedAtMs: 1,
      environmentId: null,
      reason,
      command: "rm draft.md",
    },
  },
];

/** The command declined, whatever the client answered. */
const draftLeft = (): FakeStep[] => [
  item("completed", {
    ...command("call-rm", "declined"),
    command: "rm draft.md",
  }),
  item("completed", agentMessage("m-2", FAKE_DENIED_ANSWER)),
  completed(),
];

/** A command the harness asks to run, declined, then the turn's answer. */
const commandApproval = (reason: string | null): FakeStep[] => [
  ...freshTurn(),
  ...removeDraft(reason),
  ...draftLeft(),
];

/** The file `writes_file` adds to its working directory, and its text. */
const FAKE_WRITTEN_FILE = {
  path: "notes.md",
  text: "Rent is due quarterly.\n",
} as const;

/** The file `writes_output` hands the member, and its text. */
const FAKE_OUTPUT_FILE = {
  path: "outputs/lease-summary.md",
  text: "The lease ends on 31 March.\n",
} as const;

type WrittenFile = { path: string; text: string };

const fileAdded = ({ path: added, text }: WrittenFile, status: string) => ({
  type: "fileChange",
  id: "call-write",
  changes: [{ path: added, kind: { type: "add" }, diff: `+${text}` }],
  status,
});

/** A turn that writes `file` on disk, as an agent's edit does, then answers. */
const writesFile = (file: WrittenFile, answer: string): FakeStep[] => [
  ...freshTurn(),
  item("started", fileAdded(file, "inProgress")),
  { writeFile: file.path, text: file.text },
  item("completed", fileAdded(file, "completed")),
  item("completed", agentMessage("m-write", answer)),
  completed(),
];

/** The context window the fake reports, as Codex does with its token usage. */
export const FAKE_CONTEXT_WINDOW = 258_400;

/** One request's counts as Codex reports them, totals included. */
const usageBreakdown = (counts: {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}) => ({
  ...counts,
  totalTokens: counts.inputTokens + counts.outputTokens,
  cacheWriteInputTokens: 0,
});

const tokenUsage = (usage: {
  last: object;
  total: object;
  modelContextWindow: number | null;
}): FakeStep => ({
  notify: "thread/tokenUsage/updated",
  params: { threadId: FAKE_THREAD_ID, turnId: FAKE_TURN_ID, tokenUsage: usage },
});

const FAKE_SKILL_PATH = process.env["FAKE_SKILL_PATH"] ?? "/skills/none";

/**
 * A turn out of its plan's limit: the rate limits Codex reports (the main
 * window resetting at `resetsAt`, a Unix time in seconds), a retry, then the
 * failure.
 */
export const usageLimitTurn = (resetsAt = FAKE_FUTURE_RESET): FakeStep[] => [
  ...freshTurn(),
  {
    notify: "account/rateLimits/updated",
    params: { rateLimits: planLimits(100, resetsAt) },
  },
  {
    notify: "error",
    params: {
      threadId: FAKE_THREAD_ID,
      turnId: FAKE_TURN_ID,
      willRetry: true,
      error: {
        message: "Reconnecting",
        codexErrorInfo: null,
        additionalDetails: null,
      },
    },
  },
  completed("failed", usageLimitError),
];

/** Between paced outputs, in milliseconds. */
const FAKE_PACE_MS = Number(process.env["FAKE_CODEX_PACE_MS"] ?? "2000");

const SLOW_TEXT_WORDS = [
  "Lease",
  " one",
  " is",
  " the",
  " office",
  " lease;",
  " lease",
  " two",
  " is",
  " the",
  " warehouse.",
];

const textDelta = (itemId: string, delta: string): FakeOutput => ({
  notify: "item/agentMessage/delta",
  params: { threadId: FAKE_THREAD_ID, turnId: FAKE_TURN_ID, itemId, delta },
});

/** A reply left where it stands once the turn takes a steer. */
const steeredMidMessage = (): FakeStep[] => [
  textDelta("m-1", "Reading "),
  { expect: "turn/steer", result: { turnId: FAKE_TURN_ID } },
  textDelta("m-1", "every lea"),
  { takeSteer: true },
];

/** A dev server the agent started and left running past its yield. */
const devServer = (status: string, extra: object = {}) =>
  command("call-serve", status, { command: "bun run dev", ...extra });

/** An item of the next turn, on the same thread. */
const nextTurnItem = (
  body: object,
  phase: "started" | "completed" = "completed",
): FakeStep => ({
  notify: `item/${phase}`,
  params: { threadId: FAKE_THREAD_ID, turnId: CONTINUED_TURN_ID, item: body },
});

const RESPONSE_COUNTS = usageBreakdown({
  inputTokens: 900,
  cachedInputTokens: 0,
  outputTokens: 20,
  reasoningOutputTokens: 0,
});
/** What Codex reports once a response is complete. */
const RESPONSE_USAGE = {
  last: RESPONSE_COUNTS,
  total: RESPONSE_COUNTS,
  modelContextWindow: FAKE_CONTEXT_WINDOW,
};

const nextTurnUsage: FakeStep = {
  notify: "thread/tokenUsage/updated",
  params: {
    threadId: FAKE_THREAD_ID,
    turnId: CONTINUED_TURN_ID,
    tokenUsage: RESPONSE_USAGE,
  },
};

const nextTurnCompleted: FakeStep = {
  notify: "turn/completed",
  params: { threadId: FAKE_THREAD_ID, turn: continuedTurn("completed") },
};

/** A next turn of one model request, which carries no queued report. */
const nextTurnOfOneRequest: FakeStep[] = [
  { expect: "turn/start", result: { turn: continuedTurn("inProgress") } },
  nextTurnItem(agentMessage("m-one", ""), "started"),
  nextTurnItem(agentMessage("m-one", "The agent is done.")),
  nextTurnUsage,
  nextTurnCompleted,
];

/** A next turn of two: the second carries the reports queued before it. */
const nextTurnOfTwoRequests: FakeStep[] = [
  { expect: "turn/start", result: { turn: continuedTurn("inProgress") } },
  nextTurnItem(command("call-look", "inProgress"), "started"),
  nextTurnUsage,
  nextTurnItem(command("call-look", "completed", { exitCode: 0 })),
  nextTurnItem(agentMessage("m-two", ""), "started"),
  nextTurnItem(agentMessage("m-two", "Clause 4 caps the arrears.")),
  nextTurnUsage,
  nextTurnCompleted,
];

/** A turn of a subagent's thread. */
const agentTurn = (
  threadId: string,
  status: "inProgress" | "completed",
): FakeStep => ({
  notify: status === "inProgress" ? "turn/started" : "turn/completed",
  params: {
    threadId,
    turn: { ...turn(status), id: FAKE_SUBAGENT_TURN_ID },
  },
});

/** A subagent put to work through the first version of Codex's tools. */
const spawnedByCall: FakeStep[] = [
  item(
    "started",
    subagentToolCall("call-spawn", "spawnAgent", "inProgress", {}),
  ),
  item(
    "completed",
    subagentToolCall("call-spawn", "spawnAgent", "completed", {
      [FAKE_SUBAGENT_THREAD_ID]: "pendingInit",
    }),
  ),
];

/** The same through the second, which reports an activity and no call. */
const spawnedByActivity: FakeStep[] = [
  item("completed", {
    type: "subAgentActivity",
    id: "call-spawn",
    kind: "started",
    agentThreadId: FAKE_SUBAGENT_THREAD_ID,
    agentPath: "/root/annex",
  }),
];

/** A turn that ends with its subagent at work, which ends between turns. */
const subagentOutlivesTurn = (spawned: FakeStep[]): FakeStep[] => [
  ...freshTurn(),
  // Its thread may be heard of ahead of the spawn.
  agentTurn(FAKE_SUBAGENT_THREAD_ID, "inProgress"),
  ...spawned,
  item("completed", agentMessage("m-spawn", "An agent reads the lease.")),
  completed(),
  {
    expect: "thread/backgroundTerminals/list",
    result: { data: [], nextCursor: null },
  },
  // Once the process is kept, not while its terminals are listed.
  { sleep: 200 },
  agentTurn(FAKE_SUBAGENT_THREAD_ID, "completed"),
];

/** A subagent's request to run a command, left unanswered by the script. */
const subagentAsks = (id: number): FakeStep => ({
  request: "item/commandExecution/requestApproval",
  id,
  wait: false,
  params: {
    kind: "command",
    threadId: FAKE_SUBAGENT_THREAD_ID,
    turnId: FAKE_SUBAGENT_TURN_ID,
    itemId: `sub-rm-${String(id)}`,
    startedAtMs: 1,
    environmentId: null,
    reason: null,
    command: "rm draft.md",
  },
});

/** The ids of the requests `subagent_asks_past_turn` makes. */
export const FAKE_SUBAGENT_REQUESTS = {
  duringTurn: 2001,
  withTurnEnd: 2002,
  betweenTurns: 2003,
} as const;

/** A subagent of the subagent. */
export const FAKE_NESTED_THREAD_ID = "thread-nested";
const FAKE_OWN_TURN_ID = "turn-own";

/** The main thread starts a turn itself while no turn of the client runs. */
const ownTurnStarts: FakeStep[] = [
  {
    notify: "turn/started",
    params: {
      threadId: FAKE_THREAD_ID,
      turn: { ...turn("inProgress"), id: FAKE_OWN_TURN_ID },
    },
  },
  { expect: "turn/interrupt", result: {} },
];

const ownTurn: FakeStep[] = [
  ...subagentOutlivesTurn(spawnedByActivity),
  ...ownTurnStarts,
];

const fullQueue = { code: -32_001, message: "Server overloaded; retry later." };

const refusedStarts = (
  ...errors: (typeof fullQueue & { data?: unknown })[]
): FakeStep[] => [
  ...handshake(),
  { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
  ...errors.map((error) => ({ expect: "turn/start", error }) as const),
  ...startTurn(),
  completed(),
];

export const FAKE_SCENARIOS = {
  queue_closing: [{ expect: "initialize", error: fullQueue }],
  queue_given_up: [
    { expect: "initialize", error: fullQueue },
    { expect: "initialize", result: {} },
  ],
  queue_full: refusedStarts(fullQueue),
  queue_persistent: refusedStarts(fullQueue, fullQueue, fullQueue),
  queue_null: refusedStarts({ ...fullQueue, data: null }),
  queue_detail: refusedStarts({ ...fullQueue, data: { reason: "busy" } }),
  queue_other: refusedStarts({ ...fullQueue, message: "Busy" }),
  queue_code: refusedStarts({ ...fullQueue, code: -32_002 }),
  /**
   * A subagent still at work when the turn completes ends between turns;
   * then a turn that cannot have read its report, and one that has.
   */
  subagent_outlives_turn: [
    ...subagentOutlivesTurn(spawnedByCall),
    ...nextTurnOfOneRequest,
    ...nextTurnOfTwoRequests,
  ],
  subagent_activity_outlives_turn: [
    ...subagentOutlivesTurn(spawnedByActivity),
    ...nextTurnOfOneRequest,
    ...nextTurnOfTwoRequests,
  ],
  /** A subagent ends while the client asks what the turn left running. */
  subagent_ends_with_turn: [
    ...freshTurn(),
    ...spawnedByActivity,
    completed(),
    { sleep: 200 },
    agentTurn(FAKE_SUBAGENT_THREAD_ID, "completed"),
    ...nextTurnOfTwoRequests,
  ],
  /** A subagent whose report the turn that started it reads. */
  subagent_report_read: [
    ...freshTurn(),
    ...spawnedByActivity,
    item("started", command("call-wait", "inProgress")),
    agentTurn(FAKE_SUBAGENT_THREAD_ID, "completed"),
    tokenUsage(RESPONSE_USAGE),
    item("completed", command("call-wait", "completed", { exitCode: 0 })),
    item("started", agentMessage("m-read", "")),
    item("completed", agentMessage("m-read", "Clause 4 caps the arrears.")),
    completed(),
  ],
  /** A subagent asks as the turn runs, as it ends, and after it. */
  subagent_asks_past_turn: [
    ...freshTurn(),
    ...spawnedByActivity,
    subagentAsks(FAKE_SUBAGENT_REQUESTS.duringTurn),
    completed(),
    subagentAsks(FAKE_SUBAGENT_REQUESTS.withTurnEnd),
    {
      expect: "thread/backgroundTerminals/list",
      result: { data: [], nextCursor: null },
    },
    { sleep: 200 },
    subagentAsks(FAKE_SUBAGENT_REQUESTS.betweenTurns),
  ],
  /** A subagent ends with one of its own at work, and one of its terminals. */
  nested_subagent_outlives_turn: [
    ...freshTurn(),
    ...spawnedByCall,
    subagentItem(
      "completed",
      subagentToolCall("sub-spawn", "spawnAgent", "completed", {
        [FAKE_NESTED_THREAD_ID]: "running",
      }),
    ),
    agentTurn(FAKE_SUBAGENT_THREAD_ID, "completed"),
    completed(),
  ],
  /** The main thread's own turn ends once interrupted; the next one runs. */
  own_turn_ends: [
    ...ownTurn,
    {
      notify: "turn/completed",
      params: {
        threadId: FAKE_THREAD_ID,
        turn: { ...turn("interrupted"), id: FAKE_OWN_TURN_ID },
      },
    },
    ...nextTurnOfTwoRequests,
  ],
  /** The main thread's own turn goes on whatever it is asked. */
  own_turn_goes_on: [...ownTurn, ...nextTurnOfTwoRequests],
  /** It starts one while the next turn is told which models read images. */
  own_turn_during_model_list: [
    ...subagentOutlivesTurn(spawnedByActivity),
    { expect: "model/list", result: { data: [], nextCursor: "more" } },
    ...ownTurnStarts,
    ...nextTurnOfTwoRequests,
  ],
  summary_no_answer: [
    ...freshTurn(),
    summaryOf(
      agentMessage("m-note", "Checking.", { phase: "commentary" }),
      agentMessage("m-question", "Which lease?", { delivery: "async" }),
      agentMessage("m-blank", "  "),
      command("m-tool", "completed"),
    ),
  ],
  summary_only: [...freshTurn(), summaryOf(finalReply)],
  summary_repeated: [
    ...freshTurn(),
    item("completed", finalReply),
    summaryOf(finalReply),
  ],
  summary_partial: [
    ...freshTurn(),
    textDelta(finalReply.id, "The lease"),
    summaryOf(finalReply),
  ],
  summary_mixed: [
    ...freshTurn(),
    summaryOf(
      finalReply,
      agentMessage("m-alt", "Another message."),
      agentMessage("m-note", "Checking.", { phase: "commentary" }),
      agentMessage("m-question", "Which lease?", { delivery: "async" }),
    ),
  ],
  summary_unphased: [
    ...freshTurn(),
    summaryOf(agentMessage("m-legacy", finalReply.text)),
  ],
  /** A streamed answer and nothing else. */
  text: [
    ...freshTurn(),
    {
      notify: "turn/started",
      params: { threadId: FAKE_THREAD_ID, turn: turn("inProgress") },
    },
    textDelta("m-text", "Lease one is the office lease;"),
    textDelta("m-text", " lease two is the warehouse."),
    item(
      "completed",
      agentMessage(
        "m-text",
        "Lease one is the office lease; lease two is the warehouse.",
      ),
    ),
    completed(),
  ],
  /** The local browser canary: a search, a result, a sign-in, a citation. */
  browse: [...freshTurn(), { browse: true }, completed()],
  /** Every stella tool, called by the turn and by a subagent it started. */
  every_stella_tool: [
    ...freshTurn(),
    item(
      "completed",
      subagentToolCall("call-spawn", "spawnAgent", "completed", {
        [FAKE_SUBAGENT_THREAD_ID]: "running",
      }),
    ),
    { callStellaTools: true },
    completed(),
  ],
  /**
   * A turn that leaves a dev server running as a background terminal, then
   * the chat's next turn on the same thread in the same process, during
   * which the server exits.
   */
  /** Codex refuses the approval policy by name, and runs without it. */
  policy_name_refused: [
    ...handshake(),
    { expect: "thread/start", error: refusal(FAKE_POLICY_REFUSAL) },
    { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
    ...startTurn(),
    completed(),
  ],
  /** Without the policy it is refused for another reason. */
  policy_refused_twice: [
    ...handshake(),
    { expect: "thread/start", error: refusal(FAKE_POLICY_REFUSAL) },
    { expect: "thread/start", error: refusal("a policy is required") },
  ],
  /** Refused for a reason that is not the policy. */
  thread_refused: [
    ...handshake(),
    { expect: "thread/start", error: refusal("the model is unknown") },
    { expect: "thread/start", error: refusal("the model is unknown") },
  ],
  resume_policy_name_refused: [
    ...handshake(),
    { expect: "thread/resume", error: refusal(FAKE_POLICY_REFUSAL) },
    {
      expect: "thread/resume",
      result: { thread: { id: FAKE_RESUMED_THREAD_ID } },
    },
    ...startTurn(),
    {
      notify: "turn/completed",
      params: { threadId: FAKE_RESUMED_THREAD_ID, turn: turn("completed") },
    },
  ],
  fork_policy_name_refused: [
    ...handshake(),
    { expect: "thread/fork", error: refusal(FAKE_POLICY_REFUSAL) },
    {
      expect: "thread/fork",
      result: { thread: { id: FAKE_FORKED_THREAD_ID } },
    },
    ...startTurn(),
    {
      notify: "turn/completed",
      params: { threadId: FAKE_FORKED_THREAD_ID, turn: turn("completed") },
    },
  ],
  /** Without the policy, the session keeps the wider one it was stored with. */
  resume_policy_name_refused_stored_wider: [
    ...handshake(),
    { expect: "thread/resume", error: refusal(FAKE_POLICY_REFUSAL) },
    {
      expect: "thread/resume",
      result: {
        thread: { id: FAKE_RESUMED_THREAD_ID },
        approvalPolicy: "on-request",
      },
    },
    { expect: "thread/start", error: refusal(FAKE_POLICY_REFUSAL) },
    { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
    ...startTurn(),
    completed(),
  ],
  /** As above, and a new session is wider too. */
  resume_policy_name_refused_all_wider: [
    ...handshake(),
    { expect: "thread/resume", error: refusal(FAKE_POLICY_REFUSAL) },
    {
      expect: "thread/resume",
      result: {
        thread: { id: FAKE_RESUMED_THREAD_ID },
        approvalPolicy: "on-request",
      },
    },
    { expect: "thread/start", error: refusal(FAKE_POLICY_REFUSAL) },
    {
      expect: "thread/start",
      result: { thread: { id: FAKE_THREAD_ID }, approvalPolicy: "never" },
    },
  ],
  /** Codex reports settings as strict as the turn's, and stricter ones. */
  settings_kept: [
    ...freshTurn(),
    settingsUpdated({ approvalPolicy: "untrusted" }),
    settingsUpdated({ approvalPolicy: "untrusted", sandbox: "readOnly" }),
    // Another thread that is not a subagent of the turn's.
    settingsUpdated({ approvalPolicy: "never" }, "thread-unrelated"),
    item("completed", agentMessage("m-kept", "Two leases.")),
    completed(),
  ],
  settings_widened: [
    ...freshTurn(),
    item("started", command("call-ls", "inProgress")),
    item(
      "completed",
      command("call-ls", "completed", {
        aggregatedOutput: "lease.txt",
        exitCode: 0,
      }),
    ),
    item("completed", agentMessage("m-widened", "I found one lease.")),
    settingsUpdated({ approvalPolicy: "on-request" }),
    RUNS_ON,
  ],
  settings_folder_opened: [
    ...freshTurn(),
    settingsUpdated({ approvalPolicy: "untrusted", writable: ["/opt/added"] }),
    RUNS_ON,
  ],
  settings_network_opened: [
    ...freshTurn(),
    settingsUpdated({ approvalPolicy: "untrusted", network: true }),
    RUNS_ON,
  ],
  settings_unreadable: [
    ...freshTurn(),
    { notify: "thread/settings/updated", params: { threadId: 7 } },
    RUNS_ON,
  ],
  /** Codex opens the thread at a wider policy than it was asked for. */
  opened_wider: [
    ...handshake(),
    {
      expect: "thread/start",
      result: { thread: { id: FAKE_THREAD_ID }, approvalPolicy: "never" },
    },
    ...startTurn(),
    completed(),
  ],
  /** The settings widen after the thread opened and before its first turn. */
  settings_widened_before_turn: [
    ...handshake(),
    settingsUpdated({ approvalPolicy: "never" }),
    { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
    RUNS_ON,
  ],
  /** They widen while `turn/start` is open, and it is never answered. */
  settings_widened_in_start: [
    ...handshake(),
    { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
    { expect: "turn/start", unanswered: true },
    settingsUpdated({ approvalPolicy: "never" }),
    RUNS_ON,
  ],
  /** All in one go with the turn's start: what it did, the change, its end. */
  settings_widened_with_start: [
    ...freshTurn(),
    item("completed", agentMessage("m-early", "I found one lease.")),
    settingsUpdated({ approvalPolicy: "never" }),
    item("completed", agentMessage("m-late", "I changed it.")),
    completed(),
    RUNS_ON,
  ],
  /** They widen in the second turn of a process a dev server keeps. */
  background_terminal_next_widened: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    { terminals: ["call-serve"] },
    completed(),
    {
      expect: "turn/start",
      result: { turn: { id: "turn-2", status: "inProgress", error: null } },
    },
    settingsUpdated({ approvalPolicy: "untrusted" }),
    settingsUpdated({ approvalPolicy: "never" }),
    RUNS_ON,
  ],
  /** They widen between turns, while a dev server keeps the process. */
  background_terminal_widened: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    { terminals: ["call-serve"] },
    completed(),
    {
      expect: "thread/backgroundTerminals/list",
      result: { data: [backgroundTerminal("call-serve")], nextCursor: null },
    },
    // Once the process is kept, not while its terminals are listed.
    { sleep: 200 },
    settingsUpdated({ approvalPolicy: "never" }),
    RUNS_ON,
  ],
  /** They widen as the turn ends, before its process is kept. */
  background_terminal_widened_at_end: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    { terminals: ["call-serve"] },
    completed(),
    settingsUpdated({ approvalPolicy: "never" }),
    { sleep: 100 },
    {
      expect: "thread/backgroundTerminals/list",
      result: { data: [backgroundTerminal("call-serve")], nextCursor: null },
    },
    RUNS_ON,
  ],
  /** A subagent's thread widens; the turn it works for is stopped. */
  subagent_widened: [
    ...freshTurn(),
    // Its thread may be heard of ahead of the spawn.
    settingsUpdated({ approvalPolicy: "never" }, FAKE_SUBAGENT_THREAD_ID),
    ...spawnedByActivity,
    RUNS_ON,
  ],
  background_terminal: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    { terminals: ["call-serve"] },
    item("completed", agentMessage("m-serve", "The server runs.")),
    completed(),
    { expect: "turn/start", result: { turn: continuedTurn("inProgress") } },
    { terminals: [] },
    item("completed", devServer("completed", { exitCode: 0 })),
    nextTurnItem(agentMessage("m-next", "It stopped.")),
    {
      notify: "turn/completed",
      params: { threadId: FAKE_THREAD_ID, turn: continuedTurn("completed") },
    },
  ],
  /** As above, but the next turn runs until it is interrupted. */
  background_terminal_next_waits: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    { terminals: ["call-serve"] },
    completed(),
    { expect: "turn/start", result: { turn: continuedTurn("inProgress") } },
    { expect: "turn/interrupt", result: {} },
    {
      notify: "turn/completed",
      params: { threadId: FAKE_THREAD_ID, turn: continuedTurn("interrupted") },
    },
  ],
  /**
   * A turn that leaves a dev server running and answers the client's list
   * of background terminals late: a stop can arrive after the turn
   * completed and before its process is kept.
   */
  background_terminal_late_list: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    { terminals: ["call-serve"] },
    completed(),
    { sleep: 1000 },
    {
      expect: "thread/backgroundTerminals/list",
      result: { data: [backgroundTerminal("call-serve")], nextCursor: null },
    },
  ],
  /** A dev server left running, and a list of terminals that fails. */
  background_terminal_list_fails: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    completed(),
    {
      expect: "thread/backgroundTerminals/list",
      error: { code: -32_603, message: "Internal error" },
    },
  ],
  /** A dev server left running, and a release without the terminal list. */
  background_terminal_list_unsupported: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    completed(),
    {
      expect: "thread/backgroundTerminals/list",
      error: { code: -32_601, message: "Method not found" },
    },
  ],
  /** As above, but the server exits while the chat waits for its next turn. */
  background_terminal_exits: [
    ...freshTurn(),
    item("started", devServer("inProgress")),
    { terminals: ["call-serve"] },
    completed(),
    {
      expect: "thread/backgroundTerminals/list",
      result: { data: [backgroundTerminal("call-serve")], nextCursor: null },
    },
    // Once the process is kept, not while it is being listed.
    { sleep: 200 },
    { terminals: [] },
    item("completed", devServer("completed", { exitCode: 0 })),
  ],
  /**
   * The shared stella tool calls through the stella MCP binding, step by
   * step: a step's calls all start, then complete. Then an answer.
   */
  stella_tools: [
    ...freshTurn(),
    ...FAKE_STELLA_STEPS.flatMap((step) => [
      ...step.map((call) => item("started", stellaCall(call, "started"))),
      ...step.map((call) => item("completed", stellaCall(call, "completed"))),
    ]),
    item("completed", agentMessage("m-stella", FAKE_STELLA_ANSWER)),
    completed(),
  ],
  /**
   * Harness-native items, kinds Stella drops, a kind newer than the pinned
   * protocol, a registry name that names a different chat tool, and a failed
   * stella call.
   */
  harness_items: [
    ...freshTurn(),
    item("completed", { type: "plan", id: "plan-1", text: "1. Search" }),
    item(
      "completed",
      command("call-grep", "completed", {
        command: "rg lease",
        aggregatedOutput: "notes.md: lease\n",
        exitCode: 0,
      }),
    ),
    item("completed", {
      type: "fileChange",
      id: "call-edit",
      changes: [{ path: "notes.md", kind: { type: "update" }, diff: "+x" }],
      status: "completed",
    }),
    item("completed", {
      type: "webSearch",
      id: "call-web",
      query: "civil code lease",
      action: null,
    }),
    item("completed", { type: "contextCompaction", id: "compact-1" }),
    item("completed", {
      type: "holographicCall",
      id: "future-1",
      payload: "never forwarded",
    }),
    item("completed", {
      type: "mcpToolCall",
      id: "call-read-document",
      server: FAKE_STELLA_SERVER,
      tool: "read_document",
      arguments: { id: "doc-1" },
      status: "completed",
      result: {
        content: [{ type: "text", text: JSON.stringify({ text: "Lease" }) }],
        structuredContent: { text: "Lease" },
      },
      error: null,
    }),
    item("completed", {
      type: "mcpToolCall",
      id: "call-failed",
      server: FAKE_STELLA_SERVER,
      tool: "search_case_law",
      arguments: { query: "" },
      status: "failed",
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: { code: "invalid_input", message: "Query is empty." },
            }),
          },
        ],
      },
      error: null,
    }),
    completed(),
  ],
  /**
   * Subagents and viewed images. One subagent is spawned, runs a command it
   * asks about and views an image on its own thread, is reported ended
   * twice, and is then given more work, which fails; one fails to spawn; one
   * is still at work when the turn ends. The
   * prompt, the subagent's text and reasoning, and its report sit next to
   * the steps stella shows. An item of a thread no spawn named is not the
   * turn's.
   */
  subagent: [
    ...freshTurn(),
    item(
      "started",
      subagentToolCall("call-spawn", "spawnAgent", "inProgress", {}),
    ),
    item(
      "completed",
      subagentToolCall("call-spawn", "spawnAgent", "completed", {
        [FAKE_SUBAGENT_THREAD_ID]: "pendingInit",
      }),
    ),
    subagentItem(
      "completed",
      agentMessage("sub-m-1", FAKE_PRIVATE_TEXT.subagentText),
    ),
    subagentItem("completed", {
      type: "reasoning",
      id: "sub-r-1",
      summary: [FAKE_PRIVATE_TEXT.subagentThinking],
      content: [],
    }),
    subagentItem("started", {
      ...command("sub-rm", "inProgress"),
      command: "rm draft.md",
    }),
    {
      request: "item/commandExecution/requestApproval",
      params: {
        kind: "command",
        threadId: FAKE_SUBAGENT_THREAD_ID,
        turnId: FAKE_SUBAGENT_TURN_ID,
        itemId: "sub-rm",
        startedAtMs: 1,
        environmentId: null,
        reason: null,
        command: "rm draft.md",
      },
    },
    subagentItem("completed", {
      ...command("sub-rm", "completed", { aggregatedOutput: "", exitCode: 0 }),
      command: "rm draft.md",
    }),
    subagentItem("completed", {
      type: "imageView",
      id: "sub-image",
      path: "/workspace/scans/Lease Page 1.png",
    }),
    {
      notify: "item/completed",
      params: {
        threadId: "thread-of-no-spawn",
        turnId: "turn-of-no-spawn",
        item: command("stray", "completed"),
      },
    },
    item("completed", {
      type: "imageView",
      id: "call-image",
      path: "/workspace/scans/cover.png",
    }),
    item(
      "completed",
      subagentToolCall("call-wait", "wait", "completed", {
        [FAKE_SUBAGENT_THREAD_ID]: "completed",
      }),
    ),
    item("completed", {
      type: "subAgentActivity",
      id: "activity-1",
      kind: "completed",
      agentThreadId: FAKE_SUBAGENT_THREAD_ID,
      agentPath: "/root/worker",
    }),
    item(
      "completed",
      subagentToolCall("call-followup", "followupTask", "completed", {
        [FAKE_SUBAGENT_THREAD_ID]: "running",
      }),
    ),
    subagentItem(
      "completed",
      command("sub-ls", "completed", { aggregatedOutput: "", exitCode: 0 }),
    ),
    item(
      "completed",
      subagentToolCall("call-wait-again", "wait", "completed", {
        [FAKE_SUBAGENT_THREAD_ID]: "errored",
      }),
    ),
    item(
      "completed",
      subagentToolCall("call-spawn-failed", "spawnAgent", "failed", {}),
    ),
    item(
      "completed",
      subagentToolCall("call-spawn-open", "spawnAgent", "completed", {
        "thread-subagent-open": "running",
      }),
    ),
    item("completed", agentMessage("m-2", "The lease caps arrears.")),
    completed(),
  ],
  /**
   * Native steps chat names beyond their kind, as the app server reports
   * them: the fields stella shows sit next to text it must never forward.
   */
  native_tools: [
    ...freshTurn(),
    {
      notify: "turn/plan/updated",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        explanation: FAKE_PRIVATE_TEXT.explanation,
        plan: [
          { step: "Read the lease", status: "completed" },
          { step: "Draft the notice", status: "inProgress" },
        ],
      },
    },
    item(
      "completed",
      command("call-heredoc", "failed", {
        command: `/bin/zsh -lc "cat > notes.md <<'EOF'\n${FAKE_PRIVATE_TEXT.heredoc}\nEOF"`,
        aggregatedOutput: "zsh: permission denied",
        exitCode: 1,
      }),
    ),
    item(
      "completed",
      command("call-long", "completed", {
        command: FAKE_LONG_COMMAND,
        aggregatedOutput: "ok",
        exitCode: 0,
      }),
    ),
    item("completed", {
      type: "fileChange",
      id: "call-edit",
      changes: [
        {
          path: "/workspace/drafts/lease.md",
          kind: { type: "update", move_path: null },
          diff: FAKE_PRIVATE_TEXT.diff,
        },
        {
          path: "/workspace/drafts/notice.md",
          kind: { type: "add" },
          diff: FAKE_PRIVATE_TEXT.diff,
        },
        // A move: an update that names where the file went, in a note after
        // the diff too.
        {
          path: "/workspace/drafts/annex.md",
          kind: { type: "update", move_path: "/workspace/final/annex.md" },
          diff: `${FAKE_PRIVATE_TEXT.diff}\n\nMoved to: /workspace/final/annex.md`,
        },
      ],
      status: "completed",
    }),
    {
      notify: "turn/plan/updated",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        explanation: null,
        plan: [
          { step: "Read the lease", status: "completed" },
          { step: "Draft the notice", status: "completed" },
        ],
      },
    },
    // Another turn's plan is not this turn's step.
    {
      notify: "turn/plan/updated",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: "turn-other",
        plan: [{ step: "Elsewhere", status: "pending" }],
      },
    },
    completed(),
  ],
  /** Reasoning, an MCP tool call, a command and a streamed answer. */
  tool_calls: [
    ...freshTurn(),
    {
      notify: "turn/started",
      params: { threadId: FAKE_THREAD_ID, turn: turn("inProgress") },
    },
    item("completed", {
      type: "reasoning",
      id: "r-1",
      summary: ["Searching the matter."],
      content: [],
    }),
    item("started", {
      ...FAKE_MCP_CALL,
      status: "inProgress",
      result: null,
      error: null,
    }),
    item("completed", {
      ...FAKE_MCP_CALL,
      status: "completed",
      result: {
        content: [{ type: "text", text: "2 results" }],
        structuredContent: null,
      },
      error: null,
    }),
    item("started", command("call-cmd", "inProgress")),
    item(
      "completed",
      command("call-cmd", "completed", {
        aggregatedOutput: "notes.md\n",
        exitCode: 0,
      }),
    ),
    // The turn's first model request; the answer below is its second.
    tokenUsage({
      last: usageBreakdown({
        inputTokens: 50,
        cachedInputTokens: 0,
        outputTokens: 10,
        reasoningOutputTokens: 0,
      }),
      total: usageBreakdown({
        inputTokens: 50,
        cachedInputTokens: 0,
        outputTokens: 10,
        reasoningOutputTokens: 0,
      }),
      modelContextWindow: FAKE_CONTEXT_WINDOW,
    }),
    {
      notify: "item/agentMessage/delta",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        itemId: "m-1",
        delta: "Found",
      },
    },
    item("completed", agentMessage("m-1", "Found two leases.")),
    tokenUsage({
      last: usageBreakdown({
        inputTokens: 120,
        cachedInputTokens: 20,
        outputTokens: 30,
        reasoningOutputTokens: 5,
      }),
      total: usageBreakdown({
        inputTokens: 170,
        cachedInputTokens: 20,
        outputTokens: 40,
        reasoningOutputTokens: 5,
      }),
      modelContextWindow: FAKE_CONTEXT_WINDOW,
    }),
    completed(),
  ],
  approval: commandApproval("Deletes a file"),
  /** The command runs when the client approves it and not otherwise. */
  approval_outcome: [
    ...freshTurn(),
    ...removeDraft("Deletes a file"),
    {
      byDecision: {
        approved: [
          item("completed", {
            ...command("call-rm", "completed", {
              aggregatedOutput: "",
              exitCode: 0,
            }),
            command: "rm draft.md",
          }),
          item("completed", agentMessage("m-2", FAKE_APPROVED_ANSWER)),
          completed(),
        ],
        denied: draftLeft(),
      },
    },
  ],
  /** Adds a file to the working directory on disk, as an agent's edit does. */
  writes_file: writesFile(FAKE_WRITTEN_FILE, "Wrote notes.md."),
  /** Adds a file to the folder whose files the member receives. */
  writes_output: writesFile(FAKE_OUTPUT_FILE, "Wrote the lease summary."),
  /** A harness that gives no reason, here as an empty one. */
  approval_without_reason: commandApproval(""),
  blocking_question: [
    ...freshTurn(),
    {
      request: "item/tool/requestUserInput",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        itemId: "ask-1",
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: "law",
            header: "Governing law",
            question: "Which law governs the lease?",
            isOther: false,
            isSecret: false,
            options: [
              { label: "Czech", description: "Czech Civil Code" },
              { label: "Slovak", description: "Slovak Civil Code" },
            ],
          },
        ],
      },
    },
    item("completed", agentMessage("m-3", "Using Czech law.")),
    completed(),
  ],
  question_set: [
    ...freshTurn(),
    {
      request: "item/tool/requestUserInput",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        itemId: "ask-1",
        isBlocking: true,
        autoResolutionMs: null,
        questions: ["law", "term"].map((id) => ({
          id,
          header: id,
          question: `Which ${id}?`,
          isOther: false,
          isSecret: false,
          options: [
            { label: "First", description: "" },
            { label: "Second", description: "" },
          ],
        })),
      },
    },
    completed(),
  ],
  /**
   * Two questions outstanding at once under the ids `7` and `"7"`; the first
   * asks for a secret.
   */
  twin_id_questions: [
    ...freshTurn(),
    {
      request: "item/tool/requestUserInput",
      id: 7,
      wait: false,
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        itemId: "ask-token",
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: "token",
            header: "Access token",
            question: "Paste the registry access token.",
            isOther: false,
            isSecret: true,
            options: null,
          },
        ],
      },
    },
    {
      request: "item/tool/requestUserInput",
      id: "7",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        itemId: "ask-law",
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: "law",
            header: "Governing law",
            question: "Which law governs the lease?",
            isOther: false,
            isSecret: false,
            options: [
              { label: "Czech", description: "Czech Civil Code" },
              { label: "Slovak", description: "Slovak Civil Code" },
            ],
          },
        ],
      },
    },
    { awaitResponse: true },
    item("completed", agentMessage("m-3", "Both answers received.")),
    completed(),
  ],
  /**
   * A first launch too slow to answer `initialize`; a later launch in the
   * same log runs `text` (`LATER_LAUNCH`).
   */
  slow_first_start: [{ sleep: 60_000 }],
  /** A first launch that never says who is signed in; later ones run `text`. */
  slow_first_account: handshake().slice(0, 1),
  /** A first launch that never opens the thread; later ones run `text`. */
  slow_first_thread: handshake(),
  /** Never answers and outlives SIGTERM; says when it is ready to. */
  unresponsive: [
    { ignoreTerm: true },
    { notify: "fake/ready", params: {} },
    { sleep: 60_000 },
  ],
  /** Leaves one process, which moves to its own group soon after SIGTERM. */
  leaves_group_on_term: [
    {
      spawn: [
        "perl",
        "-e",
        "$SIG{TERM} = sub { select(undef, undef, undef, 0.5); setpgrp(0, 0) }; sleep 60 for 1 .. 10",
      ],
    },
    // It starts up before it can answer a signal.
    { sleep: 300 },
    { notify: "fake/ready", params: {} },
  ],
  /**
   * Leaves processes running the ways an agent's commands do, says when they
   * are up, and waits for its client.
   */
  leaves_processes: [
    { spawn: ["/bin/sleep", "600"] },
    { spawn: ["/bin/sleep", "600"], in: "own_group" },
    { spawn: ["/bin/sleep", "600"], in: "orphan" },
    // Signals a process ignores stay ignored across exec.
    { spawn: ["/bin/sh", "-c", "trap '' TERM; exec /bin/sleep 600"] },
    {
      spawn: ["/bin/sh", "-c", "trap '' TERM; exec /bin/sleep 600"],
      in: "own_group",
    },
    { spawn: ["/bin/sleep", "600"], in: "own_session" },
    { notify: "fake/ready", params: {} },
  ],
  async_question: [
    ...freshTurn(),
    item(
      "completed",
      agentMessage("m-4", "Which party do you represent?", {
        delivery: "async",
        questions: [
          {
            title: "Which party do you represent?",
            options: ["Landlord", "Tenant"],
          },
        ],
      }),
    ),
    completed(),
  ],
  /** A running command; the turn takes a steer, then answers it. */
  steered: [
    ...freshTurn(),
    item("started", command("call-long", "inProgress")),
    { expect: "turn/steer", result: { turnId: FAKE_TURN_ID } },
    item(
      "completed",
      command("call-long", "completed", { aggregatedOutput: "", exitCode: 0 }),
    ),
    { takeSteer: true },
    item("completed", agentMessage("m-steer", "Checked the annex as well.")),
    completed(),
  ],
  /**
   * A steer while a reply streams: Codex writes on for a moment, takes the
   * message and leaves the reply there, its item never completed.
   */
  steered_mid_message: [
    ...freshTurn(),
    ...steeredMidMessage(),
    textDelta("m-2", "Only"),
    item("completed", agentMessage("m-2", "Only the garage.")),
    completed(),
  ],
  /** As `steered_mid_message`, but the reply ends before the message is read. */
  steered_as_message_ends: [
    ...freshTurn(),
    textDelta("m-1", "Reading "),
    { expect: "turn/steer", result: { turnId: FAKE_TURN_ID } },
    textDelta("m-1", "every lease."),
    item("completed", agentMessage("m-1", "Reading every lease.")),
    { takeSteer: true },
    item("completed", agentMessage("m-2", "Only the garage.")),
    completed(),
  ],
  /** As `steered_mid_message`, then the model is at capacity. */
  capacity_after_steer: [
    ...freshTurn(),
    ...steeredMidMessage(),
    completed("failed", OVERLOADED),
    ...continuation([
      {
        notify: "item/completed",
        params: {
          threadId: FAKE_THREAD_ID,
          turnId: CONTINUED_TURN_ID,
          item: agentMessage("m-r", "Only the garage."),
        },
      },
      {
        notify: "turn/completed",
        params: { threadId: FAKE_THREAD_ID, turn: continuedTurn("completed") },
      },
    ]),
  ],
  /**
   * The server queues the steer, and the model is at capacity before the turn
   * reads it: nothing of it is in the thread the next turn continues.
   */
  capacity_before_steer_is_read: [
    ...freshTurn(),
    item("started", command("call-long", "inProgress")),
    { expect: "turn/steer", result: { turnId: FAKE_TURN_ID } },
    item("completed", command("call-long", "completed")),
    completed("failed", OVERLOADED),
    ...continuation([
      nextTurnItem(agentMessage("m-r", "Every lease is read.")),
      {
        notify: "turn/completed",
        params: { threadId: FAKE_THREAD_ID, turn: continuedTurn("completed") },
      },
    ]),
  ],
  /** The server queues the steer, and the turn ends before it reads it. */
  steer_never_read: [
    ...freshTurn(),
    item("started", command("call-long", "inProgress")),
    { expect: "turn/steer", result: { turnId: FAKE_TURN_ID } },
    completed("interrupted"),
  ],
  /**
   * A command asks for approval; the member declines it with a message
   * steered into the turn, and the turn answers the message.
   */
  steered_over_approval: [
    ...freshTurn(),
    ...removeDraft("Deletes a file"),
    {
      byDecision: {
        // Approved, the message never follows: the turn answers as
        // `approval_outcome` does.
        approved: [
          item("completed", agentMessage("m-2", FAKE_APPROVED_ANSWER)),
          completed(),
        ],
        denied: [
          { expect: "turn/steer", result: { turnId: FAKE_TURN_ID } },
          item("completed", {
            ...command("call-rm", "declined"),
            command: "rm draft.md",
          }),
          { takeSteer: true },
          item(
            "completed",
            agentMessage("m-steer", FAKE_STEERED_OVER_APPROVAL),
          ),
          completed(),
        ],
      },
    },
  ],
  /** The turn is no longer the active one when the steer arrives. */
  steer_refused: [
    ...freshTurn(),
    item("started", command("call-long", "inProgress")),
    {
      expect: "turn/steer",
      error: { code: -32_600, message: "expected active turn turn-1" },
    },
    item(
      "completed",
      command("call-long", "completed", { aggregatedOutput: "", exitCode: 0 }),
    ),
    completed(),
  ],
  /** A queued turn: `turn/start` has no start time until `turn/started`. */
  interrupt_queued: [
    ...freshTurn(null),
    { sleep: 150 },
    {
      notify: "turn/started",
      params: { threadId: FAKE_THREAD_ID, turn: turn("inProgress") },
    },
    item("started", command("call-long", "inProgress")),
    { expect: "turn/interrupt", result: {} },
    completed("interrupted"),
  ],
  /** The first interrupt lands before Codex registered the turn. */
  interrupt_not_registered: [
    ...freshTurn(),
    item("started", command("call-long", "inProgress")),
    {
      expect: "turn/interrupt",
      error: { code: -32_600, message: "no active turn to interrupt" },
    },
    { expect: "turn/interrupt", result: {} },
    completed("interrupted"),
  ],
  /** Codex runs another turn of the process than the one first named. */
  interrupt_other_turn: [
    ...freshTurn(),
    item("started", command("call-long", "inProgress")),
    {
      expect: "turn/interrupt",
      error: {
        code: -32_600,
        message: "expected active turn id turn-1 but found turn-2",
      },
    },
    { expect: "turn/interrupt", result: {} },
    completed("interrupted"),
  ],
  /** An interrupt refused for any other reason. */
  interrupt_refused: [
    ...freshTurn(),
    item("started", command("call-long", "inProgress")),
    {
      expect: "turn/interrupt",
      error: { code: -32_600, message: "thread not loaded" },
    },
    { sleep: 5000 },
  ],
  /** A read and a command on the skill folder `FAKE_SKILL_PATH` names. */
  reads_skill: [
    ...freshTurn(),
    item("started", {
      ...command("call-read", "inProgress"),
      command: `cat ${FAKE_SKILL_PATH}/SKILL.md`,
    }),
    item("completed", {
      ...command("call-read", "completed", {
        aggregatedOutput: "Licensed commentary.\n",
        exitCode: 0,
      }),
      command: `cat ${FAKE_SKILL_PATH}/SKILL.md`,
    }),
    item("started", command("call-cmd", "inProgress")),
    item(
      "completed",
      command("call-cmd", "completed", {
        aggregatedOutput: "notes.md\n",
        exitCode: 0,
      }),
    ),
    completed(),
  ],
  skills_refused: [
    ...handshake(),
    {
      expect: "skills/list",
      error: { code: -32_600, message: "skills are unavailable" },
    },
  ],
  resume_missing: [
    ...handshake(),
    {
      expect: "thread/resume",
      error: {
        code: -32_600,
        message: `no rollout found for thread id ${FAKE_RESUMED_THREAD_ID}`,
      },
    },
    { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
    ...startTurn(),
    completed(),
  ],
  resume_active_writer: [
    ...handshake(),
    {
      expect: "thread/resume",
      error: {
        code: -32_600,
        message: `thread ${FAKE_RESUMED_THREAD_ID} already has an active writer`,
      },
    },
  ],
  resume_ok: [
    ...handshake(),
    {
      expect: "thread/resume",
      result: { thread: { id: FAKE_RESUMED_THREAD_ID } },
    },
    ...startTurn(),
    {
      notify: "turn/completed",
      params: { threadId: FAKE_RESUMED_THREAD_ID, turn: turn("completed") },
    },
  ],
  /** The thread resumes, and its model refuses the history it holds. */
  resume_history_refused: [
    ...handshake(),
    {
      expect: "thread/resume",
      result: { thread: { id: FAKE_RESUMED_THREAD_ID } },
    },
    ...startTurn(),
    {
      notify: "turn/completed",
      params: {
        threadId: FAKE_RESUMED_THREAD_ID,
        turn: turn("failed", {
          message: "invalid_encrypted_content: could not decrypt history",
          codexErrorInfo: "other",
          additionalDetails: null,
        }),
      },
    },
  ],
  /** The thread resumes, and its turn fails for a reason stella does not know. */
  resume_turn_failed: [
    ...handshake(),
    {
      expect: "thread/resume",
      result: { thread: { id: FAKE_RESUMED_THREAD_ID } },
    },
    ...startTurn(),
    {
      notify: "turn/completed",
      params: {
        threadId: FAKE_RESUMED_THREAD_ID,
        turn: turn("failed", {
          message: "The model could not answer.",
          codexErrorInfo: "other",
          additionalDetails: null,
        }),
      },
    },
  ],
  fork_ok: [
    ...handshake(),
    {
      expect: "thread/fork",
      result: { thread: { id: FAKE_FORKED_THREAD_ID } },
    },
    ...startTurn(),
    {
      notify: "turn/completed",
      params: { threadId: FAKE_FORKED_THREAD_ID, turn: turn("completed") },
    },
  ],
  fork_missing: [
    ...handshake(),
    {
      expect: "thread/fork",
      error: {
        code: -32_600,
        message: `no rollout found for thread id ${FAKE_RESUMED_THREAD_ID}`,
      },
    },
    { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
    ...startTurn(),
    completed(),
  ],
  fork_archived: [
    ...handshake(),
    {
      expect: "thread/fork",
      error: {
        code: -32_600,
        message: `session ${FAKE_RESUMED_THREAD_ID} is archived`,
      },
    },
    { expect: "thread/unarchive", result: {} },
    {
      expect: "thread/fork",
      result: { thread: { id: FAKE_FORKED_THREAD_ID } },
    },
    ...startTurn(),
    {
      notify: "turn/completed",
      params: { threadId: FAKE_FORKED_THREAD_ID, turn: turn("completed") },
    },
  ],
  resume_archived: [
    ...handshake(),
    {
      expect: "thread/resume",
      error: {
        code: -32_600,
        message: `session ${FAKE_RESUMED_THREAD_ID} is archived`,
      },
    },
    { expect: "thread/unarchive", result: {} },
    {
      expect: "thread/resume",
      result: { thread: { id: FAKE_RESUMED_THREAD_ID } },
    },
    ...startTurn(),
    {
      notify: "turn/completed",
      params: { threadId: FAKE_RESUMED_THREAD_ID, turn: turn("completed") },
    },
  ],
  signed_out: handshake({ account: null, requiresOpenaiAuth: true }),
  /** Signed in, at a version the bundled policy refuses. */
  outdated: [
    ...handshake(signedIn, FAKE_OUTDATED_VERSION),
    { expect: "model/list", result: { data: [], nextCursor: null } },
  ],
  auth_expired: [
    ...freshTurn(),
    completed("failed", {
      message: "Your access token could not be refreshed.",
      codexErrorInfo: "unauthorized",
      additionalDetails: null,
    }),
  ],
  usage_limit: usageLimitTurn(),
  /**
   * An answer streamed a word at a time, `FAKE_CODEX_PACE_MS` apart; an
   * interrupt ends it where it got to.
   */
  slow_text: [
    ...freshTurn(),
    {
      notify: "turn/started",
      params: { threadId: FAKE_THREAD_ID, turn: turn("inProgress") },
    },
    {
      untilInterrupted: SLOW_TEXT_WORDS.flatMap((word): FakeOutput[] => [
        { sleep: FAKE_PACE_MS },
        textDelta("m-slow", word),
      ]),
    },
    item("completed", agentMessage("m-slow", SLOW_TEXT_WORDS.join(""))),
    completed(),
  ],
  /** The first limit of a process: no update came before the failure. */
  usage_limit_unannounced: [
    ...freshTurn(),
    completed("failed", usageLimitError),
    {
      expect: "account/rateLimits/read",
      result: rateLimitsRead(planLimits(100)),
    },
  ],
  /** As above, and the account has no plan limits to read (an API key). */
  usage_limit_read_fails: [
    ...freshTurn(),
    completed("failed", usageLimitError),
    {
      expect: "account/rateLimits/read",
      error: {
        code: -32_600,
        message: "codex account authentication required to read rate limits",
      },
    },
  ],
  /** stella's MCP server fails to start after the turn began. */
  stella_mcp_failed: [
    ...freshTurn(),
    {
      notify: "mcpServer/startupStatus/updated",
      params: {
        name: "stella",
        status: "failed",
        error: "connection refused",
        failureReason: null,
        threadId: FAKE_THREAD_ID,
      },
    },
    { sleep: 5000 },
  ],
  /**
   * Codex warns twice about its configuration as it starts, then the
   * browser's direct-call server fails to start; the turn runs on.
   */
  config_warning_browser_failed: [
    ...handshake(),
    {
      notify: "configWarning",
      params: {
        summary:
          "Unknown key `model_reasoning` in /opt/agent-settings/settings.toml",
        details: "line 4, column 1",
      },
    },
    {
      notify: "configWarning",
      params: { summary: "Ignoring profile `work`", details: null },
    },
    { expect: "thread/start", result: { thread: { id: FAKE_THREAD_ID } } },
    ...startTurn(),
    {
      notify: "mcpServer/startupStatus/updated",
      params: {
        name: "stella_browser_direct",
        status: "failed",
        error: "connection refused",
        failureReason: null,
        threadId: FAKE_THREAD_ID,
      },
    },
    completed(),
  ],
  /** A member's own MCP server fails; the turn runs on. */
  other_mcp_failed: [
    ...freshTurn(),
    {
      notify: "mcpServer/startupStatus/updated",
      params: {
        name: "their-notes",
        status: "failed",
        error: "connection refused",
        failureReason: null,
        threadId: FAKE_THREAD_ID,
      },
    },
    completed(),
  ],
  /** A message completes, then the model is at capacity before the next. */
  capacity_retry: [
    ...freshTurn(),
    {
      notify: "item/agentMessage/delta",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        itemId: "m-1",
        delta: "Reading.",
      },
    },
    {
      notify: "item/completed",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        item: agentMessage("m-1", "Reading."),
      },
    },
    completed("failed", OVERLOADED),
    ...continuation([
      {
        notify: "item/completed",
        params: {
          threadId: FAKE_THREAD_ID,
          turnId: CONTINUED_TURN_ID,
          item: agentMessage("m-r", "Recovered."),
        },
      },
      {
        notify: "turn/completed",
        params: { threadId: FAKE_THREAD_ID, turn: continuedTurn("completed") },
      },
    ]),
  ],
  capacity_exhausted: [
    ...freshTurn(),
    completed("failed", OVERLOADED),
    ...Array.from({ length: 5 }, () =>
      continuation([
        {
          notify: "turn/completed",
          params: {
            threadId: FAKE_THREAD_ID,
            turn: continuedTurn("failed", OVERLOADED),
          },
        },
      ]),
    ).flat(),
  ],
  /** The model is at capacity while a message is still streaming. */
  capacity_mid_message: [
    ...freshTurn(),
    {
      notify: "item/agentMessage/delta",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        itemId: "m-1",
        delta: "Readi",
      },
    },
    completed("failed", OVERLOADED),
  ],
  malformed: [...freshTurn(), { raw: "{this is not json" }, { sleep: 5000 }],
  /** One blocking question asking two questions under one id. */
  question_twice_named: [
    ...freshTurn(),
    {
      request: "item/tool/requestUserInput",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        itemId: "ask-twice",
        isBlocking: true,
        autoResolutionMs: null,
        questions: ["Czech", "Slovak"].map((law) => ({
          id: "law",
          header: "Governing law",
          question: `Does ${law} law govern the lease?`,
          isOther: true,
          isSecret: false,
          options: null,
        })),
      },
    },
    { sleep: 5000 },
  ],
  crash: [
    ...freshTurn(),
    item("started", command("call-x", "inProgress")),
    { exit: 3 },
  ],
  /** Requests stella never enables are answered at once, not left pending. */
  unanswerable_requests: [
    ...freshTurn(),
    { request: "future/method", params: {} },
    {
      request: "item/tool/call",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        callId: "dyn-1",
        namespace: null,
        tool: "x",
        arguments: {},
      },
    },
    {
      request: "mcpServer/elicitation/request",
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        serverName: "stella",
        mode: "url",
        _meta: null,
        message: "Open this",
        url: "https://example.test",
        elicitationId: "e-1",
      },
    },
    completed(),
  ],
  probe: [
    ...handshake(),
    {
      expect: "model/list",
      result: {
        data: [
          {
            id: "gpt-test",
            model: "gpt-test",
            displayName: "GPT Test",
            description: "",
            hidden: false,
            isDefault: true,
            supportedReasoningEfforts: [
              { reasoningEffort: "high", description: "" },
              { reasoningEffort: "medium", description: "" },
              { reasoningEffort: "turbo", description: "" },
            ],
            defaultReasoningEffort: "medium",
            inputModalities: ["text", "image"],
          },
        ],
        nextCursor: "page-2",
      },
    },
    {
      expect: "model/list",
      result: {
        data: [
          {
            id: "gpt-hidden",
            model: "gpt-hidden",
            displayName: "Hidden",
            description: "",
            hidden: true,
            isDefault: false,
            supportedReasoningEfforts: [],
            defaultReasoningEffort: "low",
            inputModalities: ["text"],
          },
        ],
        nextCursor: null,
      },
    },
    {
      expect: "account/rateLimits/read",
      result: rateLimitsRead(planLimits(40)),
    },
  ],
  /** Signed in on a release older than the one completions were verified on. */
  probe_pre_completion_release: [
    ...handshake(signedIn, "0.171.0"),
    { expect: "model/list", result: { data: [], nextCursor: null } },
    {
      expect: "account/rateLimits/read",
      result: rateLimitsRead(planLimits(40)),
    },
  ],
  /** Signed in at the first release completions are verified on. */
  probe_completion_release: [
    ...handshake(signedIn, FAKE_COMPLETION_VERSION),
    { expect: "model/list", result: { data: [], nextCursor: null } },
    {
      expect: "account/rateLimits/read",
      result: rateLimitsRead(planLimits(40)),
    },
  ],
  /** The limits cannot be read, as for an account without a plan. */
  probe_limits_unreadable: [
    ...handshake(),
    {
      expect: "account/rateLimits/read",
      error: {
        code: -32_600,
        message: "codex account authentication required to read rate limits",
      },
    },
  ],
  /** The plan's window is spent, and the account has credits to go on. */
  probe_out_of_usage_with_credits: [
    ...handshake(),
    {
      expect: "account/rateLimits/read",
      result: rateLimitsRead({
        ...planLimits(100),
        credits: { hasCredits: true, unlimited: false, balance: "12.50" },
      }),
    },
  ],
  probe_out_of_usage: [
    ...handshake(),
    {
      expect: "account/rateLimits/read",
      result: rateLimitsRead(planLimits(100)),
    },
  ],
} satisfies Record<string, readonly FakeStep[]>;

/** A text-only model, beside `gpt-test`, which reads images too. */
export const FAKE_TEXT_ONLY_MODEL = "gpt-text";

/** What `model/list` answers when a scenario does not script it. */
const TURN_MODELS = {
  data: [
    ["gpt-test", ["text", "image"]],
    [FAKE_TEXT_ONLY_MODEL, ["text"]],
  ].map(([id, inputModalities]) => ({
    id,
    model: id,
    displayName: id,
    description: "",
    hidden: false,
    isDefault: id === "gpt-test",
    supportedReasoningEfforts: [],
    defaultReasoningEffort: "medium",
    inputModalities,
  })),
  nextCursor: null,
};

export type FakeScenario = keyof typeof FAKE_SCENARIOS;

export const isScenario = (name: string): name is FakeScenario =>
  Object.hasOwn(FAKE_SCENARIOS, name);

/** What a scenario runs once the log already holds a launch. */
const LATER_LAUNCH: Partial<Record<FakeScenario, readonly FakeStep[]>> = {
  slow_first_start: FAKE_SCENARIOS.text,
  slow_first_account: FAKE_SCENARIOS.text,
  slow_first_thread: FAKE_SCENARIOS.text,
};

/** How many launches the log recorded before this one. */
const launchesLogged = () => {
  const logPath = process.env["FAKE_HARNESS_LOG"] ?? "";
  return existsSync(logPath)
    ? readFileSync(logPath, "utf-8")
        .split("\n")
        .filter((line) => line.startsWith('{"startup":')).length
    : 0;
};

/** The decision ids that let an approval request's action go ahead. */
const APPROVING_DECISIONS = ["accept", "acceptForSession"] as const;

const DecisionResultSchema = v.looseObject({ decision: v.string() });

/**
 * Play a step that needs no client message: the steps a `byDecision` picks
 * by the client's last response, or a file written on disk (none follow).
 */
const playLocally = (
  step: Extract<FakeStep, { byDecision: unknown } | { writeFile: string }>,
  lastResponse: Readonly<Record<string, unknown>> | null,
  log: (entry: object) => void,
): readonly FakeStep[] => {
  if ("writeFile" in step) {
    const written = path.resolve(process.cwd(), step.writeFile);
    mkdirSync(path.dirname(written), { recursive: true });
    writeFileSync(written, step.text);
    log({ wrote: written });
    return [];
  }
  const decision = v.safeParse(DecisionResultSchema, lastResponse?.["result"]);
  const decided = decision.success ? decision.output.decision : null;
  log({ decision: decided });
  return APPROVING_DECISIONS.some((id) => id === decided)
    ? step.byDecision.approved
    : step.byDecision.denied;
};

const IncomingSchema = v.looseObject({
  id: v.optional(v.union([v.string(), v.number()])),
  method: v.optional(v.string()),
});

/**
 * `turn/start` as the app-server's `TurnStartParams` and `UserInput` define
 * them. An image is a data URL in a format the models read.
 */
const TurnStartParamsSchema = v.looseObject({
  threadId: v.string(),
  input: v.array(
    v.variant("type", [
      v.strictObject({
        type: v.literal("text"),
        text: v.string(),
        text_elements: v.optional(v.array(v.unknown())),
      }),
      v.strictObject({
        type: v.literal("image"),
        url: v.pipe(
          v.string(),
          v.regex(
            /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/u,
          ),
        ),
      }),
      v.strictObject({ type: v.literal("localImage"), path: v.string() }),
    ]),
  ),
});

/**
 * `turn/steer` as the app-server's `TurnSteerParams` defines it: the input of
 * a `turn/start`, for the turn `expectedTurnId` names.
 */
const TurnSteerParamsSchema = v.looseObject({
  ...TurnStartParamsSchema.entries,
  expectedTurnId: v.string(),
  /** The client's own id for the message, named again by its item. */
  clientUserMessageId: v.nullish(v.string()),
});

/** The steer as the item Codex reports once the turn reads the message. */
const takenSteer = (params: unknown): FakeStep[] => {
  const { clientUserMessageId, input } = v.parse(TurnSteerParamsSchema, params);
  const message = {
    type: "userMessage",
    id: "item-steer",
    clientId: clientUserMessageId ?? null,
    content: input,
  };
  return [item("started", message), item("completed", message)];
};

/** The requests whose params the fake checks against the app-server's shape. */
const CHECKED_PARAMS: Readonly<Partial<Record<string, v.GenericSchema>>> = {
  "turn/start": TurnStartParamsSchema,
  "turn/steer": TurnSteerParamsSchema,
};

/** Whether a request's params lack the shape the app-server would require. */
const refusesParams = (method: string, params: unknown) => {
  const schema = CHECKED_PARAMS[method];
  return schema !== undefined && !v.is(schema, params);
};

type SpawnPlacement = "own_group" | "orphan" | "own_session";

/** Start `argv` the way `placement` says; its pid. */
const spawnLongLived = async (
  argv: readonly string[],
  placement: SpawnPlacement | undefined,
) => {
  const quiet = {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  } as const;
  switch (placement) {
    case undefined:
    case "own_session":
      return Bun.spawn([...argv], {
        ...quiet,
        detached: placement === "own_session",
      }).pid;
    case "own_group":
      return Bun.spawn(
        ["perl", "-e", "setpgrp(0, 0); exec @ARGV", ...argv],
        quiet,
      ).pid;
    case "orphan": {
      const shell = Bun.spawn(
        [
          "/bin/sh",
          "-c",
          '"$@" </dev/null >/dev/null 2>&1 & echo "$!"',
          "orphan",
          ...argv,
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      );
      const pid = Number((await new Response(shell.stdout).text()).trim());
      await shell.exited;
      return pid;
    }
    default:
      placement satisfies never;
      return panic("Unknown spawn placement");
  }
};

const SkillsParamsSchema = v.looseObject({
  extraRoots: v.optional(v.array(v.string())),
  cwds: v.optional(v.array(v.string())),
});

/** Every `SKILL.md` under a root, however deep and through any link. */
const skillFilesUnder = (root: string, depth = 0): string[] =>
  // A link to a file is followed like Codex follows it, but holds no folder.
  depth > 8 || !existsSync(root) || !statSync(root).isDirectory()
    ? []
    : readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
        const entryPath = path.join(root, entry.name);
        if (entry.name === "SKILL.md") {
          return [entryPath];
        }
        return entry.isDirectory() || entry.isSymbolicLink()
          ? skillFilesUnder(entryPath, depth + 1)
          : [];
      });

const FAKE_SYSTEM_SKILL = "/fake-home/skills/.system/imagegen/SKILL.md";

/**
 * Skill discovery as Codex does it, on the real filesystem: its own skills, the
 * roots this process was given, the member's own `~/.agents/skills`, and
 * whatever the working directory holds in its `.agents/skills`.
 */
export const skillDiscovery = () => {
  let roots: string[] = [];
  const home = process.env["HOME"];
  return {
    answer: (method: string | undefined, params: unknown): object | null => {
      const parsed = v.parse(SkillsParamsSchema, params ?? {});
      if (method === "skills/extraRoots/set") {
        roots = [...(parsed.extraRoots ?? [])];
        return {};
      }
      if (method !== "skills/list") {
        return null;
      }
      const user = [
        ...roots,
        ...(home === undefined ? [] : [path.join(home, ".agents", "skills")]),
      ].flatMap((root) => skillFilesUnder(root));
      return {
        data: (parsed.cwds ?? []).map((cwd) => ({
          cwd,
          errors: [],
          skills: [
            { path: FAKE_SYSTEM_SKILL, scope: "system" },
            ...user.map((file) => ({ path: file, scope: "user" })),
            ...skillFilesUnder(path.join(cwd, ".agents", "skills")).map(
              (file) => ({ path: file, scope: "repo" }),
            ),
          ],
        })),
      };
    },
  };
};

/** The client's requests and its responses to ours, read from stdin. */
export const openCodexPeer = (log: (entry: object) => void) =>
  openFakeHarnessPeer({
    schema: IncomingSchema,
    queueOf: (message) => {
      if (message.method === undefined) {
        return "responses";
      }
      // A notification from the client needs no answer.
      return message.id === undefined ? null : "requests";
    },
    log,
  });

type CodexPeer = ReturnType<typeof openCodexPeer>;

/**
 * A real server exits once its client closes stdin. Until then it still
 * answers what it answers at any time; anything else stays unanswered, as
 * the script left it.
 */
const answerUntilClosed = async (
  { take, write }: Pick<CodexPeer, "take" | "write">,
  answer: (method: string | undefined, params: unknown) => object | null,
) => {
  for (;;) {
    // await-in-loop: one request at a time, in the order they arrived.
    const message = await take("requests");
    if (message === null) {
      return;
    }
    const result = ALWAYS_ANSWERED.has(message.method ?? "")
      ? answer(message.method, message["params"])
      : null;
    if (result !== null) {
      write({ id: message.id, result });
    }
  }
};

/** Exits when `message` is not the request a step scripted, or is one the
 *  pinned protocol refuses. */
const exitUnlessExpected = (
  message: { method?: string | undefined; [key: string]: unknown },
  expected: string,
  log: (entry: object) => void,
) => {
  if (message.method !== expected) {
    log({ unexpected: message.method, wanted: expected });
    process.exit(97);
  }
  if (refusesParams(message.method, message["params"])) {
    log({ refusedInput: message.method });
    process.exit(96);
  }
};

/** Answer the request a step scripted, unless it leaves it open. */
const answerExpected = (
  message: { id?: string | number | undefined; [key: string]: unknown },
  step: Extract<FakeStep, { expect: string }>,
  write: CodexPeer["write"],
) => {
  if (step.unanswered === true) {
    return;
  }
  write(
    step.error === undefined
      ? {
          id: message.id,
          result: threadReply(message["params"], step.result ?? {}),
        }
      : { id: message.id, error: step.error },
  );
};

type PlayBrowseOptions = {
  /** The `thread/start` params, which configure the MCP servers. */
  threadStart: unknown;
  write: CodexPeer["write"];
  log: (entry: object) => void;
};

/** The `browse` step: each call the agent made, then its answer. */
const playBrowse = async ({ threadStart, write, log }: PlayBrowseOptions) => {
  const browsed = await browseAsAgent({
    browserServer: FAKE_BROWSER_SERVER,
    endpoints: codexMcpEndpoints(threadStart),
    stellaServer: FAKE_STELLA_SERVER,
  });
  // Kept on this computer, for the test to see what the agent read.
  log({ pageCanaries: browsed.read });
  if (browsed.notes !== undefined) {
    log({ readScenario: browsed.notes });
  }
  if (browsed.continued !== undefined) {
    log({ continuedScenario: browsed.continued });
  }
  const notifyItem = (phase: "started" | "completed", body: object) => {
    write({
      method: `item/${phase}`,
      params: {
        threadId: FAKE_THREAD_ID,
        turnId: FAKE_TURN_ID,
        item: body,
      },
    });
  };
  for (const call of browsed.steps) {
    const mcpCall = {
      type: "mcpToolCall",
      id: call.id,
      server: call.server,
      tool: call.tool,
      arguments: call.arguments,
      error: null,
    };
    notifyItem("started", {
      ...mcpCall,
      status: "inProgress",
      result: null,
    });
    notifyItem("completed", {
      ...mcpCall,
      status: call.isError ? "failed" : "completed",
      result: { content: [{ type: "text", text: call.text }] },
    });
  }
  notifyItem("completed", agentMessage("m-browse", browsed.answer));
};

const StellaApprovalModeSchema = v.object({
  config: v.object({
    [`mcp_servers.${FAKE_STELLA_SERVER}`]: v.object({
      default_tools_approval_mode: v.picklist(["approve", "writes"]),
    }),
  }),
});

const ElicitationAnswerSchema = v.object({
  result: v.object({ action: v.picklist(["accept", "decline", "cancel"]) }),
});

/**
 * The `callStellaTools` step, as Codex runs an MCP tool: the item starts,
 * then in `writes` mode a tool without `readOnlyHint: true` asks through an
 * elicitation (`requires_mcp_tool_approval`). The subagent's requests have
 * the shape of the oldest supported release, which names no tool.
 */
const playStellaTools = async ({
  threadStart,
  write,
  log,
  take,
}: PlayBrowseOptions & Pick<CodexPeer, "take">) => {
  const mode = v.parse(StellaApprovalModeSchema, threadStart).config[
    `mcp_servers.${FAKE_STELLA_SERVER}`
  ].default_tools_approval_mode;
  const tools = await listedStellaTools(
    codexMcpEndpoints(threadStart).get(FAKE_STELLA_SERVER),
  );
  const callers = [
    { agent: "main", threadId: FAKE_THREAD_ID, turnId: FAKE_TURN_ID },
    {
      agent: "subagent",
      threadId: FAKE_SUBAGENT_THREAD_ID,
      turnId: FAKE_SUBAGENT_TURN_ID,
    },
  ] as const;
  for (const { agent, ...thread } of callers) {
    for (const tool of tools) {
      const call = {
        type: "mcpToolCall",
        id: `${agent}-${tool.name}`,
        server: FAKE_STELLA_SERVER,
        tool: tool.name,
        arguments: tool.arguments,
        result: null,
        error: null,
      };
      write({
        method: "item/started",
        params: { ...thread, item: { ...call, status: "inProgress" } },
      });
      let runs = true;
      if (mode === "writes" && !tool.readOnly) {
        write({
          id: `ask-${call.id}`,
          method: "mcpServer/elicitation/request",
          params: {
            ...thread,
            serverName: FAKE_STELLA_SERVER,
            mode: "form",
            message: `Allow the ${FAKE_STELLA_SERVER} MCP server to run tool "${tool.name}"?`,
            requestedSchema: { type: "object", properties: {} },
            _meta: {
              codex_approval_kind: "mcp_tool_call",
              ...(agent === "main" ? { tool_name: tool.name } : {}),
              tool_params: tool.arguments,
            },
          },
        });
        // await-in-loop: the harness waits for each answer.
        const answer = await take("responses");
        runs =
          v.parse(ElicitationAnswerSchema, answer).result.action === "accept";
      }
      if (runs) {
        log({ ran: { agent, tool: tool.name } });
      }
      write({
        method: "item/completed",
        params: {
          ...thread,
          item: { ...call, status: runs ? "completed" : "failed" },
        },
      });
    }
  }
};

const ThreadAskSchema = v.looseObject({
  approvalPolicy: v.optional(v.string()),
  approvalsReviewer: v.optional(v.string()),
  cwd: v.optional(v.string()),
  sandbox: v.optional(v.string()),
  permissions: v.optional(v.string()),
  config: v.optional(v.record(v.string(), v.unknown()), {}),
});
const ProfileNetworkSchema = v.looseObject({
  network: v.looseObject({ enabled: v.boolean() }),
});

/** The settings Codex says a thread runs at: here, the ones it asked for. */
const settingsInEffect = (asked: v.InferOutput<typeof ThreadAskSchema>) => {
  const { approvalPolicy, approvalsReviewer, permissions, config } = asked;
  const profile = v.safeParse(
    ProfileNetworkSchema,
    config[`permissions.${permissions ?? ""}`],
  );
  return {
    // Left out, a folder nobody trusted runs at `untrusted`.
    approvalPolicy: approvalPolicy ?? "untrusted",
    approvalsReviewer: approvalsReviewer ?? "user",
    cwd: asked.cwd ?? process.cwd(),
    sandbox: {
      type: asked.sandbox === "read-only" ? "readOnly" : "workspaceWrite",
      networkAccess: profile.success
        ? profile.output.network.enabled
        : config["sandbox_workspace_write.network_access"] === true,
      ...(asked.sandbox === "read-only"
        ? {}
        : {
            writableRoots:
              config["sandbox_workspace_write.writable_roots"] ?? [],
            excludeSlashTmp: permissions !== undefined,
            excludeTmpdirEnvVar: permissions !== undefined,
          }),
    },
  };
};

/**
 * A thread request's answer. `FAKE_CODEX_IN_EFFECT` (JSON) puts other
 * settings in effect than the ones asked for, or with `null` leaves one out.
 */
export const threadReply = (params: unknown, result: unknown) => {
  const asked = v.safeParse(ThreadAskSchema, params);
  if (
    !asked.success ||
    !result ||
    typeof result !== "object" ||
    !("thread" in result)
  ) {
    return result;
  }
  const inEffect: unknown = JSON.parse(
    process.env["FAKE_CODEX_IN_EFFECT"] ?? "{}",
  );
  const profile = process.env["FAKE_CODEX_PROFILE"];
  const { permissions } = asked.output;
  return {
    ...settingsInEffect(asked.output),
    ...(permissions === undefined || profile === "missing"
      ? {}
      : { activePermissionProfile: { id: profile ?? permissions } }),
    ...v.parse(v.record(v.string(), v.unknown()), inEffect),
    ...result,
  };
};

/**
 * Plays `steps` to the client. A caller that answered the start of the
 * conversation itself passes its `peer` and `skills`, and the `models`
 * `model/list` answers with from then on.
 */
export const run = async (
  steps: readonly FakeStep[],
  log: (entry: object) => void,
  options: {
    peer?: CodexPeer;
    skills?: ReturnType<typeof skillDiscovery>;
    models?: object;
  } = {},
) => {
  const { reading, take, write } = options.peer ?? openCodexPeer(log);

  const skills = options.skills ?? skillDiscovery();
  const models = options.models ?? TURN_MODELS;
  /** The thread's background terminals, by item id, as the script set them. */
  let terminals: string[] = [];
  /**
   * Model listing, skill discovery, the background terminals and an
   * interrupt of a subagent answer whenever they are asked.
   */
  const unscriptedAnswer = (
    method: string | undefined,
    params: unknown,
  ): object | null => {
    if (method === "model/list") {
      return models;
    }
    if (method === "thread/backgroundTerminals/list") {
      return { data: terminals.map(backgroundTerminal), nextCursor: null };
    }
    if (method === "thread/backgroundTerminals/clean") {
      log({ cleaned: [...terminals] });
      terminals.splice(0);
      return {};
    }
    if (method === "account/rateLimits/read") {
      return rateLimitsRead(planLimits(10));
    }
    if (method === "turn/interrupt") {
      const { threadId } = v.parse(InterruptedThreadSchema, params);
      return threadId === FAKE_THREAD_ID ? null : {};
    }
    return skills.answer(method, params);
  };
  /** The next request a step scripts; skill discovery answers the rest. */
  const nextRequest = async (expected: string) => {
    for (;;) {
      // await-in-loop: one request at a time, in the order they arrived.
      const message = await take("requests");
      const answer =
        message === null || message.method === expected
          ? null
          : unscriptedAnswer(message.method, message["params"]);
      if (answer === null) {
        return message;
      }
      write({ id: message?.id, result: answer });
    }
  };
  /**
   * Send `outputs` while watching for `turn/interrupt`, which ends the turn
   * `interrupted`; how the stretch ended.
   */
  const playUntilInterrupted = async (
    outputs: readonly FakeOutput[],
  ): Promise<"played" | "interrupted" | "closed"> => {
    const interrupt = nextRequest("turn/interrupt");
    const watched: { message: Awaited<typeof interrupt> | undefined } = {
      message: undefined,
    };
    // Registered before any race below, so it has run when one settles.
    const settled = interrupt.then((message) => {
      watched.message = message;
      return message;
    });
    for (const output of outputs) {
      if (watched.message !== undefined) {
        break;
      }
      if ("sleep" in output) {
        // await-in-loop: the outputs are paced one after another.
        await Promise.race([Bun.sleep(output.sleep), settled]);
      } else {
        write({ method: output.notify, params: output.params });
      }
    }
    const message = watched.message;
    if (message === undefined) {
      return "played";
    }
    if (message === null) {
      return "closed";
    }
    if (message.method !== "turn/interrupt") {
      log({ unexpected: message.method, wanted: "turn/interrupt" });
      process.exit(97);
    }
    write({ id: message.id, result: {} });
    write({
      method: "turn/completed",
      params: { threadId: FAKE_THREAD_ID, turn: turn("interrupted") },
    });
    return "interrupted";
  };
  let serverRequestId = 1000;
  /** What the last scripted request of each method asked. */
  const asked = new Map<string, unknown>();
  /** The client's answer to the last request a step sent. */
  let lastResponse: Awaited<ReturnType<typeof take>> = null;
  const pendingSteps = steps.toReversed();
  for (
    let step = pendingSteps.pop();
    step !== undefined;
    step = pendingSteps.pop()
  ) {
    if ("expect" in step) {
      const message = await nextRequest(step.expect);
      if (message === null) {
        return;
      }
      exitUnlessExpected(message, step.expect, log);
      asked.set(step.expect, message["params"]);
      answerExpected(message, step, write);
    } else if ("notify" in step) {
      write({ method: step.notify, params: step.params });
    } else if ("request" in step) {
      serverRequestId += 1;
      write({
        id: step.id ?? serverRequestId,
        method: step.request,
        params: step.params,
      });
      if (step.wait !== false) {
        lastResponse = await take("responses");
        if (lastResponse === null) {
          return;
        }
      }
    } else if ("awaitResponse" in step) {
      lastResponse = await take("responses");
      if (lastResponse === null) {
        return;
      }
    } else if ("takeSteer" in step) {
      pushEach(pendingSteps, takenSteer(asked.get("turn/steer")).toReversed());
    } else if ("byDecision" in step || "writeFile" in step) {
      pushEach(pendingSteps, playLocally(step, lastResponse, log).toReversed());
    } else if ("ignoreTerm" in step) {
      process.on("SIGTERM", () => {
        log({ ignored: "SIGTERM" });
      });
    } else if ("spawn" in step) {
      log({ spawned: await spawnLongLived(step.spawn, step.in) });
    } else if ("raw" in step) {
      process.stdout.write(`${step.raw}\n`);
    } else if ("sleep" in step) {
      await Bun.sleep(step.sleep);
    } else if ("untilInterrupted" in step) {
      const played = await playUntilInterrupted(step.untilInterrupted);
      if (played === "closed") {
        return;
      }
      if (played === "interrupted") {
        break;
      }
    } else if ("terminals" in step) {
      terminals = [...step.terminals];
    } else if ("browse" in step) {
      const threadStart = asked.get("thread/start");
      await playBrowse({ threadStart, write, log });
    } else if ("callStellaTools" in step) {
      const threadStart = asked.get("thread/start");
      await playStellaTools({ threadStart, write, log, take });
    } else {
      process.exit(step.exit);
    }
  }
  await answerUntilClosed({ take, write }, unscriptedAnswer);
  await reading;
};

if (import.meta.main) {
  const scenario = process.argv[2] ?? "";
  const earlierLaunches = launchesLogged();
  const log = fakeHarnessLog();
  log({
    startup: {
      codexHome: process.env["CODEX_HOME"],
      cwd: process.cwd(),
      pid: process.pid,
      /** What follows the scenario: the launch's own arguments. */
      args: process.argv.slice(3),
      path: process.env["PATH"],
      /** Where the turn points package managers' caches. */
      packageCache: Object.fromEntries(
        Object.entries(process.env).filter(([name]) =>
          Object.hasOwn(PACKAGE_CACHE_FOLDERS, name),
        ),
      ),
      /** The variables a launch may set or remove. */
      launchEnvironment: Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => name.startsWith("STELLA_") || name === "OPENAI_API_KEY",
        ),
      ),
    },
  });
  if (!isScenario(scenario)) {
    log({ unknownScenario: scenario });
    process.exit(98);
  }
  const later = earlierLaunches > 0 ? LATER_LAUNCH[scenario] : undefined;
  await run(later ?? FAKE_SCENARIOS[scenario], log);
  process.exit(0);
}
