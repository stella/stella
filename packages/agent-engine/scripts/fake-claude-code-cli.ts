import { existsSync, readFileSync } from "node:fs";
import * as v from "valibot";

import { pushEach } from "@stll/collections";

import { claudeArgValue, hasClaudeFlag } from "../src/harness/claude-code/argv";
import { CLAUDE_STEER_PRIORITY } from "../src/harness/claude-code/protocol";
import { bundledRecommendedVersion } from "../src/harness/recommended-release";
import { browseAsAgent, claudeMcpEndpoints } from "./fake-browser";
import { fakeHarnessLog, openFakeHarnessPeer } from "./fake-harness-peer";
import { listedStellaTools } from "./fake-stella-tools";
import {
  FAKE_STELLA_ANSWER,
  FAKE_STELLA_SERVER,
  FAKE_STELLA_STEPS,
} from "./fake-stella-turn";

/**
 * A stand-in for the Claude Code CLI in stream-json mode that replays a
 * handwritten transcript over real stdio, so the adapter's process, framing
 * and protocol handling run unmodified in tests without a model provider.
 * Its startup (arguments, working directory, the environment variables the
 * adapter controls) and every message it receives are appended to
 * `$FAKE_HARNESS_LOG` for the test to inspect. A user message whose content
 * the Messages API would refuse ends it with code 96.
 *
 * Usage: `bun scripts/fake-claude-code-cli.ts <scenario> [CLI arguments]`.
 */

export type FakeStep =
  /**
   * Wait for the client's next control request of this subtype; answer it,
   * with `respond` reading the request when the answer depends on it.
   */
  | {
      expect: string;
      response?: unknown;
      respond?: (request: Record<string, unknown>) => unknown;
      error?: string;
    }
  /** Wait for the client's next user message. */
  | { expectUser: true }
  /**
   * Wait for the client's next user message and echo it back with its uuid,
   * as the CLI does once a message written mid-turn joins the turn.
   */
  | { echoUser: true }
  /**
   * About a user message taken, the last one unless `index` names another:
   * `echo` it, as the CLI does when it starts a steer it held past its
   * result as a turn of its own, or report its lifecycle state.
   */
  | { aboutUser: "echo" | "started" | "cancelled"; index?: number }
  | { emit: object }
  /** Emit what the last user message taken asks for. */
  | { answerUser: (user: Record<string, unknown>) => object }
  /** Emit what `message` builds from the CLI's arguments. */
  | { emitFor: (args: readonly string[]) => object }
  /**
   * Answer `stop_task` requests until the client closes stdin, then go on:
   * what the CLI writes as it exits.
   */
  | { untilClosed: true }
  /** Send a control request and wait for the client's response. */
  | { control: object }
  /** Withdraw the last control request sent. */
  | { cancelLast: true }
  | { raw: string }
  /**
   * A number of milliseconds, or `released`: until the test creates
   * `$FAKE_HARNESS_LOG` + `.release`, at a point in the client's flow the
   * CLI cannot see, such as the run's end.
   */
  | { sleep: number | "released" }
  | { exit: number }
  /**
   * Play `approved` when the client allowed the last control request,
   * `denied` otherwise.
   */
  | {
      byDecision: {
        approved: readonly FakeStep[];
        denied: readonly FakeStep[];
      };
    }
  /**
   * Act as the agent on the MCP servers `mcp_set_servers` registered: browse
   * the fixture library and report each call and the answer, or call every
   * stella tool.
   */
  | { act: "browse" | "call_stella_tools" | "save_report" };

/** A scenario that starts differently when the client resumes a session. */
type FakeScenario =
  | readonly FakeStep[]
  | { resume: readonly FakeStep[]; fresh: readonly FakeStep[] }
  /** One script for the first launch in the log, another for later ones. */
  | { firstLaunch: readonly FakeStep[]; laterLaunch: readonly FakeStep[] };

/** The release the desktop installs, as the CLI reports it. */
export const FAKE_CLAUDE_VERSION = bundledRecommendedVersion("claude-code");
/** The server name the holder registers the browser tools under. */
const FAKE_BROWSER_SERVER = "stella_browser";
export const FAKE_RESUMED_SESSION_ID = "4f1d2c3b-5a6e-4b7c-8d9e-0f1a2b3c4d5e";
/** A transcript entry of the resumed session a fork keeps through. */
export const FAKE_FORK_BOUNDARY = "7c2e9a41-3b5d-4f6e-8a1c-2d3e4f5a6b7c";

/**
 * A subscription sign-in as 2.1.309 reports it: the account, with no
 * `tokenSource` and no `apiKeySource`.
 */
const SUBSCRIPTION = {
  email: "user@example.test",
  organization: "Example Org",
  subscriptionType: "max",
  apiProvider: "firstParty",
};

/** A subscription sign-in as earlier releases report it. */
const TOKEN_SOURCE_SUBSCRIPTION = {
  email: "user@example.test",
  subscriptionType: "max",
  tokenSource: "claude.ai",
  apiKeySource: "none",
  apiProvider: "firstParty",
};

/** A default model the CLI's own list leaves out. */
export const FAKE_UNLISTED_DEFAULT = "claude-test-9";

/** The CLI's default row, which names the model it resolves to. */
const defaultRow = (resolvedModel: string) => ({
  value: "default",
  resolvedModel,
  displayName: "Default (recommended)",
  description: "",
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high"],
});

const SONNET = {
  value: "sonnet",
  resolvedModel: "claude-test-2",
  displayName: "Sonnet",
  description: "",
};

const MODELS = [
  defaultRow(SONNET.resolvedModel),
  {
    value: "opus",
    resolvedModel: "claude-test-1",
    displayName: "Opus",
    description: "",
    supportedEffortLevels: ["low", "medium", "high"],
  },
  SONNET,
];

const initialize = (
  account: object = SUBSCRIPTION,
  models: readonly object[] = MODELS,
): FakeStep => ({
  expect: "initialize",
  response: {
    commands: [],
    agents: [],
    output_style: "default",
    available_output_styles: [],
    models,
    account,
    claude_code_version: FAKE_CLAUDE_VERSION,
  },
});

/** Every server the client registers is added. */
const registerStella: FakeStep = {
  expect: "mcp_set_servers",
  respond: (request) => ({
    added: Object.keys(
      typeof request["servers"] === "object" && request["servers"] !== null
        ? request["servers"]
        : {},
    ),
    removed: [],
    errors: {},
  }),
};

/** A settings object's entries, or none. */
const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};

/** A settings list's entries, or none. */
const listOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

/** The settings `--settings` hands the CLI, or none. */
const flagSettings = (args: readonly string[]): Record<string, unknown> => {
  const settings: unknown = JSON.parse(
    claudeArgValue(args, "--settings") ?? "{}",
  );
  return typeof settings === "object" && settings !== null
    ? Object.fromEntries(Object.entries(settings))
    : {};
};

/**
 * `get_settings` as the CLI answers it where `settings` loaded: with no
 * other source (an empty `--setting-sources`, no managed settings), they
 * are all that is in effect.
 */
const settingsAnswer = (settings: Record<string, unknown>) => ({
  effective: settings,
  sources:
    Object.keys(settings).length === 0
      ? []
      : [{ source: "flagSettings", settings }],
  applied: { model: "claude-test-2", effort: null },
});

/** `--settings` in effect as given, as the CLI applies valid settings. */
const settingsInEffect = (args: readonly string[]) =>
  settingsAnswer(flagSettings(args));

const freshTurn = (): FakeStep[] => [
  initialize(),
  registerStella,
  { expectUser: true },
  { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
];

const assistant = (
  id: string,
  content: readonly object[],
  extra: object = {},
  message: object = {},
): FakeStep => ({
  emit: {
    type: "assistant",
    message: { id, role: "assistant", content, stop_reason: null, ...message },
    parent_tool_use_id: null,
    session_id: "s",
    uuid: `${id}-uuid`,
    ...extra,
  },
});

/** The model the fake answers with, and the context window it reports. */
const FAKE_CLAUDE_MODEL = "claude-sonnet-4-5-20250929";
export const FAKE_CLAUDE_CONTEXT_WINDOW = 200_000;

/** What one request of the fake read and wrote. */
const requestUsage = (cacheRead: number, output: number) => ({
  model: FAKE_CLAUDE_MODEL,
  usage: {
    input_tokens: 4,
    cache_creation_input_tokens: 600,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
  },
});

const toolUse = (id: string, name: string, input: object) => ({
  type: "tool_use",
  id,
  name,
  input,
});

const toolResult = (
  toolUseId: string,
  content: string | readonly object[],
  isError = false,
  extra: object = {},
): FakeStep => ({
  emit: {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: toolUseId,
          content,
          is_error: isError,
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: "s",
    ...extra,
  },
});

const result = (extra: object = {}): FakeStep => ({
  emit: {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "done",
    num_turns: 1,
    session_id: "s",
    usage: {
      input_tokens: 100,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 20,
      output_tokens: 30,
    },
    ...extra,
  },
});

const stream = (event: object): FakeStep => ({
  emit: {
    type: "stream_event",
    event,
    parent_tool_use_id: null,
    session_id: "s",
  },
});

/** The text block at `index` of a response as written; an empty one has no delta. */
const textBlock = (index: number, text: string): FakeStep[] => [
  stream({
    type: "content_block_start",
    index,
    content_block: { type: "text", text: "" },
  }),
  ...(text === ""
    ? []
    : [
        stream({
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text },
        }),
      ]),
];

/** A response of one text block as it is written, up to the block's stop. */
const streamedText = (messageId: string, text: string): FakeStep[] => [
  stream({ type: "message_start", message: { id: messageId } }),
  ...textBlock(0, text),
];

const strayAnswer = (requestId: string): FakeStep => ({
  emit: {
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response: {} },
  },
});

const canUseTool = (
  toolUseId: string,
  toolName: string,
  input: object,
  extra: object = {},
): FakeStep => ({
  control: {
    subtype: "can_use_tool",
    tool_name: toolName,
    input,
    tool_use_id: toolUseId,
    ...extra,
  },
});

/** A connector tool: any MCP server other than the stella binding. */
/** Two questions asked in one call. */
const FAKE_QUESTION_SET = {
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
    {
      question: "Which term?",
      header: "Term",
      options: [
        { label: "One year", description: "" },
        { label: "Two years", description: "" },
      ],
      multiSelect: false,
    },
  ],
};

export const FAKE_MCP_CALL = {
  id: "call-mcp",
  name: "mcp__docs__search",
  input: { query: "lease" },
};

/** The reason the CLI wrote for its terminal, with color escapes. */
/** Text a built-in tool's input carries that chat must never show. */
export const FAKE_PRIVATE_TEXT = {
  heredoc: "Tenant owes 4,200 in arrears.",
  oldString: "Rent is due monthly.",
  newString: "Rent is due quarterly.",
  written: "Confidential settlement terms.",
  fetchPrompt: "Summarise the termination rules",
  activeForm: "Working through the private plan",
  subagentPrompt: "Read the lease and list every clause on arrears.",
  subagentText: "Clause 4 covers arrears.",
  subagentThinking: "The arrears clause may be void.",
  subagentReport: "Report: clause 4 caps arrears at 4,200.",
  imageData: "aW1hZ2UgYnl0ZXM=",
} as const;

/** The call that starts the subagent in the subagent scenario. */
export const FAKE_SUBAGENT_CALL = "call-agent";

/** One message of the subagent `FAKE_SUBAGENT_CALL` started. */
const inSubagent = { parent_tool_use_id: FAKE_SUBAGENT_CALL };

/** A command longer than chat shows. */
export const FAKE_LONG_COMMAND = `echo ${"y".repeat(400)}`;

/** What `approval_outcome` answers once the command ran, or did not. */
const FAKE_APPROVED_ANSWER = "Removed draft.md.";
const FAKE_DENIED_ANSWER = "Left the draft in place.";
/** What `steered_over_approval` answers the message steered over its request. */
const FAKE_STEERED_OVER_APPROVAL = "Left the draft and checked the annex.";

export const FAKE_APPROVAL_REASON = "\u001B[33mDeletes a file\u001B[0m";

export const FAKE_PERMISSION_SUGGESTION = {
  type: "addRules",
  rules: [{ toolName: "Bash", ruleContent: "rm draft.md" }],
  behavior: "allow",
  destination: "localSettings",
};

/** The plan the plan scenarios propose, as the CLI adds it to the call. */
export const FAKE_PLAN = "## Plan\n\n1. Read the lease.\n2. Draft the notice.";

/** What the CLI suggests remembering when it asks about a plan in plan mode. */
const SET_MODE_SUGGESTION = {
  type: "setMode",
  mode: "acceptEdits",
  destination: "session",
};

/** A plan longer than chat shows (20,000 UTF-16 code units). */
export const FAKE_LONG_PLAN = `## Plan\n\n${"1. Read the lease.\n".repeat(1200)}`;

/** The plan call as the CLI asks about it: the model's input plus the plan. */
const proposePlan = (
  toolUseId: string,
  plan: string | null = FAKE_PLAN,
): FakeStep[] => [
  assistant("msg-plan", [toolUse(toolUseId, "ExitPlanMode", {})]),
  canUseTool(
    toolUseId,
    "ExitPlanMode",
    plan === null
      ? { planFilePath: "/plans/lease.md" }
      : { plan, planFilePath: "/plans/lease.md" },
    { permission_suggestions: [SET_MODE_SUGGESTION] },
  ),
];

/** The host a sandboxed command reaches in the sandbox scenarios. */
export const FAKE_SANDBOX_HOST = "registry.example.test";

/** A missing-session refusal in words no release used, for a typed cause. */
export const FAKE_REWORDED_RESUME_REFUSAL =
  "That conversation could not be loaded.";

/** A sandbox refusal in words no release used, for a typed cause. */
export const FAKE_REWORDED_SANDBOX_REFUSAL =
  "The required sandbox cannot run here.";

/** A command that writes outside the workspace, so it asks to leave the sandbox. */
export const FAKE_ESCAPE_COMMAND = "touch ~/.config/example-tool/settings.json";

/** What the CLI writes when the sandbox it was told to require cannot start. */
export const FAKE_SANDBOX_REFUSAL =
  "Sandbox required but unavailable: sandbox-exec is missing. Set sandbox.failIfUnavailable=false to allow unsandboxed execution.";

const FAKE_SKILL_PATH = process.env["FAKE_SKILL_PATH"] ?? "/skills/none";

/** The CLI's whole set of live background tasks, as task id and kind. */
const backgroundTasks = (
  tasks: readonly (readonly [string, string])[],
): FakeStep => ({
  emit: {
    type: "system",
    subtype: "background_tasks_changed",
    tasks: tasks.map(([taskId, taskType]) => ({
      task_id: taskId,
      task_type: taskType,
      description: "bun run dev",
    })),
    uuid: "tasks-uuid",
    session_id: "s",
  },
});

/** A dev server the agent runs with the Bash tool in the background. */
const devServer: FakeStep[] = [
  assistant("msg-serve", [
    toolUse("call-serve", "Bash", {
      command: "bun run dev",
      run_in_background: true,
    }),
  ]),
  toolResult("call-serve", "Command running in background with ID: task-serve"),
];

/** Sub-agents the agent runs in the background, by task id. */
const FAKE_AGENT_CALLS = {
  "task-agent": "call-agent",
  "task-agent-b": "call-agent-b",
} as const;

const startAgent = (task: keyof typeof FAKE_AGENT_CALLS): FakeStep[] => [
  assistant(`msg-${task}`, [
    toolUse(FAKE_AGENT_CALLS[task], "Agent", {
      description: "Check the annexes",
      prompt: "Check the annexes.",
      run_in_background: true,
    }),
  ]),
  toolResult(FAKE_AGENT_CALLS[task], `Agent running in background: ${task}`),
];

/** What a background sub-agent writes while it works. */
const agentWorks = (task: keyof typeof FAKE_AGENT_CALLS): FakeStep =>
  assistant(`msg-${task}-works`, [{ type: "text", text: "Reading annex 2." }], {
    parent_tool_use_id: FAKE_AGENT_CALLS[task],
  });

/** A turn the CLI opens itself to report a task, interrupted by the client. */
const interruptedOwnTurn: FakeStep[] = [
  assistant("msg-own", [{ type: "text", text: "A task ended." }]),
  { expect: "interrupt", response: {} },
  result({
    subtype: "error_during_execution",
    is_error: true,
    errors: ["Request was aborted."],
  }),
];

/**
 * A turn the CLI opens itself that waits for its model: nothing after its
 * start. The report is saved only once the turn ended.
 */
const waitingOwnTurn: FakeStep[] = [
  { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
  { expect: "interrupt", response: {} },
  { sleep: 200 },
  { act: "save_report" },
  result({
    subtype: "error_during_execution",
    is_error: true,
    errors: ["Request was aborted."],
  }),
];

/** The chat's next user message in a kept process, and its answer. */
const nextTurn = (
  tasks: readonly (readonly [string, string])[],
): FakeStep[] => [
  // The next turn first sets the process to its own mode.
  { expect: "set_permission_mode", response: {} },
  { expectUser: true },
  { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
  backgroundTasks(tasks),
  assistant("msg-2", [{ type: "text", text: "The annexes match." }]),
  result(),
];

/** What `structured_answer` answers through the structured output tool. */
export const FAKE_STRUCTURED_ANSWER = { title: "Warehouse lease renewal" };

const CleanupAskedSchema = v.object({
  message: v.object({
    content: v.pipe(
      v.string(),
      v.parseJson(),
      v.object({ transcript: v.string() }),
    ),
  }),
});

/** A turn where only the managed permission rules, which allow `allow`, apply. */
const managedRulesOnly = (allow: readonly string[]): FakeStep[] => [
  initialize(),
  {
    expect: "get_settings",
    respond: () =>
      settingsAnswer({
        ...flagSettings(process.argv),
        allowManagedPermissionRulesOnly: true,
        permissions: { allow },
      }),
  },
  ...freshTurn().slice(1),
  assistant("msg-1", [toolUse("call-1", "mcp__stella__save_document", {})]),
  result(),
];

/** A dictation cleanup's answer: the transcript it was sent, with its end. */
const cleanedDictation: FakeStep = {
  answerUser: (user) => {
    const { transcript } = v.parse(CleanupAskedSchema, user).message.content;
    return {
      type: "result",
      subtype: "success",
      is_error: false,
      result: JSON.stringify({
        segments: [{ type: "text", text: `${transcript}.`, bold: false }],
      }),
      num_turns: 1,
      session_id: "s",
    };
  },
};

/** A process that answered its throwaway message and waits for the real one. */
const warmedUp: FakeStep[] = [
  initialize(),
  { expectUser: true },
  cleanedDictation,
  { expectUser: true },
];

/** Every stella tool, called by the turn and by a subagent it started. */
const stellaTools: FakeStep[] = [
  assistant("msg-1", [
    toolUse(FAKE_SUBAGENT_CALL, "Agent", {
      description: "Tidy the matter",
      subagent_type: "general-purpose",
      prompt: FAKE_PRIVATE_TEXT.subagentPrompt,
    }),
  ]),
  { act: "call_stella_tools" },
  toolResult(FAKE_SUBAGENT_CALL, "Done."),
];

export const FAKE_SCENARIOS = {
  /** Cleans up the one dictation that follows its throwaway message. */
  dictation_cleanup: [...warmedUp, cleanedDictation],
  /** Warms up once the test says so. */
  dictation_slow_warm_up: [
    initialize(),
    { expectUser: true },
    { sleep: "released" },
    cleanedDictation,
    { expectUser: true },
    cleanedDictation,
  ],
  /** Starts and never answers `initialize`. */
  dictation_unconnected: [{ untilClosed: true }],
  /** Dies by itself while it waits for a dictation. */
  dictation_dies_waiting: [
    initialize(),
    { expectUser: true },
    cleanedDictation,
    { sleep: "released" },
    { exit: 1 },
  ],
  /** Answers the dictation's question instead of cleaning it up. */
  dictation_chatty: [
    ...warmedUp,
    result({ result: "Sure! Here is the cleaned up text:" }),
  ],
  /** Takes the dictation and never answers. */
  dictation_unanswered: [...warmedUp, { untilClosed: true }],
  /** Exits when the dictation arrives. */
  dictation_exit: [...warmedUp, { exit: 1 }],
  /** The plan's limit is reached between the two messages. */
  dictation_limit: [
    ...warmedUp,
    assistant(
      "msg-limit",
      [{ type: "text", text: "You've hit your session limit" }],
      { error: "rate_limit" },
    ),
    result({ is_error: true, result: "You've hit your session limit" }),
  ],
  /**
   * A completion run with `--json-schema`: no MCP server is registered, and
   * the answer comes through the structured output tool and the result.
   */
  structured_answer: [
    initialize(),
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    assistant("msg-1", [
      toolUse("toolu-structured", "StructuredOutput", FAKE_STRUCTURED_ANSWER),
    ]),
    toolResult("toolu-structured", "Structured output provided successfully"),
    result({ structured_output: FAKE_STRUCTURED_ANSWER }),
  ],
  /** A `--json-schema` run whose reply stopped before the structured answer. */
  structured_answer_missing: [
    initialize(),
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    assistant("msg-1", [{ type: "text", text: "Warehouse" }]),
    result(),
  ],
  /** As `structured_answer`, but its result comes before a dropped steer. */
  structured_answer_steer_dropped: [
    initialize(),
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    assistant("msg-1", [
      toolUse("toolu-structured", "StructuredOutput", FAKE_STRUCTURED_ANSWER),
    ]),
    { expectUser: true },
    toolResult("toolu-structured", "Structured output provided successfully"),
    result({ structured_output: FAKE_STRUCTURED_ANSWER }),
    { aboutUser: "cancelled" },
  ],
  /** As `structured_answer_missing`, with a dropped steer after the result. */
  structured_answer_missing_steer_dropped: [
    initialize(),
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    assistant("msg-1", [
      toolUse("toolu-structured", "StructuredOutput", FAKE_STRUCTURED_ANSWER),
    ]),
    { expectUser: true },
    toolResult("toolu-structured", "Output does not match the schema"),
    result(),
    { aboutUser: "cancelled" },
  ],
  /** A completion run without an output schema: the answer is its text. */
  plain_answer: [
    initialize(),
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    assistant("msg-1", [{ type: "text", text: "Warehouse lease renewal" }]),
    result(),
  ],
  /** The local browser canary: a search, a result, a sign-in, a citation. */
  browse: [...freshTurn(), { act: "browse" }, result()],
  /**
   * A turn that leaves a dev server running in the background; the chat's
   * next user message continues in this process, and the server exits
   * during that turn.
   */
  background_command: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([["task-serve", "local_bash"]]),
    assistant("msg-1", [{ type: "text", text: "The server runs." }]),
    result(),
    // The next turn first sets the process to its own mode.
    { expect: "set_permission_mode", response: {} },
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    backgroundTasks([]),
    assistant("msg-2", [{ type: "text", text: "It stopped." }]),
    result(),
  ],
  /** As `background_command`, and no next turn comes. */
  background_command_waits: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([["task-serve", "local_bash"]]),
    result(),
    { untilClosed: true },
  ],
  /**
   * As `background_command`, and the next turn runs at another model and
   * effort, which the process switches to.
   */
  background_command_switched: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([["task-serve", "local_bash"]]),
    result(),
    { expect: "set_model", response: { model: "opus" } },
    { expect: "apply_flag_settings", response: {} },
    { expect: "set_permission_mode", response: {} },
    { expectUser: true },
    backgroundTasks([]),
    assistant("msg-2", [{ type: "text", text: "It stopped." }]),
    result(),
  ],
  /**
   * As `background_command_switched`, but the CLI refuses the effort: the
   * next turn resumes the session in a new process.
   */
  background_command_switch_refused: {
    fresh: [
      ...freshTurn(),
      ...devServer,
      backgroundTasks([["task-serve", "local_bash"]]),
      result(),
      { expect: "apply_flag_settings", error: "Unsupported control request" },
    ],
    resume: [...freshTurn(), result()],
  },
  /**
   * As `background_command`, but `set_permission_mode` reports a different
   * effective mode than requested: the next turn relaunches a fresh process.
   */
  background_command_mode_mismatch: {
    fresh: [
      ...freshTurn(),
      ...devServer,
      backgroundTasks([["task-serve", "local_bash"]]),
      result(),
      { expect: "set_permission_mode", response: { mode: "plan" } },
    ],
    resume: [...freshTurn(), result()],
  },
  /** A turn that leaves only a sub-agent, which works on until it is ended. */
  background_agent: [
    ...freshTurn(),
    ...startAgent("task-agent"),
    backgroundTasks([["task-agent", "local_agent"]]),
    result(),
    { sleep: 100 },
    agentWorks("task-agent"),
    { untilClosed: true },
  ],
  /**
   * Two sub-agents, of which one ends first: the CLI opens a turn to report
   * it, which is interrupted, while the other works on. That one then asks
   * to run a command between turns, is refused, and ends all the same.
   */
  background_two_agents: [
    ...freshTurn(),
    ...startAgent("task-agent"),
    ...startAgent("task-agent-b"),
    backgroundTasks([
      ["task-agent", "local_agent"],
      ["task-agent-b", "local_agent"],
    ]),
    result(),
    { sleep: 200 },
    backgroundTasks([["task-agent-b", "local_agent"]]),
    ...interruptedOwnTurn,
    agentWorks("task-agent-b"),
    canUseTool("call-agent-bash", "Bash", { command: "touch made-by-agent" }),
    {
      byDecision: {
        approved: [{ exit: 96 }],
        denied: [agentWorks("task-agent-b"), backgroundTasks([])],
      },
    },
  ],
  /**
   * A sub-agent that ends while the chat waits; the next user message comes
   * while the CLI's own turn about it still runs, and a second sub-agent
   * works on through it.
   */
  background_agent_next_turn: [
    ...freshTurn(),
    ...startAgent("task-agent"),
    ...startAgent("task-agent-b"),
    backgroundTasks([
      ["task-agent", "local_agent"],
      ["task-agent-b", "local_agent"],
    ]),
    result(),
    { sleep: 200 },
    assistant("msg-own", [{ type: "text", text: "A task ended." }]),
    { expect: "interrupt", response: {} },
    // The client's signal that the interrupt went out; the result is late.
    backgroundTasks([["task-agent-b", "local_agent"]]),
    { sleep: 300 },
    result({
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Request was aborted."],
    }),
    ...nextTurn([["task-agent-b", "local_agent"]]),
    { untilClosed: true },
  ],
  /** A sub-agent that ends, whose report waits in the CLI's own turn. */
  background_agent_report_waits: [
    ...freshTurn(),
    ...startAgent("task-agent"),
    backgroundTasks([["task-agent", "local_agent"]]),
    result(),
    { sleep: 200 },
    backgroundTasks([]),
    ...waitingOwnTurn,
  ],
  /** As `background_agent_report_waits`, and the next message comes then. */
  background_agent_report_then_turn: [
    ...freshTurn(),
    ...startAgent("task-agent"),
    backgroundTasks([["task-agent", "local_agent"]]),
    result(),
    { sleep: 200 },
    backgroundTasks([]),
    { sleep: 100 },
    ...waitingOwnTurn,
    ...nextTurn([]),
  ],
  /** A turn interrupted while a sub-agent it started works on. */
  background_agent_turn_interrupted: [
    ...freshTurn(),
    ...startAgent("task-agent"),
    backgroundTasks([["task-agent", "local_agent"]]),
    assistant("msg-main", [
      toolUse("call-long", "Bash", { command: "sleep 9" }),
    ]),
    { expect: "interrupt", response: {} },
    result({
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Request was aborted."],
    }),
    { untilClosed: true },
  ],
  /** A sub-agent that starts a task of a kind that is not kept. */
  background_agent_starts_other: [
    ...freshTurn(),
    ...startAgent("task-agent"),
    backgroundTasks([["task-agent", "local_agent"]]),
    result(),
    { sleep: 200 },
    backgroundTasks([
      ["task-agent", "local_agent"],
      ["task-other", "local_workflow"],
    ]),
    { expect: "stop_task", response: {} },
    backgroundTasks([]),
  ],
  /**
   * A turn that leaves commands, a sub-agent and a task of a kind that is
   * not kept. That task is stopped at the turn's end, and the turn the CLI
   * then opens itself to report it is interrupted.
   */
  background_own_turn: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([
      ["task-serve", "local_bash"],
      ["task-watch", "local_bash"],
      ["task-agent", "local_agent"],
      ["task-other", "local_workflow"],
    ]),
    result(),
    { expect: "stop_task", response: {} },
    // Once the process is kept, not while it is being kept.
    { sleep: 200 },
    assistant("msg-own", [{ type: "text", text: "The watcher exited." }]),
    { expect: "interrupt", response: {} },
    // Only once the interrupt came: the client sees it as its signal.
    backgroundTasks([
      ["task-serve", "local_bash"],
      ["task-agent", "local_agent"],
    ]),
    result({
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Request was aborted."],
    }),
  ],
  /**
   * A turn the CLI opens itself between stella's turns that takes a while to
   * end once interrupted; the chat's next user message comes meanwhile.
   */
  background_own_turn_late: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([
      ["task-serve", "local_bash"],
      ["task-watch", "local_bash"],
    ]),
    result(),
    { sleep: 200 },
    assistant("msg-own", [{ type: "text", text: "The watcher exited." }]),
    { expect: "interrupt", response: {} },
    // The client's signal that the interrupt went out; the result is late.
    backgroundTasks([["task-serve", "local_bash"]]),
    { sleep: 300 },
    result({
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Request was aborted."],
    }),
    // The next turn first sets the process to its own mode.
    { expect: "set_permission_mode", response: {} },
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    backgroundTasks([]),
    assistant("msg-2", [{ type: "text", text: "It stopped." }]),
    result(),
  ],
  /**
   * A turn that leaves a dev server and a task of a kind that is not kept,
   * which cannot be stopped at the turn's end.
   */
  background_other_unstoppable: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([
      ["task-serve", "local_bash"],
      ["task-other", "local_workflow"],
    ]),
    result(),
    { expect: "stop_task", error: "The task could not be stopped." },
  ],
  /**
   * A turn the CLI opens itself while a task the completed turn left, of a
   * kind that is not kept, is still being stopped; the chat's next user message comes before it ends.
   */
  background_own_turn_while_stopping: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([
      ["task-serve", "local_bash"],
      ["task-watch", "local_bash"],
      ["task-other", "local_workflow"],
    ]),
    result(),
    assistant("msg-own", [{ type: "text", text: "The task stopped." }]),
    { expect: "stop_task", response: {} },
    { expect: "interrupt", response: {} },
    { sleep: 300 },
    result({
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Request was aborted."],
    }),
    // The next turn first sets the process to its own mode.
    { expect: "set_permission_mode", response: {} },
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    backgroundTasks([]),
    assistant("msg-2", [{ type: "text", text: "It stopped." }]),
    result(),
  ],
  /** A dev server left running that exits while the chat waits. */
  background_command_exits: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([["task-serve", "local_bash"]]),
    result(),
    { sleep: 200 },
    backgroundTasks([]),
  ],
  /** A dev server left running until the client ends it. */
  background_command_kept: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([["task-serve", "local_bash"]]),
    result(),
  ],
  /**
   * The shared stella tool calls through the stella MCP binding, step by
   * step: one assistant message per call of a step (the CLI writes one per
   * completed block), then their results. Then an answer.
   */
  stella_tools: [
    ...freshTurn(),
    ...FAKE_STELLA_STEPS.flatMap((step, index) => [
      ...step.map((call) =>
        assistant(`msg-step-${String(index)}`, [
          toolUse(
            call.id,
            `mcp__${FAKE_STELLA_SERVER}__${call.tool}`,
            call.arguments,
          ),
        ]),
      ),
      ...step.map((call) =>
        toolResult(call.id, [
          { type: "text", text: JSON.stringify(call.output) },
        ]),
      ),
    ]),
    assistant("msg-answer", [{ type: "text", text: FAKE_STELLA_ANSWER }]),
    result(),
  ],
  /**
   * Built-in tools, kinds Stella drops, kinds newer than the pinned
   * protocol, a subagent's own messages, a registry name that names a
   * different chat tool, and a failed stella call.
   */
  harness_items: [
    ...freshTurn(),
    { emit: { type: "keep_alive" } },
    {
      emit: {
        type: "tool_progress",
        tool_use_id: "call-grep",
        elapsed_time_seconds: 1,
      },
    },
    { emit: { type: "system", subtype: "status", status: "requesting" } },
    assistant("msg-1", [
      toolUse("call-grep", "Bash", {
        command: "rg lease",
        description: "Search",
      }),
    ]),
    toolResult("call-grep", "notes.md: lease\n"),
    assistant("msg-2", [
      toolUse("call-edit", "Edit", {
        file_path: "/workspace/notes.md",
        old_string: "a",
        new_string: "+x",
      }),
    ]),
    toolResult("call-edit", "The file was updated."),
    assistant("msg-3", [
      toolUse("call-web", "WebSearch", { query: "civil code lease" }),
    ]),
    toolResult("call-web", "Web search results: never forwarded"),
    assistant("msg-4", [
      toolUse("call-read", "Read", { file_path: "/workspace/notes.md" }),
    ]),
    toolResult("call-read", "1→lease"),
    { emit: { type: "holographic_event", payload: "never forwarded" } },
    {
      emit: {
        type: "system",
        subtype: "quantum_banner",
        payload: "never forwarded",
      },
    },
    assistant("msg-5", [
      { type: "server_tool_use", id: "srv-1", name: "web_search", input: {} },
    ]),
    // A subagent's own work stays inside the harness.
    assistant(
      "msg-sub",
      [{ type: "text", text: "subagent text never forwarded" }],
      { parent_tool_use_id: "call-task" },
    ),
    assistant("msg-6", [
      toolUse(
        "call-read-document",
        `mcp__${FAKE_STELLA_SERVER}__read_document`,
        { id: "doc-1" },
      ),
    ]),
    toolResult("call-read-document", [
      { type: "text", text: JSON.stringify({ text: "Lease" }) },
    ]),
    assistant("msg-7", [
      toolUse("call-failed", `mcp__${FAKE_STELLA_SERVER}__search_case_law`, {
        query: "",
      }),
    ]),
    toolResult(
      "call-failed",
      [
        {
          type: "text",
          text: JSON.stringify({
            error: { code: "invalid_input", message: "Query is empty." },
          }),
        },
      ],
      true,
    ),
    result({ usage: undefined }),
  ],
  /**
   * Each built-in tool chat names beyond its name, as the CLI reports it:
   * the fields stella shows sit next to text it must never forward.
   */
  native_tools: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("call-heredoc", "Bash", {
        command: `cat > notes.md <<'EOF'\n${FAKE_PRIVATE_TEXT.heredoc}\nEOF`,
        description: "Write the notes",
      }),
    ]),
    toolResult("call-heredoc", ""),
    assistant("msg-2", [
      toolUse("call-long", "Bash", { command: FAKE_LONG_COMMAND }),
    ]),
    toolResult("call-long", "ok"),
    assistant("msg-3", [
      toolUse("call-edit", "Edit", {
        file_path: "/workspace/drafts/lease.md",
        old_string: FAKE_PRIVATE_TEXT.oldString,
        new_string: FAKE_PRIVATE_TEXT.newString,
      }),
    ]),
    toolResult("call-edit", "The file was updated."),
    assistant("msg-4", [
      toolUse("call-multi", "MultiEdit", {
        file_path: "/workspace/drafts/lease.md",
        edits: [
          {
            old_string: FAKE_PRIVATE_TEXT.oldString,
            new_string: FAKE_PRIVATE_TEXT.newString,
          },
        ],
      }),
    ]),
    toolResult("call-multi", "Applied 1 edit."),
    assistant("msg-5", [
      toolUse("call-write", "Write", {
        file_path: "/elsewhere/out.md",
        content: FAKE_PRIVATE_TEXT.written,
      }),
    ]),
    toolResult("call-write", "File created."),
    assistant("msg-6", [
      toolUse("call-notebook", "NotebookEdit", {
        notebook_path: "/workspace/analysis.ipynb",
        new_source: FAKE_PRIVATE_TEXT.written,
      }),
    ]),
    toolResult("call-notebook", "Updated cell."),
    assistant("msg-7", [
      toolUse("call-read", "Read", {
        file_path: "/workspace/drafts/lease.md",
        offset: 1,
        limit: 20,
      }),
    ]),
    toolResult("call-read", "1→lease"),
    assistant("msg-8", [
      toolUse("call-grep", "Grep", {
        pattern: "termination",
        path: "/workspace/drafts",
        output_mode: "content",
      }),
    ]),
    toolResult("call-grep", "lease.md: termination"),
    assistant("msg-9", [toolUse("call-glob", "Glob", { pattern: "**/*.md" })]),
    toolResult("call-glob", "drafts/lease.md"),
    assistant("msg-10", [
      toolUse("call-search", "WebSearch", { query: "civil code lease" }),
    ]),
    toolResult("call-search", "Web search results"),
    assistant("msg-11", [
      toolUse("call-fetch", "WebFetch", {
        url: "https://example.test/civil-code",
        prompt: FAKE_PRIVATE_TEXT.fetchPrompt,
      }),
    ]),
    toolResult("call-fetch", "A page."),
    assistant("msg-12", [
      toolUse("call-todo", "TodoWrite", {
        todos: [
          {
            content: "Read the lease",
            status: "completed",
            activeForm: FAKE_PRIVATE_TEXT.activeForm,
          },
          {
            content: "Draft the notice",
            status: "in_progress",
            activeForm: FAKE_PRIVATE_TEXT.activeForm,
          },
        ],
      }),
    ]),
    toolResult("call-todo", "Todos updated."),
    assistant("msg-13", [toolUse("call-skill", "Skill", { skill: "review" })]),
    toolResult("call-skill", "Done."),
    result(),
  ],
  /**
   * A subagent: the call that starts it, then its own messages, which name
   * that call. It reads a file, asks to run a command, views an image and
   * calls a connector tool; what it was told, wrote, thought and reported
   * sits next to the steps stella shows.
   */
  subagent: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse(FAKE_SUBAGENT_CALL, "Agent", {
        description: "Check the lease",
        subagent_type: "Explore",
        prompt: FAKE_PRIVATE_TEXT.subagentPrompt,
      }),
    ]),
    {
      emit: {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: FAKE_PRIVATE_TEXT.subagentPrompt }],
        },
        session_id: "s",
        ...inSubagent,
      },
    },
    {
      emit: {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: FAKE_PRIVATE_TEXT.subagentText },
        },
        session_id: "s",
        ...inSubagent,
      },
    },
    assistant(
      "msg-sub-1",
      [
        { type: "thinking", thinking: FAKE_PRIVATE_TEXT.subagentThinking },
        { type: "text", text: FAKE_PRIVATE_TEXT.subagentText },
        toolUse("call-sub-read", "Read", {
          file_path: "/workspace/drafts/lease.md",
        }),
      ],
      inSubagent,
      requestUsage(900_000, 5),
    ),
    toolResult("call-sub-read", "1→lease", false, inSubagent),
    assistant(
      "msg-sub-2",
      [toolUse("call-sub-rm", "Bash", { command: "rm draft.md" })],
      inSubagent,
    ),
    canUseTool("call-sub-rm", "Bash", { command: "rm draft.md" }),
    toolResult("call-sub-rm", "", false, inSubagent),
    assistant(
      "msg-sub-3",
      [
        toolUse("call-sub-image", "Read", {
          file_path: "/workspace/scans/Lease Page 1.PNG",
        }),
      ],
      inSubagent,
    ),
    toolResult(
      "call-sub-image",
      [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: FAKE_PRIVATE_TEXT.imageData,
          },
        },
      ],
      false,
      inSubagent,
    ),
    assistant(
      "msg-sub-4",
      [toolUse("call-sub-docs", FAKE_MCP_CALL.name, FAKE_MCP_CALL.input)],
      inSubagent,
    ),
    toolResult("call-sub-docs", "2 results", false, inSubagent),
    toolResult(FAKE_SUBAGENT_CALL, [
      { type: "text", text: FAKE_PRIVATE_TEXT.subagentReport },
    ]),
    assistant(
      "msg-2",
      [{ type: "text", text: "The lease caps arrears." }],
      {},
      requestUsage(1000, 5),
    ),
    result({
      modelUsage: {
        [FAKE_CLAUDE_MODEL]: { contextWindow: FAKE_CLAUDE_CONTEXT_WINDOW },
      },
    }),
  ],
  /** Streamed text, reasoning, a connector call, a command, an answer. */
  tool_calls: [
    ...freshTurn(),
    stream({ type: "message_start", message: { id: "msg-1" } }),
    stream({
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "Searching" },
    }),
    assistant(
      "msg-1",
      [
        {
          type: "thinking",
          thinking: "Searching the matter.",
          signature: "sig",
        },
      ],
      {},
      requestUsage(9000, 50),
    ),
    assistant(
      "msg-1",
      [toolUse(FAKE_MCP_CALL.id, FAKE_MCP_CALL.name, FAKE_MCP_CALL.input)],
      {},
      requestUsage(9000, 50),
    ),
    toolResult(FAKE_MCP_CALL.id, [{ type: "text", text: "2 results" }]),
    assistant("msg-2", [toolUse("call-cmd", "Bash", { command: "ls" })]),
    toolResult("call-cmd", "notes.md\n"),
    stream({ type: "message_start", message: { id: "msg-3" } }),
    stream({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Found" },
    }),
    stream({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: " two" },
    }),
    assistant(
      "msg-3",
      [{ type: "text", text: "Found two leases." }],
      {},
      requestUsage(10_000, 40),
    ),
    stream({ type: "content_block_stop", index: 0 }),
    stream({ type: "message_stop" }),
    result({
      // A smaller model the CLI used on the side reports its own window.
      modelUsage: {
        "claude-haiku-4-5": { inputTokens: 300, contextWindow: 100_000 },
        [FAKE_CLAUDE_MODEL]: {
          inputTokens: 4,
          cacheReadInputTokens: 19_000,
          contextWindow: FAKE_CLAUDE_CONTEXT_WINDOW,
        },
      },
    }),
  ],
  /** A read and a command on the skill folder `FAKE_SKILL_PATH` names. */
  reads_skill: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("call-read", "Read", {
        file_path: `${FAKE_SKILL_PATH}/SKILL.md`,
      }),
    ]),
    toolResult("call-read", "Licensed commentary."),
    assistant("msg-2", [
      toolUse("call-cmd", "Bash", {
        command: `bun ${FAKE_SKILL_PATH}/scripts/run.ts`,
      }),
    ]),
    toolResult("call-cmd", "Licensed output."),
    assistant("msg-3", [toolUse("call-ls", "Bash", { command: "ls" })]),
    toolResult("call-ls", "notes.md\n"),
    result(),
  ],
  approvals: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("call-rm", "Bash", { command: "rm draft.md" }),
    ]),
    canUseTool(
      "call-rm",
      "Bash",
      { command: "rm draft.md" },
      {
        decision_reason: FAKE_APPROVAL_REASON,
        permission_suggestions: [FAKE_PERMISSION_SUGGESTION],
      },
    ),
    toolResult("call-rm", "The user denied this action.", true),
    assistant("msg-2", [
      toolUse("call-out", "Write", {
        file_path: "/elsewhere/out.md",
        content: "x",
      }),
    ]),
    canUseTool(
      "call-out",
      "Write",
      { file_path: "/elsewhere/out.md", content: "x" },
      {
        permission_suggestions: [FAKE_PERMISSION_SUGGESTION],
      },
    ),
    toolResult("call-out", "File created."),
    assistant("msg-3", [{ type: "text", text: "Left the draft in place." }]),
    result(),
  ],
  /** The command runs when the client allows it and not otherwise. */
  approval_outcome: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("call-rm", "Bash", { command: "rm draft.md" }),
    ]),
    canUseTool(
      "call-rm",
      "Bash",
      { command: "rm draft.md" },
      { decision_reason: FAKE_APPROVAL_REASON },
    ),
    {
      byDecision: {
        approved: [
          toolResult("call-rm", ""),
          assistant("msg-2", [{ type: "text", text: FAKE_APPROVED_ANSWER }]),
          result(),
        ],
        denied: [
          toolResult("call-rm", "The user denied this action.", true),
          assistant("msg-2", [{ type: "text", text: FAKE_DENIED_ANSWER }]),
          result(),
        ],
      },
    },
  ],
  /** An approved plan, then the turn continues in its approved mode. */
  plan_approved: [
    ...freshTurn(),
    ...proposePlan("call-plan"),
    toolResult("call-plan", "User has approved your plan."),
    { expect: "set_permission_mode" },
    assistant("msg-2", [{ type: "text", text: "Drafting the notice." }]),
    result(),
  ],
  /**
   * An approved plan where `set_permission_mode` answers ok but reports a
   * different effective mode than requested.
   */
  plan_approved_mode_mismatch: [
    ...freshTurn(),
    ...proposePlan("call-plan"),
    toolResult("call-plan", "User has approved your plan."),
    { expect: "set_permission_mode", response: { mode: "plan" } },
    { untilClosed: true },
  ],
  /**
   * A subagent that plans: its plan is asked about like any other, and
   * approving it is not the turn's own plan being approved.
   */
  subagent_plan: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse(FAKE_SUBAGENT_CALL, "Agent", {
        description: "Plan the notice",
        subagent_type: "Plan",
        prompt: FAKE_PRIVATE_TEXT.subagentPrompt,
      }),
    ]),
    assistant(
      "msg-sub-plan",
      [toolUse("call-sub-plan", "ExitPlanMode", {})],
      inSubagent,
    ),
    canUseTool(
      "call-sub-plan",
      "ExitPlanMode",
      { plan: FAKE_PLAN, planFilePath: "/plans/notice.md" },
      { permission_suggestions: [SET_MODE_SUGGESTION] },
    ),
    toolResult(
      "call-sub-plan",
      "User has approved your plan.",
      false,
      inSubagent,
    ),
    toolResult(FAKE_SUBAGENT_CALL, "Done."),
    assistant("msg-2", [{ type: "text", text: "The subagent has a plan." }]),
    // Long enough for a mode switch, were one sent, to arrive before the end.
    { sleep: 200 },
    result(),
  ],
  /** Every stella tool, called by the turn and by a subagent it started. */
  every_stella_tool: [...freshTurn(), ...stellaTools, result()],
  /** As `every_stella_tool`, and again in the kept process's next turn. */
  every_stella_tool_kept: [
    ...freshTurn(),
    ...devServer,
    backgroundTasks([["task-serve", "local_bash"]]),
    ...stellaTools,
    result(),
    { expect: "set_permission_mode", response: {} },
    { expectUser: true },
    backgroundTasks([]),
    ...stellaTools,
    result(),
  ],
  /** A declined plan: the CLI stays in plan mode and the turn ends. */
  plan_declined: [
    ...freshTurn(),
    ...proposePlan("call-plan"),
    toolResult("call-plan", "The user denied this action.", true),
    assistant("msg-2", [{ type: "text", text: "Waiting for a new plan." }]),
    result(),
  ],
  /** A plan call without a plan: refused without asking. */
  plan_missing: [
    ...freshTurn(),
    ...proposePlan("call-plan", null),
    toolResult("call-plan", "No plan was given.", true),
    assistant("msg-2", [{ type: "text", text: "Writing the plan out." }]),
    result(),
  ],
  /** A plan too long to show: refused without asking, the CLI stays in plan mode. */
  plan_too_long: [
    ...freshTurn(),
    ...proposePlan("call-plan", FAKE_LONG_PLAN),
    toolResult("call-plan", "The plan is too long.", true),
    assistant("msg-2", [{ type: "text", text: "Shortening the plan." }]),
    result(),
  ],
  /** An approval without suggested rules offers no session-wide decision. */
  one_off_approval: [
    ...freshTurn(),
    // The prompt arrives before the call's own message.
    canUseTool("call-docs", FAKE_MCP_CALL.name, FAKE_MCP_CALL.input),
    toolResult("call-docs", "2 results"),
    result(),
  ],
  question: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("ask-1", "AskUserQuestion", {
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
      }),
    ]),
    canUseTool("ask-1", "AskUserQuestion", {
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
    }),
    toolResult("ask-1", "User answered: Czech"),
    assistant("msg-2", [{ type: "text", text: "Using Czech law." }]),
    result(),
  ],
  question_set: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("ask-1", "AskUserQuestion", FAKE_QUESTION_SET),
    ]),
    canUseTool("ask-1", "AskUserQuestion", FAKE_QUESTION_SET),
    toolResult("ask-1", "User answered: Czech"),
    result(),
  ],
  /** The CLI withdraws a prompt it no longer needs answered. */
  withdrawn_prompt: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("call-rm", "Bash", { command: "rm draft.md" }),
    ]),
    {
      emit: {
        type: "control_request",
        request_id: "cli-withdrawn",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "rm draft.md" },
          tool_use_id: "call-rm",
        },
      },
    },
    { sleep: 50 },
    { cancelLast: true },
    { sleep: 50 },
    result(),
  ],
  /**
   * A reply that streams in part, then starts over as a new response: the
   * CLI never completes the first one.
   */
  reply_started_over: [
    ...freshTurn(),
    ...streamedText("msg-1", "Reading every lea"),
    {
      emit: {
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        max_retries: 10,
        retry_delay_ms: 500,
        error_status: null,
        error: "unknown",
      },
    },
    ...streamedText("msg-2", "Only the"),
    assistant("msg-2", [{ type: "text", text: "Only the garage." }]),
    result(),
  ],
  /**
   * A response whose one sentence comes in several text blocks, as one with
   * cited words does, each reported as it ends; hidden thinking stands
   * between it and the last block.
   */
  text_in_blocks: [
    ...freshTurn(),
    stream({ type: "message_start", message: { id: "msg-1" } }),
    ...textBlock(0, "According to the lease, "),
    assistant("msg-1", [{ type: "text", text: "According to the lease, " }]),
    ...textBlock(1, "the term"),
    assistant("msg-1", [{ type: "text", text: "the term ends" }]),
    ...textBlock(2, " in 2027."),
    assistant("msg-1", [{ type: "text", text: " in 2027." }]),
    stream({
      type: "content_block_start",
      index: 3,
      content_block: { type: "redacted_thinking", data: "" },
    }),
    assistant("msg-1", [{ type: "redacted_thinking", data: "" }]),
    ...textBlock(4, "The annex is silent."),
    assistant("msg-1", [{ type: "text", text: "The annex is silent." }]),
    stream({ type: "message_stop" }),
    result(),
  ],
  /** The same response from a request the CLI did not stream. */
  text_in_blocks_unstreamed: [
    ...freshTurn(),
    assistant("msg-1", [
      { type: "text", text: "According to the lease, " },
      { type: "text", text: "the term ends" },
      { type: "text", text: " in 2027." },
      { type: "redacted_thinking", data: "" },
      { type: "text", text: "The annex is silent." },
    ]),
    result(),
  ],
  /** A response of two text blocks, the first one empty, reported at its end. */
  empty_text_block: [
    ...freshTurn(),
    ...streamedText("msg-1", ""),
    ...textBlock(1, "The second"),
    assistant("msg-1", [
      { type: "text", text: "" },
      { type: "text", text: "The second goes on." },
    ]),
    result(),
  ],
  /** A message written mid-turn joins the turn after the running tool. */
  steered: [
    ...freshTurn(),
    assistant("msg-1", [toolUse("call-long", "Bash", { command: "ls" })]),
    { echoUser: true },
    toolResult("call-long", "notes.md"),
    assistant("msg-2", [{ type: "text", text: "Checked the annex as well." }]),
    result(),
  ],
  /**
   * A command asks for approval; the member declines it with a message
   * written mid-turn, and the turn answers the message.
   */
  steered_over_approval: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("call-rm", "Bash", { command: "rm draft.md" }),
    ]),
    canUseTool(
      "call-rm",
      "Bash",
      { command: "rm draft.md" },
      { decision_reason: FAKE_APPROVAL_REASON },
    ),
    {
      byDecision: {
        // Approved, the message never follows: the turn answers as
        // `approval_outcome` does.
        approved: [
          toolResult("call-rm", ""),
          assistant("msg-2", [{ type: "text", text: FAKE_APPROVED_ANSWER }]),
          result(),
        ],
        denied: [
          { echoUser: true },
          toolResult("call-rm", "The user denied this action.", true),
          assistant("msg-2", [
            { type: "text", text: FAKE_STEERED_OVER_APPROVAL },
          ]),
          result(),
        ],
      },
    },
  ],
  /**
   * The CLI writes its result while it holds the message written mid-turn,
   * then reads it and answers it as a turn of its own.
   */
  steer_held_past_result: [
    ...freshTurn(),
    assistant("msg-1", [toolUse("call-long", "Bash", { command: "ls" })]),
    { expectUser: true },
    toolResult("call-long", "notes.md"),
    assistant("msg-2", [{ type: "text", text: "Only the notes are here." }]),
    result(),
    { aboutUser: "started" },
    { aboutUser: "echo" },
    assistant("msg-3", [{ type: "text", text: "The annex is not here." }]),
    result(),
  ],
  /**
   * Two messages written mid-turn are held past the result: the CLI reads
   * the first and drops the second, then answers the first.
   */
  steers_read_and_dropped_past_result: [
    ...freshTurn(),
    assistant("msg-1", [toolUse("call-long", "Bash", { command: "ls" })]),
    { expectUser: true },
    { expectUser: true },
    toolResult("call-long", "notes.md"),
    result(),
    // The first of the two; the prompt was the first user message taken.
    { aboutUser: "started", index: -2 },
    { aboutUser: "echo", index: -2 },
    { aboutUser: "cancelled" },
    assistant("msg-3", [{ type: "text", text: "The annex is not here." }]),
    result(),
  ],
  /** As above, but the CLI drops the held message unread. */
  steer_dropped_past_result: [
    ...freshTurn(),
    assistant("msg-1", [toolUse("call-long", "Bash", { command: "ls" })]),
    { expectUser: true },
    toolResult("call-long", "notes.md"),
    result(),
    { aboutUser: "cancelled" },
  ],
  /** The turn ends before it takes the message written mid-turn. */
  steer_too_late: [
    ...freshTurn(),
    assistant("msg-1", [toolUse("call-long", "Bash", { command: "ls" })]),
    { expectUser: true },
    toolResult("call-long", "notes.md"),
    result(),
  ],
  interrupt: [
    ...freshTurn(),
    assistant("msg-1", [
      toolUse("call-long", "Bash", { command: "sleep 100" }),
    ]),
    { expect: "interrupt", response: {} },
    result({
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Request was aborted."],
    }),
  ],
  resume_missing: {
    resume: [
      {
        emit: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          num_turns: 0,
          session_id: FAKE_RESUMED_SESSION_ID,
          errors: [
            `No conversation found with session ID: ${FAKE_RESUMED_SESSION_ID}`,
          ],
        },
      },
      { exit: 1 },
    ],
    fresh: [...freshTurn(), result()],
  },
  /**
   * A CLI that types the cause: the reason decides, whatever the text says
   * (here worded unlike any release's).
   */
  resume_missing_typed: {
    resume: [
      {
        emit: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          num_turns: 0,
          session_id: FAKE_RESUMED_SESSION_ID,
          errors: [FAKE_REWORDED_RESUME_REFUSAL],
          startup_failure_reason: "resume_target_not_found",
        },
      },
      { exit: 1 },
    ],
    fresh: [...freshTurn(), result()],
  },
  /** A fork whose source session the CLI no longer has, typed. */
  fork_source_missing_typed: {
    resume: [
      {
        emit: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          num_turns: 0,
          session_id: FAKE_RESUMED_SESSION_ID,
          errors: [FAKE_REWORDED_RESUME_REFUSAL],
          startup_failure_reason: "resume_target_not_found",
        },
      },
      { exit: 1 },
    ],
    fresh: [...freshTurn(), result()],
  },
  /** A typed cause other than a missing session, in missing-session words. */
  resume_refused_typed: {
    resume: [
      {
        emit: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          num_turns: 0,
          session_id: FAKE_RESUMED_SESSION_ID,
          errors: [
            `No conversation found with session ID: ${FAKE_RESUMED_SESSION_ID}`,
          ],
          startup_failure_reason: "worktree_resume_refused",
        },
      },
      { exit: 1 },
    ],
    fresh: [...freshTurn(), result()],
  },
  resume_ok: [...freshTurn(), result()],
  /**
   * The first launch could not save its session and says so as it exits
   * (2.1.319 and later); a later launch runs a plain turn.
   */
  session_writes_lost: {
    firstLaunch: [
      ...freshTurn(),
      result(),
      { untilClosed: true },
      {
        emit: {
          type: "system",
          subtype: "session_writes_lost",
          uuid: "00000000-0000-4000-8000-0000000000aa",
          session_id: "s",
        },
      },
    ],
    laterLaunch: [...freshTurn(), result()],
  },
  /**
   * The first launch leaves a dev server running, so its process is kept;
   * once the test releases it (after the run finished) the server exits,
   * and the CLI says, as it exits, that it could not save the session. A
   * later launch runs a plain turn.
   */
  background_session_writes_lost: {
    firstLaunch: [
      ...freshTurn(),
      ...devServer,
      backgroundTasks([["task-serve", "local_bash"]]),
      result(),
      { sleep: "released" },
      backgroundTasks([]),
      { untilClosed: true },
      {
        emit: {
          type: "system",
          subtype: "session_writes_lost",
          uuid: "00000000-0000-4000-8000-0000000000ab",
          session_id: "s",
        },
      },
    ],
    laterLaunch: [...freshTurn(), result()],
  },
  /** The `--plugin-dir` the turn passed did not load at all. */
  skill_plugin_not_loaded: [
    initialize(),
    registerStella,
    { expectUser: true },
    {
      emitFor: (args) => ({
        type: "system",
        subtype: "init",
        session_id: "s",
        plugins: [],
        plugin_errors: [
          {
            plugin: "inline[0]",
            type: "path-not-found",
            message: "Plugin directory not found",
            path: claudeArgValue(args, "--plugin-dir"),
          },
        ],
      }),
    },
    result(),
  ],
  /** The resumed session holds no entry with the boundary's uuid. */
  fork_missing: {
    resume: [
      {
        emit: {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          num_turns: 0,
          session_id: FAKE_RESUMED_SESSION_ID,
          errors: [
            `No message found with message.uuid of: ${FAKE_FORK_BOUNDARY}`,
          ],
        },
      },
      { exit: 1 },
    ],
    fresh: [...freshTurn(), result()],
  },
  signed_out: [initialize({ tokenSource: "none", apiProvider: "firstParty" })],
  /** An API key would bill the API, not the plan (2.1.309's shape). */
  api_key: [
    initialize({
      tokenSource: "none",
      apiKeySource: "ANTHROPIC_API_KEY",
      apiProvider: "firstParty",
    }),
  ],
  auth_expired: [
    ...freshTurn(),
    assistant(
      "msg-err",
      [{ type: "text", text: "Not logged in · Please run /login" }],
      { error: "authentication_failed" },
    ),
    result({ is_error: true, result: "Not logged in · Please run /login" }),
  ],
  usage_limit: [
    ...freshTurn(),
    {
      emit: {
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        max_retries: 10,
        retry_delay_ms: 500,
        error_status: 529,
        error: "overloaded",
      },
    },
    {
      emit: {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: 1_793_196_000,
          rateLimitType: "five_hour",
        },
      },
    },
    {
      emit: {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: 1_793_900_000,
          rateLimitType: "seven_day_opus",
        },
      },
    },
    assistant("msg-err", [{ type: "text", text: "You've hit your limit" }], {
      error: "rate_limit",
    }),
    result({ is_error: true, result: "You've hit your limit · resets 2pm" }),
  ],
  mcp_unreachable: [
    initialize(),
    {
      expect: "mcp_set_servers",
      response: {
        added: [FAKE_STELLA_SERVER],
        removed: [],
        errors: { [FAKE_STELLA_SERVER]: "ECONNREFUSED" },
      },
    },
  ],
  /** Stella's server is added; every other one fails to start. */
  browser_unreachable: [
    initialize(),
    {
      expect: "mcp_set_servers",
      respond: (request) => {
        const names = Object.keys(
          typeof request["servers"] === "object" && request["servers"] !== null
            ? request["servers"]
            : {},
        );
        return {
          added: names,
          removed: [],
          errors: Object.fromEntries(
            names
              .filter((name) => name !== FAKE_STELLA_SERVER)
              .map((name) => [name, "ECONNREFUSED"]),
          ),
        };
      },
    },
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    result(),
  ],
  malformed: [...freshTurn(), { raw: "{this is not json" }, { sleep: 5000 }],
  /** An answer repeated once more than the CLI repeats it. */
  answer_repeated_twice: [
    ...freshTurn(),
    { control: { subtype: "future_request" } },
    strayAnswer("cli-1"),
    { sleep: 5000 },
  ],
  answer_to_nothing: [
    ...freshTurn(),
    strayAnswer("never-asked"),
    { sleep: 5000 },
  ],
  /** Alive but silent: `initialize` is never answered. */
  unresponsive: [{ sleep: 60_000 }],
  /** A first launch too slow to answer `initialize`; the next one is not. */
  slow_first_start: {
    firstLaunch: [{ sleep: 60_000 }],
    laterLaunch: [...freshTurn(), result()],
  },
  /** A first launch that never says which settings are in effect. */
  slow_first_settings: {
    firstLaunch: [initialize(), { sleep: 60_000 }],
    laterLaunch: [...freshTurn(), result()],
  },
  /** A first launch that never finishes connecting stella's MCP server. */
  slow_first_mcp: {
    firstLaunch: [
      initialize(),
      {
        expect: "get_settings",
        respond: () => settingsInEffect(process.argv),
      },
      { sleep: 60_000 },
    ],
    laterLaunch: [...freshTurn(), result()],
  },
  crash: [
    ...freshTurn(),
    assistant("msg-1", [toolUse("call-x", "Bash", { command: "ls" })]),
    { exit: 3 },
  ],
  /** Requests stella never enables are answered at once, not left pending. */
  unanswerable_requests: [
    ...freshTurn(),
    { control: { subtype: "future_request" } },
    { control: { subtype: "hook_callback", callback_id: "h-1", input: {} } },
    { control: { subtype: "mcp_message", server_name: "x", message: {} } },
    {
      control: {
        subtype: "elicitation",
        mcp_server_name: FAKE_STELLA_SERVER,
        message: "Open this",
        mode: "url",
        url: "https://example.test",
      },
    },
    result(),
  ],
  probe: [
    initialize(),
    {
      expect: "get_usage",
      response: {
        session: {},
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: {
            utilization: 100,
            resets_at: "2099-10-28T14:00:00+00:00",
          },
          seven_day: {
            utilization: 40,
            resets_at: "2026-11-02T10:00:00+00:00",
          },
          seven_day_opus: {
            utilization: 100,
            resets_at: "2026-11-04T10:00:00+00:00",
          },
        },
      },
    },
  ],
  probe_available: [
    initialize(),
    {
      expect: "get_usage",
      response: {
        session: {},
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: {
            utilization: 12,
            resets_at: "2026-10-28T14:00:00+00:00",
          },
          seven_day: null,
        },
      },
    },
  ],
  /**
   * Full auto: a sandboxed command reaches a new host, then a command asks
   * to run outside the sandbox.
   */
  sandbox_network: [
    ...freshTurn(),
    canUseTool("call-net", "SandboxNetworkAccess", { host: FAKE_SANDBOX_HOST }),
    canUseTool(
      "call-escape",
      "Bash",
      { command: FAKE_ESCAPE_COMMAND, dangerouslyDisableSandbox: true },
      { decision_reason: "Run outside of the sandbox" },
    ),
    result(),
  ],
  /**
   * A sandboxed command reaches a new host, then a command names a host for
   * the sandbox to let through; the CLI suggests a rule to remember each.
   */
  sandbox_network_suggested: [
    ...freshTurn(),
    canUseTool(
      "call-net",
      "SandboxNetworkAccess",
      { host: FAKE_SANDBOX_HOST },
      { permission_suggestions: [FAKE_PERMISSION_SUGGESTION] },
    ),
    canUseTool(
      "call-fetch",
      "Bash",
      { command: "git fetch", allowed_domains: [FAKE_SANDBOX_HOST] },
      { permission_suggestions: [FAKE_PERMISSION_SUGGESTION] },
    ),
    result(),
  ],
  /** The CLI refuses to start: the sandbox it must use cannot start. */
  sandbox_unavailable: [
    {
      emit: {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 0,
        session_id: "s",
        errors: [FAKE_SANDBOX_REFUSAL],
      },
    },
    { exit: 1 },
  ],
  /** The same, from a CLI that types the cause and words it otherwise. */
  sandbox_unavailable_typed: [
    {
      emit: {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 0,
        session_id: "s",
        errors: [FAKE_REWORDED_SANDBOX_REFUSAL],
        startup_failure_reason: "sandbox_required_unavailable",
      },
    },
    { exit: 1 },
  ],
  /**
   * `--settings` failed validation and were skipped, so the CLI reports none
   * in effect; the prompt, if it came, would run a command.
   */
  sandbox_not_in_effect: [
    initialize(),
    {
      expect: "get_settings",
      response: {
        ...settingsAnswer({}),
        errors: [
          {
            file: "--settings",
            path: "sandbox",
            message: "Invalid settings.",
          },
        ],
      },
    },
    registerStella,
    { expectUser: true },
    { emit: { type: "system", subtype: "init", session_id: "from-cli" } },
    assistant("msg-1", [toolUse("call-1", "Bash", { command: "ls" })]),
    result(),
  ],
  /**
   * The sandbox is in effect, but the managed settings keep only their own
   * permission rules, so the skill folders' rules do not apply.
   */
  skill_rules_not_in_effect: [
    initialize(),
    {
      expect: "get_settings",
      respond: () => {
        const answer = settingsInEffect(process.argv);
        return {
          ...answer,
          effective: {
            ...answer.effective,
            allowManagedPermissionRulesOnly: true,
          },
        };
      },
    },
    ...freshTurn().slice(1),
    assistant("msg-1", [toolUse("call-1", "Edit", { file_path: "SKILL.md" })]),
    result(),
  ],
  /**
   * The skill folders' `Edit` rules are missing from what the CLI applied,
   * as where `--settings` failed validation; the prompt, if it came, would
   * edit a skill.
   */
  skill_rule_dropped: [
    initialize(),
    {
      expect: "get_settings",
      respond: () => {
        const answer = settingsInEffect(process.argv);
        return {
          ...answer,
          effective: { ...answer.effective, permissions: { deny: [] } },
        };
      },
    },
    ...freshTurn().slice(1),
    assistant("msg-1", [toolUse("call-1", "Edit", { file_path: "SKILL.md" })]),
    result(),
  ],
  /**
   * The managed settings keep only their own permission rules, so the rule
   * that asks before stella's tools does not apply.
   */
  managed_rules_only: managedRulesOnly(["Bash(ls)"]),
  /** As above, and they allow stella's tools ahead. */
  managed_rules_allow_stella: managedRulesOnly(["mcp__stella"]),
  /**
   * Another settings source adds a host and lets commands ask for the rest,
   * so the turn's network limit is not what is in effect; the prompt, if it
   * came, would fetch a page.
   */
  network_widened: [
    initialize(),
    {
      expect: "get_settings",
      respond: () => {
        const answer = settingsInEffect(process.argv);
        const sandbox = recordOf(answer.effective["sandbox"]);
        const network = recordOf(sandbox["network"]);
        return {
          ...answer,
          effective: {
            ...answer.effective,
            sandbox: {
              ...sandbox,
              network: {
                ...network,
                allowedDomains: [
                  ...listOf(network["allowedDomains"]),
                  "example.org",
                ],
                strictAllowlist: false,
              },
            },
          },
        };
      },
    },
    ...freshTurn().slice(1),
    assistant("msg-1", [toolUse("call-1", "Bash", { command: "curl" })]),
    result(),
  ],
  /**
   * Another settings source runs sandboxed commands without asking, so a
   * command could name a host the member never sees.
   */
  network_ask_unasked_commands: [
    initialize(),
    {
      expect: "get_settings",
      respond: () => {
        const answer = settingsInEffect(process.argv);
        const sandbox = recordOf(answer.effective["sandbox"]);
        return {
          ...answer,
          effective: {
            ...answer.effective,
            sandbox: { ...sandbox, autoAllowBashIfSandboxed: true },
          },
        };
      },
    },
    ...freshTurn().slice(1),
    assistant("msg-1", [
      toolUse("call-1", "Bash", {
        command: "curl",
        allowed_domains: ["example.org"],
      }),
    ]),
    result(),
  ],
  /** Another settings source lets `WebFetch` reach a host without asking. */
  network_fetch_allowed: [
    initialize(),
    {
      expect: "get_settings",
      respond: () => {
        const answer = settingsInEffect(process.argv);
        const permissions = recordOf(answer.effective["permissions"]);
        return {
          ...answer,
          effective: {
            ...answer.effective,
            permissions: {
              ...permissions,
              allow: [
                ...listOf(permissions["allow"]),
                "WebFetch(domain:example.org)",
              ],
            },
          },
        };
      },
    },
    ...freshTurn().slice(1),
    assistant("msg-1", [toolUse("call-1", "WebFetch", { url: "x" })]),
    result(),
  ],
  /** A release before the one that keeps a network limit without asking. */
  network_older_release: [
    {
      expect: "initialize",
      response: {
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: [],
        models: MODELS,
        account: SUBSCRIPTION,
        claude_code_version: "2.1.309",
      },
    },
    ...freshTurn().slice(1),
    assistant("msg-1", [toolUse("call-1", "Bash", { command: "curl" })]),
    result(),
  ],
  /** The CLI refuses to say which settings are in effect. */
  settings_unanswered: [
    initialize(),
    {
      expect: "get_settings",
      error: "get_settings is not available on this connection",
    },
    ...freshTurn().slice(1),
    assistant("msg-1", [toolUse("call-1", "Bash", { command: "ls" })]),
    result(),
  ],
  /**
   * Auto mode refused a call its safety check gave no verdict on (2.1.337):
   * the result is an error although it carries the final text.
   */
  auto_unchecked: [
    ...freshTurn(),
    assistant("msg-1", [
      { type: "text", text: "I could not run the command." },
    ]),
    result({
      is_error: true,
      result: "I could not run the command.",
      errors: [
        "1 action did not run because auto mode could not check it. To run them, try again or use another permission mode. [auto_mode_unchecked]",
      ],
      permission_denials: [
        {
          tool_name: "Bash",
          tool_use_id: "call-1",
          tool_input: { command: "ls" },
          auto_mode_unchecked: "no_verdict",
        },
        {
          tool_name: "Write",
          tool_use_id: "call-2",
          tool_input: { file_path: "/w/a.md" },
        },
      ],
    }),
  ],
  /** The same from a release that marks no call and says it in words. */
  auto_unchecked_text: [
    ...freshTurn(),
    result({
      is_error: true,
      result:
        "Auto mode could not check some actions Claude tried, so they did not run.",
      permission_denials: [],
    }),
  ],
  /** A failed turn with a call auto mode judged: not an unchecked one. */
  auto_denied_error: [
    ...freshTurn(),
    result({
      is_error: true,
      result: "API Error: 500",
      permission_denials: [
        {
          tool_name: "Bash",
          tool_use_id: "call-1",
          tool_input: { command: "curl https://example.test" },
        },
      ],
    }),
  ],
  /** A full window whose reset has already passed: the snapshot is stale. */
  /** An earlier release's subscription sign-in, named in `tokenSource`. */
  probe_token_source: [
    initialize(TOKEN_SOURCE_SUBSCRIPTION),
    {
      expect: "get_usage",
      response: {
        session: {},
        rate_limits_available: false,
        rate_limits: null,
      },
    },
  ],
  /** An API key in use beside a subscription account still bills the API. */
  probe_api_key_with_subscription: [
    initialize({ ...SUBSCRIPTION, apiKeySource: "/login managed key" }),
  ],
  probe_empty_account: [initialize({})],
  probe_reset_passed: [
    initialize(),
    {
      expect: "get_usage",
      response: {
        session: {},
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: {
            utilization: 100,
            resets_at: "2020-01-01T00:00:00+00:00",
          },
          seven_day: null,
        },
      },
    },
  ],
  probe_signed_out: [
    initialize({ tokenSource: "none", apiProvider: "firstParty" }),
  ],
  /** The default row resolves to a model the CLI does not list. */
  probe_default_unlisted: [
    initialize(SUBSCRIPTION, [defaultRow(FAKE_UNLISTED_DEFAULT), SONNET]),
    {
      expect: "get_usage",
      response: {
        session: {},
        rate_limits_available: false,
        rate_limits: null,
      },
    },
  ],
} as const satisfies Record<string, FakeScenario>;

export type FakeScenarioName = keyof typeof FAKE_SCENARIOS;

const isScenario = (name: string): name is FakeScenarioName =>
  Object.hasOwn(FAKE_SCENARIOS, name);

/**
 * The CLI's own refusals of its session flags, as the pinned version words
 * them: it writes the error and exits before any protocol message.
 */
const refusedSessionArgs = (args: readonly string[]): string | null => {
  const resumes = hasClaudeFlag(args, "--resume");
  if (hasClaudeFlag(args, "--resume-session-at") && !resumes) {
    return "Error: --resume-session-at requires --resume";
  }
  if (
    hasClaudeFlag(args, "--session-id") &&
    resumes &&
    !hasClaudeFlag(args, "--fork-session")
  ) {
    return "Error: --session-id can only be used with --continue or --resume if --fork-session is also specified.";
  }
  return null;
};

/** What the CLI writes about a user message it took (`lastUser` steps). */
const aboutUser = (
  { aboutUser: what, index = -1 }: Extract<FakeStep, { aboutUser: unknown }>,
  users: readonly Record<string, unknown>[],
) => {
  const user = users.at(index);
  return what === "echo"
    ? {
        type: "user",
        message: user?.["message"],
        parent_tool_use_id: null,
        session_id: "s",
        uuid: user?.["uuid"],
        isReplay: true,
      }
    : {
        type: "command_lifecycle",
        command_uuid: user?.["uuid"],
        state: what,
        uuid: crypto.randomUUID(),
        session_id: "s",
      };
};

export const stepsFor = (
  scenario: FakeScenario,
  args: readonly string[],
  earlierLaunches = 0,
): readonly FakeStep[] => {
  if ("firstLaunch" in scenario) {
    return earlierLaunches === 0 ? scenario.firstLaunch : scenario.laterLaunch;
  }
  if (!("resume" in scenario)) {
    return scenario;
  }
  return hasClaudeFlag(args, "--resume") ? scenario.resume : scenario.fresh;
};

const pause = async (sleep: number | "released") => {
  if (sleep !== "released") {
    await Bun.sleep(sleep);
    return;
  }
  const release = `${process.env["FAKE_HARNESS_LOG"] ?? ""}.release`;
  while (!existsSync(release)) {
    await Bun.sleep(10);
  }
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

const IncomingSchema = v.looseObject({
  type: v.string(),
  request_id: v.optional(v.string()),
  request: v.optional(v.looseObject({ subtype: v.string() })),
  response: v.optional(v.looseObject({ request_id: v.optional(v.string()) })),
});

const Base64Schema = v.pipe(
  v.string(),
  v.minLength(1),
  v.regex(/^[A-Za-z0-9+/]+={0,2}$/u),
);

/** A user message's content as the Messages API takes it from the CLI. */
const UserContentSchema = v.union([
  v.string(),
  v.array(
    v.variant("type", [
      v.strictObject({ type: v.literal("text"), text: v.string() }),
      v.strictObject({
        type: v.literal("image"),
        source: v.strictObject({
          type: v.literal("base64"),
          media_type: v.picklist([
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
          ]),
          data: Base64Schema,
        }),
      }),
      v.strictObject({
        type: v.literal("document"),
        source: v.strictObject({
          type: v.literal("base64"),
          media_type: v.literal("application/pdf"),
          data: Base64Schema,
        }),
      }),
    ]),
  ),
]);

/**
 * A user message as the CLI takes it as written. Without `client_composed`,
 * the CLI would read an `@/path` in the text as a file to inline and a
 * leading `/name` as a command, so the fake refuses it.
 */
const UserInputSchema = v.looseObject({
  message: v.strictObject({
    role: v.literal("user"),
    content: UserContentSchema,
  }),
  client_composed: v.literal(true),
});

/**
 * Who wrote a user message: a person, stamped `origin: { kind: "human" }`,
 * or the host, stamped `isSynthetic`. The fake refuses a message that says
 * neither or both, as the CLI's trust checks would misread it.
 */
const ProvenanceSchema = v.union([
  v.looseObject({
    origin: v.strictObject({ kind: v.literal("human") }),
    isSynthetic: v.optional(v.literal(false)),
    shouldQuery: v.optional(v.literal(true)),
  }),
  v.looseObject({
    origin: v.optional(v.undefined()),
    isSynthetic: v.literal(true),
    shouldQuery: v.optional(v.boolean()),
  }),
]);

/** Host text kept in the conversation without a model turn of its own. */
const ContextInputSchema = v.looseObject({
  isSynthetic: v.literal(true),
  shouldQuery: v.literal(false),
  uuid: v.string(),
});

/** Environment variables the adapter sets or must drop, as the CLI saw them. */
const OBSERVED_ENV =
  /^(?:ANTHROPIC_|CLAUDE|AWS_BEARER_TOKEN_BEDROCK$|DISABLE_AUTOUPDATER$|ENABLE_CLAUDEAI_MCP_SERVERS$|FAKE_KEEP$|BUN_INSTALL_CACHE_DIR$|npm_config_cache$|PIP_CACHE_DIR$|UV_CACHE_DIR$|PLAYWRIGHT_BROWSERS_PATH$|XDG_CACHE_HOME$)/u;

/** A permission answer as the client sends it. */
const PermissionAnswerSchema = v.looseObject({
  response: v.looseObject({
    response: v.looseObject({ behavior: v.string() }),
  }),
});

/** The control response an `expect` step answers its request with. */
const controlAnswer = (
  step: Extract<FakeStep, { expect: string }>,
  requestId: string | undefined,
  request: Record<string, unknown>,
) =>
  step.error === undefined
    ? {
        subtype: "success",
        request_id: requestId,
        response: step.respond?.(request) ?? step.response ?? {},
      }
    : { subtype: "error", request_id: requestId, error: step.error };

const AllowAnswerSchema = v.object({
  response: v.object({
    response: v.variant("behavior", [
      v.object({
        behavior: v.literal("allow"),
        updatedInput: v.object({ called: v.string() }),
        updatedPermissions: v.optional(
          v.array(
            v.object({ rules: v.array(v.object({ toolName: v.string() })) }),
          ),
          [],
        ),
      }),
      v.object({ behavior: v.literal("deny") }),
    ]),
  }),
});

/**
 * Whether the CLI asks its client before a stella tool, in its documented
 * order: an `ask` rule first, then the allowed tools and the rules its answers
 * added, then the permission mode. Auto mode's own check stands in as one
 * that lets every call through.
 */
const asksBeforeStella = (
  args: readonly string[],
  tool: string,
  sessionRules: ReadonlySet<string>,
) => {
  const server = `mcp__${FAKE_STELLA_SERVER}`;
  const permissions = recordOf(flagSettings(args)["permissions"]);
  if (listOf(permissions["ask"]).includes(server)) {
    return true;
  }
  if (
    sessionRules.has(tool) ||
    (claudeArgValue(args, "--allowedTools") ?? "").split(",").includes(server)
  ) {
    return false;
  }
  return claudeArgValue(args, "--permission-mode") !== "auto";
};

/** The tools an answer allowed for the rest of this process. */
const SESSION_RULES = new Set<string>();

/** The `call_stella_tools` act, by the turn and by its subagent. */
const playStellaTools = async ({
  registeredServers,
  write,
  log,
  take,
}: PlayBrowseOptions & {
  take: (queue: "responses") => Promise<unknown>;
}) => {
  const tools = await listedStellaTools(
    claudeMcpEndpoints(registeredServers).get(FAKE_STELLA_SERVER),
  );
  for (const agent of ["main", "subagent"] as const) {
    const parent = {
      parent_tool_use_id: agent === "main" ? null : FAKE_SUBAGENT_CALL,
      session_id: "s",
    };
    for (const tool of tools) {
      const id = `${agent}-${tool.name}`;
      const name = `mcp__${FAKE_STELLA_SERVER}__${tool.name}`;
      write({
        type: "assistant",
        message: {
          id: `msg-${id}`,
          role: "assistant",
          content: [toolUse(id, name, tool.arguments)],
          stop_reason: null,
        },
        uuid: `msg-${id}-uuid`,
        ...parent,
      });
      let runs = true;
      if (asksBeforeStella(process.argv, name, SESSION_RULES)) {
        write({
          type: "control_request",
          request_id: `ask-${id}`,
          request: {
            subtype: "can_use_tool",
            tool_name: name,
            input: tool.arguments,
            tool_use_id: id,
            permission_suggestions: [
              {
                type: "addRules",
                rules: [{ toolName: name }],
                behavior: "allow",
                destination: "localSettings",
              },
            ],
            ...(agent === "main" ? {} : { agent_id: "agent-1" }),
          },
        });
        // await-in-loop: the CLI waits for each answer.
        const { response } = v.parse(
          AllowAnswerSchema,
          await take("responses"),
        ).response;
        runs =
          response.behavior === "allow" &&
          response.updatedInput.called === tool.name;
        if (response.behavior === "allow") {
          for (const { rules } of response.updatedPermissions) {
            for (const { toolName } of rules) {
              SESSION_RULES.add(toolName);
            }
          }
        }
      }
      if (runs) {
        log({ ran: { agent, tool: tool.name } });
      }
      write({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: runs ? "{}" : "The user denied this action.",
              is_error: !runs,
            },
          ],
        },
        ...parent,
      });
    }
  }
};

type PlayBrowseOptions = {
  /** The servers `mcp_set_servers` registered. */
  registeredServers: unknown;
  write: (message: object) => void;
  log: (entry: object) => void;
};

/** The `browse` step: each call the agent made, then its answer. */
const playBrowse = async ({
  registeredServers,
  write,
  log,
}: PlayBrowseOptions) => {
  const browsed = await browseAsAgent({
    browserServer: FAKE_BROWSER_SERVER,
    endpoints: claudeMcpEndpoints(registeredServers),
    stellaServer: FAKE_STELLA_SERVER,
  });
  // Kept on this computer, for the test to see what the agent read.
  log({ pageCanaries: browsed.read });
  for (const call of browsed.steps) {
    write({
      type: "assistant",
      message: {
        id: `msg-${call.id}`,
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: call.id,
            name: `mcp__${call.server}__${call.tool}`,
            input: call.arguments,
          },
        ],
        stop_reason: null,
      },
      parent_tool_use_id: null,
      session_id: "s",
      uuid: `msg-${call.id}-uuid`,
    });
    write({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: call.id,
            content: [{ type: "text", text: call.text }],
            is_error: call.isError,
          },
        ],
      },
      parent_tool_use_id: null,
      session_id: "s",
    });
  }
  write({
    type: "assistant",
    message: {
      id: "msg-browse-answer",
      role: "assistant",
      content: [{ type: "text", text: browsed.answer }],
      stop_reason: null,
    },
    parent_tool_use_id: null,
    session_id: "s",
    uuid: "msg-browse-answer-uuid",
  });
};

const ACTS = {
  browse: playBrowse,
  call_stella_tools: playStellaTools,
  /** The CLI saves what a background task reported. */
  save_report: ({ log }: { log: (entry: object) => void }) => {
    log({ savedReport: true });
  },
};

export const run = async (
  steps: readonly FakeStep[],
  log: (entry: object) => void,
) => {
  const { reading, take, write } = openFakeHarnessPeer({
    schema: IncomingSchema,
    queueOf: (message) => {
      switch (message.type) {
        case "control_request":
          return "requests";
        case "control_response":
          // As the CLI does: every answer it reads comes back as written.
          if (hasClaudeFlag(process.argv, "--replay-user-messages")) {
            write(message);
          }
          return "responses";
        case "user": {
          if (
            !v.is(UserInputSchema, message) ||
            !v.is(ProvenanceSchema, message)
          ) {
            log({ refusedInput: "user" });
            process.exit(96);
          }
          const context = v.safeParse(ContextInputSchema, message);
          if (!context.success) {
            return "users";
          }
          // As the CLI does: taken into the conversation and echoed, then
          // ended with a result of its own, without a model request.
          write({
            type: "user",
            message: message.message,
            parent_tool_use_id: null,
            session_id: "s",
            uuid: context.output.uuid,
            isReplay: true,
            isSynthetic: true,
          });
          write({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "",
            num_turns: 0,
            session_id: "s",
            user_message_uuid: context.output.uuid,
            user_message_uuids: [context.output.uuid],
          });
          return null;
        }
        default:
          return null;
      }
    },
    log,
  });

  /**
   * The CLI exits once its client closes stdin. Until then it still stops
   * the background tasks it is asked to; anything else stays unanswered, as
   * the script left it.
   */
  const answerUntilClosed = async () => {
    for (;;) {
      // await-in-loop: one request at a time, in the order they arrived.
      const message = await take("requests");
      if (message === null) {
        return;
      }
      if (message.request?.subtype === "stop_task") {
        log({ stoppedTask: message.request["task_id"] });
        write({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: message.request_id,
            response: {},
          },
        });
      }
    }
  };

  /**
   * The client's next control request for an `expect` step. A script that
   * does not ask about `get_settings` answers it as the CLI does where
   * `--settings` loaded.
   */
  const nextRequest = async (expected: string) => {
    for (;;) {
      // await-in-loop: one request at a time, in the order they arrived.
      const message = await take("requests");
      if (
        message === null ||
        expected === "get_settings" ||
        message.request?.subtype !== "get_settings"
      ) {
        return message;
      }
      write({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: settingsInEffect(process.argv),
        },
      });
    }
  };

  let cliRequestId = 0;
  let registeredServers: unknown = undefined;
  /** The client's answer to the last control request a step sent. */
  let lastResponse: { response?: unknown } | null = null;
  const users: Record<string, unknown>[] = [];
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
      if (message.request?.subtype !== step.expect) {
        log({ unexpected: message.request?.subtype, wanted: step.expect });
        process.exit(97);
      }
      if (step.expect === "mcp_set_servers") {
        registeredServers = message.request["servers"];
      }
      write({
        type: "control_response",
        response: controlAnswer(step, message.request_id, message.request),
      });
    } else if ("expectUser" in step) {
      const user = await take("users");
      if (user === null) {
        return;
      }
      users.push(user);
    } else if ("aboutUser" in step) {
      write(aboutUser(step, users));
    } else if ("echoUser" in step) {
      const message = await take("users");
      if (message === null) {
        return;
      }
      // A steer is taken at the agent's next step; any other priority would
      // play differently on the real CLI.
      if (message["priority"] !== CLAUDE_STEER_PRIORITY) {
        log({ steerPriority: message["priority"] ?? null });
        process.exit(95);
      }
      write({
        type: "user",
        message: message["message"],
        parent_tool_use_id: null,
        session_id: "s",
        uuid: message["uuid"],
        isReplay: true,
      });
    } else if ("emit" in step) {
      write(step.emit);
    } else if ("answerUser" in step) {
      write(step.answerUser(users.at(-1) ?? {}));
    } else if ("emitFor" in step) {
      write(step.emitFor(process.argv));
    } else if ("untilClosed" in step) {
      await answerUntilClosed();
    } else if ("control" in step) {
      cliRequestId += 1;
      write({
        type: "control_request",
        request_id: `cli-${String(cliRequestId)}`,
        request: step.control,
      });
      lastResponse = await take("responses");
      if (lastResponse === null) {
        return;
      }
    } else if ("byDecision" in step) {
      const answer = v.safeParse(PermissionAnswerSchema, lastResponse);
      const approved =
        answer.success && answer.output.response.response.behavior === "allow";
      log({
        decision: answer.success ? answer.output.response.response : null,
      });
      const branch = approved
        ? step.byDecision.approved
        : step.byDecision.denied;
      pushEach(pendingSteps, branch.toReversed());
    } else if ("cancelLast" in step) {
      write({ type: "control_cancel_request", request_id: "cli-withdrawn" });
    } else if ("raw" in step) {
      process.stdout.write(`${step.raw}\n`);
    } else if ("sleep" in step) {
      await pause(step.sleep);
    } else if ("act" in step) {
      await ACTS[step.act]({ registeredServers, write, log, take });
    } else {
      process.exit(step.exit);
    }
  }
  await answerUntilClosed();
  await reading;
};

if (import.meta.main) {
  const scenario = process.argv[2] ?? "";
  const args = process.argv.slice(3);
  const earlierLaunches = launchesLogged();
  const log = fakeHarnessLog();
  log({
    startup: {
      pid: process.pid,
      args,
      cwd: process.cwd(),
      path: process.env["PATH"],
      env: Object.fromEntries(
        Object.entries(process.env).filter(([name]) => OBSERVED_ENV.test(name)),
      ),
    },
  });
  if (!isScenario(scenario)) {
    log({ unknownScenario: scenario });
    process.exit(98);
  }
  const refused = refusedSessionArgs(args);
  if (refused !== null) {
    log({ refused });
    process.stderr.write(`${refused}\n`);
    process.exit(1);
  }
  await run(stepsFor(FAKE_SCENARIOS[scenario], args, earlierLaunches), log);
  process.exit(0);
}
