import { panic, Result } from "better-result";
import { homedir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_STELLA_WRITES,
  CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS,
  CHAT_LOCAL_RUN_WEB_SEARCH,
  CHAT_LOCAL_RUN_WEB_SEARCH_BY_HARNESS,
} from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerReasoningEffort,
  knownReasoningEfforts,
  networkAllowsApprovals,
} from "@stll/api-contract/desktop-runner";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { createDetached, type DetachedRejectionSink } from "@stll/errors";
import { Temporal } from "@stll/time";

import type { ProtocolLog } from "../../protocol-log";
import {
  allowedDomainsOf,
  asksForNetwork,
  type HarnessAdapter,
  type HarnessAuth,
  type HarnessCapability,
  type HarnessCapabilityRecord,
  type HarnessCompletionInput,
  type HarnessContinuationRequest,
  type HarnessInputFile,
  type HarnessInputFileType,
  type HarnessLiveSession,
  type HarnessModel,
  type HarnessProbe,
  HarnessProbeError,
  type HarnessRunPolicy,
  HarnessStartError,
  type HarnessTurn,
  type HarnessTurnInput,
  type HarnessUsageLimit,
  limitsNetwork,
  networkPolicyRefusal,
} from "../adapter";
import {
  type HarnessBoundary,
  type HarnessContinuation,
  type HarnessFailure,
  type HarnessSessionId,
  harnessSessionId,
  lostSessionContinuation,
  sessionHoldsHistory,
} from "../events";
import { MEMBER_WAIT_CALL_TIMEOUT_MS } from "../member-wait";
import { packageCacheEnvironment } from "../package-cache";
import { sandboxReads } from "../sandbox-reads";
import { redactingSkillPaths } from "../skill-redaction";
import { knownStellaTools } from "../stella-tools";
import { toolPathEnvironment } from "../tool-path";
import {
  buildTurnParts,
  buildTurnPrompt,
  handoffText,
  type HarnessTurnParts,
} from "../transcript-handoff";
import { settlesWithin } from "../turn-lifecycle";
import { CLAUDE_SETTINGS_FLAG, type ClaudeArg } from "./argv";
import {
  CLAUDE_TASK_STOP_DECLARATION,
  ClaudeProcess,
  isSessionUnsaved,
} from "./background";
import {
  type ClaudeCliClient,
  type ClaudeCliHandlers,
  type ClaudeCliLaunch,
  startClaudeCli,
} from "./cli-client";
import {
  classifyStartupRefusal,
  type ClaudeStartupRefusal,
  usageLimitResetsAt,
} from "./errors";
import {
  type ClaudeUserContentBlock,
  GetUsageResponseSchema,
  InitializeResponseSchema,
  McpSetServersResponseSchema,
  permissionModeConfirmed,
  StartupResultSchema,
} from "./protocol";
import { confines, settingsNotInEffect } from "./settings-in-effect";
import {
  openSkillPlugin,
  removeSkillPlugin,
  SKILL_PLUGIN_NAME,
  type SkillPlugin,
  skillPluginPermissions,
} from "./skill-plugin";
import { ClaudeCodeTurnSession, type ClaudeTurnNetwork } from "./turn";
import {
  ClaudeWarmCompletion,
  WARM_COMPLETION_STOPPED,
} from "./warm-completion";

/**
 * Claude Code over its stream-json stdio mode, one CLI process per turn,
 * driven the way the Agent SDK drives it: an `initialize` control request,
 * the turn's user message, permission prompts as `can_use_tool` control
 * requests. The process runs with a stella-owned `CLAUDE_CONFIG_DIR`, so the
 * user's own Claude Code settings, sessions and sign-in stay untouched, and
 * a session started here resumes from the transcript that directory keeps.
 *
 * The turn runs on the subscription signed in to that directory, never on an
 * API key: variables that would switch the CLI to an API key, a third-party
 * provider or another endpoint are dropped from its environment, and a
 * sign-in that would bill an API key reads as signed out.
 *
 * Approach adapted from t3code (MIT, `ClaudeAdapterV2.ts` and
 * `ClaudeProvider.ts`): account and models from `initialize` without a
 * prompt, a stdio permission prompt tool, resume by native session id.
 */

export const claudeCodeLaunch = (executable: string): ClaudeCliLaunch => ({
  executable,
  args: [],
});

export type ClaudeCodeHarnessAdapterOptions = {
  /** The managed CLI; never resolved from `PATH`. */
  launch: ClaudeCliLaunch;
  /** stella-owned configuration directory, never the user's `~/.claude`. */
  claudeConfigDir: string;
  /** Base environment; credential and endpoint overrides are dropped. */
  environment: Readonly<Record<string, string>>;
  /**
   * How long an interrupt or a shutdown waits before the process is killed,
   * and how long a killed process gets before SIGKILL.
   */
  gracePeriodMs: number;
  /** How long any control request to the harness waits for its answer. */
  requestTimeoutMs: number;
  /** See `HarnessProcessDeadlines.startupRequestMs`. */
  startupRequestTimeoutMs?: number;
  /** See `HarnessProcessDeadlines.schedule`. */
  scheduleRequestTimeout?: ScheduleTimeout;
  /** Receives failures of background work, such as a process shutdown. */
  onBackgroundError: DetachedRejectionSink;
  /** Where the CLI's protocol lines go, redacted. */
  protocolLog: ProtocolLog;
  /** The platform the CLI runs on, which decides whether it can sandbox. */
  platform: NodeJS.Platform;
};

/** What this adapter does with Claude Code. */
// Typed, not literal: every row could turn off, so each is a real check.
export const CLAUDE_CODE_CAPABILITIES: HarnessCapabilityRecord = {
  approvals: true,
  interrupt: true,
  resume: true,
  // The turn's images and PDFs open the user message as content blocks.
  image_input: true,
  // A user message written while the turn runs joins it at the next step.
  steer: true,
  // `--fork-session --resume-session-at` copies the session through one
  // transcript entry into a new session.
  fork: true,
  // No tools and no server, answering through `--json-schema`'s structured
  // output tool (`startCompletion`).
  completion: true,
  // A completion's images and PDFs open its user message as content blocks.
  completion_attachments: true,
  // The OS sandbox's proxy holds commands to the listed hosts, and the tools
  // that reach the network from the CLI itself are off; only on a release
  // and platform where that holds (`keepsNetworkPolicy`).
  network_policy: true,
  // The proxy asks about each host it was not given, and the turn puts the
  // request to the member; same releases and platforms as `network_policy`.
  network_ask: true,
  // The answers are keyed by question; one left out was not answered.
  partial_answers: true,
};

/** Claude reads images and PDFs as model input. */
const CLAUDE_CODE_INPUT_FILE_TYPES = [
  "image",
  "pdf",
] as const satisfies readonly HarnessInputFileType[];

const inputFileBlock = (file: HarnessInputFile): ClaudeUserContentBlock => {
  switch (file.type) {
    case "image":
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: file.mediaType,
          data: file.base64,
        },
      };
    case "pdf":
      return {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: file.base64,
        },
      };
    default:
      file satisfies never;
      return panic("Claude Code adapter: unknown input file");
  }
};

/**
 * The turn's user message. Files come first, as the API advises, and the
 * text after them still names each file's copy, so the agent can open it.
 */
const userContent = (
  files: readonly HarnessInputFile[],
  text: string,
): ClaudeUserContentBlock[] => [
  ...files.map(inputFileBlock),
  { type: "text", text },
];

/** How the organization's network reaches the turn's permission requests. */
const turnNetworkOf = (
  policy: HarnessTurnInput["policy"],
): ClaudeTurnNetwork => {
  if (asksForNetwork(policy)) {
    return "ask";
  }
  return limitsNetwork(policy) ? "limited" : "open";
};

/** The capabilities only a release and platform that keep a limit report. */
const NETWORK_CAPABILITIES: ReadonlySet<HarnessCapability> = new Set([
  "network_policy",
  "network_ask",
]);

/**
 * What the probed release can do here: everything in the table, except a
 * network limit where the release or the platform cannot keep a turn to it.
 */
const capabilities = (
  platform: NodeJS.Platform,
  version: string,
): HarnessCapability[] =>
  Object.entries(CLAUDE_CODE_CAPABILITIES).flatMap(([capability, supported]) =>
    supported &&
    isCapability(capability) &&
    (!NETWORK_CAPABILITIES.has(capability) ||
      keepsNetworkPolicy(platform, version))
      ? [capability]
      : [],
  );

const isCapability = (value: string): value is HarnessCapability =>
  Object.hasOwn(CLAUDE_CODE_CAPABILITIES, value);

/**
 * The CLI's permission mode per approval mode. In `plan`, nothing that
 * changes files runs without asking: the agent reads and researches, then
 * calls `ExitPlanMode` with its plan, which is asked about like any call. In
 * `acceptEdits`, edits inside the working directory go ahead and anything
 * else, including a path outside it, is asked about through the permission
 * prompt; in `auto`, the CLI's own review approves what it judges safe and
 * asks about the rest. Full auto adds the CLI's OS sandbox to `acceptEdits`
 * (see `sandboxSettings`). A mode that skips permission checks is never
 * used: it would also approve a command's request to leave the sandbox.
 */
const PERMISSION_MODE = {
  plan: "plan",
  ask: "acceptEdits",
  auto: "auto",
  full_auto: "acceptEdits",
} as const satisfies Record<HarnessRunPolicy["approvals"], string>;
/**
 * The built-in tools by the turn's network. `open`: the CLI's own set.
 * Outside full auto its sandbox is off; in full auto the sandbox's proxy
 * asks about each new host, and the turn lets through only the hosts the
 * run's skills declare (`networkHosts`) and asks the member about any other.
 * A limited network (`networkLimitedSettings`) gets only the tools that work
 * on this computer alone.
 */
const toolsArgs = (input: HarnessTurnInput): ClaudeArg[] =>
  limitsNetwork(input.policy)
    ? [{ flag: "--tools", value: NETWORK_LIMITED_TOOLS.join(",") }]
    : [];

/**
 * Where the CLI's OS sandbox runs: macOS (Seatbelt). The pinned release's
 * Windows sandbox is not generally available, so full auto is not offered
 * there.
 */
const SANDBOX_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin"]);

/**
 * Where, in the CLI's configuration directory, it keeps the shell snapshot
 * every Bash command sources first.
 */
const SHELL_SNAPSHOTS_FOLDER = "shell-snapshots";

/**
 * What the turn's commands read, besides its own folder and cache, inside
 * the paths the desktop keeps unreadable: the managed tools, the
 * CLI's own release (its bundled ripgrep), its shell snapshots and the
 * turn's skill plugin, whose links lead to the skill folders.
 */
const neededReads = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  skills: SkillPlugin | null,
) => [
  ...input.toolPath,
  path.dirname(options.launch.executable),
  path.join(options.claudeConfigDir, SHELL_SNAPSHOTS_FOLDER),
  ...(skills === null ? [] : [skills.dir]),
];

/**
 * Full auto's sandbox, passed with `--settings`. Bash commands run inside the
 * OS sandbox, which confines writes to the working directory, the sandbox's
 * own temp directory (its `TMPDIR`) and the package cache, and they run
 * without asking. A skill folder is never writable, even one inside that temp
 * directory. Reads of the paths the desktop names are refused, other chats'
 * folders among them, except for what the turn itself needs inside them
 * (see `neededReads`). A command that asks to run outside the sandbox is
 * asked about like any other action, never approved on its own. When the
 * sandbox cannot start the CLI refuses to start instead of running commands
 * unconfined.
 */
const sandboxSettings = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  skills: SkillPlugin | null,
) => {
  const skillFolders = (skills?.folders ?? []).map(
    ({ path: folder }) => folder,
  );
  const reads = sandboxReads({
    unreadable: input.unreadablePaths,
    workspace: input.workspaceDir,
    cache: input.cacheDir,
    needed: neededReads(options, input, skills),
  });
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: true,
      filesystem: {
        allowWrite: [input.cacheDir],
        ...(skillFolders.length > 0 ? { denyWrite: skillFolders } : {}),
        ...(reads.deny.length > 0 ? { denyRead: reads.deny } : {}),
        ...(reads.allow.length > 0 ? { allowRead: reads.allow } : {}),
      },
    },
  };
};

/**
 * The CLI mode a plan-level turn continues in once its plan is approved:
 * Ask's. The CLI on its own would return to `default`, which also asks about
 * edits; the mode the thread used before Plan is not known here, and Ask is
 * the mode every harness supports.
 */
const APPROVED_PLAN_MODE = PERMISSION_MODE.ask;

const approvalModes = (
  platform: NodeJS.Platform,
): DesktopRunnerApprovalMode[] =>
  DESKTOP_RUNNER_APPROVAL_MODES.filter(
    (mode) => mode !== "full_auto" || SANDBOX_PLATFORMS.has(platform),
  );

/**
 * Where the level asks about stella's writes, an `ask` rule sends each call to
 * `can_use_tool` before any allow rule, and before auto's own check, decides.
 */
const askRules = ({ mcp, policy: { approvals } }: HarnessTurnInput) =>
  CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS["claude-code"][approvals] ===
  CHAT_LOCAL_RUN_STELLA_WRITES.asks
    ? { ask: [`mcp__${mcp.serverName}`] }
    : null;

/**
 * The turn's `--settings`, which load even with an empty `--setting-sources`:
 * the sandbox in full auto and the rules for its skill folders. They stay on
 * the command line: the CLI reads settings from `initialize` only behind an
 * internal launch flag, and applies them exactly as `--settings`. A turn
 * that sends any checks they are in effect before it runs (see
 * `openSession`).
 */
const turnSettings = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  skills: SkillPlugin | null,
) => {
  const asks = askRules(input);
  if (limitsNetwork(input.policy)) {
    const settings = networkLimitedSettings(options, input, skills);
    return {
      ...settings,
      permissions: { ...settings.permissions, ...asks },
    };
  }
  return {
    ...(input.policy.approvals === "full_auto"
      ? sandboxSettings(options, input, skills)
      : {}),
    ...(skills === null && asks === null
      ? {}
      : {
          permissions: {
            ...(skills === null
              ? {}
              : skillPluginPermissions(skills, options.platform)),
            ...asks,
          },
        }),
  };
};

/**
 * A turn whose network the organization limits, at every permission level:
 * full auto's sandbox, with these differences. Its proxy lets commands reach
 * only the listed hosts (none when the network is `closed`) and refuses every
 * other host without asking (`strictAllowlist`); no command runs outside it,
 * even one the member would allow; and the tools that reach the network from
 * the CLI itself are denied by rule. Below full auto, commands are still
 * asked about as the level says. The CLI reports all of it in effect before
 * the prompt is sent (`openSession`).
 *
 * An `ask` network differs in two ways. The proxy asks about each host it
 * was not given instead of refusing it (`strictAllowlist` off), and the turn
 * puts each such request to the member. And no command runs without the
 * member's approval, even in full auto (`autoAllowBashIfSandboxed` off): a
 * command may name hosts for the sandbox to let through, which only the
 * approval of the command itself, carrying them, puts before the member.
 * `auto` is refused before the CLI starts: its own review approves a
 * command together with the hosts it names.
 */
const networkLimitedSettings = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  skills: SkillPlugin | null,
) => {
  const { sandbox } = sandboxSettings(options, input, skills);
  const skillRules =
    skills === null ? null : skillPluginPermissions(skills, options.platform);
  const asks = asksForNetwork(input.policy);
  return {
    sandbox: {
      ...sandbox,
      autoAllowBashIfSandboxed: !asks && input.policy.approvals === "full_auto",
      allowUnsandboxedCommands: false,
      network: {
        allowedDomains: [...allowedDomainsOf(input.policy)],
        strictAllowlist: !asks,
      },
    },
    permissions: {
      ...(skillRules === null ? {} : { allow: skillRules.allow }),
      deny: [...(skillRules?.deny ?? []), ...NETWORK_TOOL_DENY_RULES],
    },
  };
};

const settingsArgs = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  skills: SkillPlugin | null,
): ClaudeArg[] => {
  const settings = turnSettings(options, input, skills);
  return Object.keys(settings).length === 0
    ? []
    : [{ flag: CLAUDE_SETTINGS_FLAG, settings }];
};

/**
 * Variables dropped from the CLI's environment: an API key, auth token,
 * third-party provider switch or endpoint would move billing off the
 * subscription or send the turn elsewhere, and a parent Claude Code session's
 * markers would change how the CLI behaves.
 */
const STRIPPED_ENV_PREFIXES = ["ANTHROPIC_", "CLAUDE_"] as const;
const STRIPPED_ENV_NAMES: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "AWS_BEARER_TOKEN_BEDROCK",
]);

/** Set for every CLI process stella starts. */
const FIXED_ENV = {
  // The managed release is replaced by the desktop, never by the CLI.
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  // Recover from a damaged `.claude.json` from its newest good backup instead
  // of failing headless startup with `config_file_invalid`.
  CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP: "1",
  // Connectors from the claude.ai account are not part of a stella turn.
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
} as const;

/** The CLI's web search tool, pre-allowed where the level runs it unasked. */
const WEB_SEARCH_TOOL = "WebSearch";

/**
 * The releases whose sandbox can hold a turn to the organization's network
 * limit: their settings schema has `sandbox.network.strictAllowlist`, which
 * refuses every host `allowedDomains` does not list instead of asking.
 */
const NETWORK_POLICY_RANGE = ">=2.1.335";

/**
 * The built-in tools a turn whose network the organization limits is given
 * (`--tools`): each works on this computer alone, and the commands Bash runs
 * stay inside the sandbox. A tool a later release adds stays off until it is
 * checked and listed here. Every name is one the pinned release defines.
 */
const NETWORK_LIMITED_TOOLS = [
  "Bash",
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "NotebookEdit",
  "TodoWrite",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TaskStop",
  "Agent",
  "Task",
  "AskUserQuestion",
  "ExitPlanMode",
  "Skill",
  "ToolSearch",
] as const;

/**
 * Built-in tools that reach the network from the CLI itself, outside the
 * sandbox. Beside being left out of `--tools`, a limited turn denies them by
 * rule, which the CLI reports in effect before the prompt is sent.
 */
const NETWORK_TOOL_DENY_RULES = ["WebFetch", WEB_SEARCH_TOOL] as const;

/** Whether this release, on this platform, can keep a turn to a network limit. */
const keepsNetworkPolicy = (platform: NodeJS.Platform, version: string) =>
  SANDBOX_PLATFORMS.has(platform) &&
  Bun.semver.satisfies(version, NETWORK_POLICY_RANGE);

/**
 * The tools that run without the CLI asking. stella's tools are here only
 * where the level runs its writes unasked; elsewhere each call asks, and the
 * turn answers for those that only read (`knownStellaTools`). The browser
 * server asks the member by the run's approval mode. Web search follows the
 * permission level: pre-allowed where the level runs it without asking; at Ask
 * it goes through the approval request, which carries its query. Fetching a
 * page follows the permission mode like any other tool.
 */
const allowedToolsArgs = ({
  approvals,
  browserServerName,
  serverName,
  networkLimited,
}: {
  approvals: HarnessRunPolicy["approvals"];
  /** The run's browser server; `null` when it has none. */
  browserServerName: string | null;
  serverName: string;
  /** The organization limits the turn's network: no web search at all. */
  networkLimited: boolean;
}): ClaudeArg[] => {
  if (approvals === "plan") {
    return [];
  }
  const writesUnasked =
    CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS["claude-code"][approvals] ===
    CHAT_LOCAL_RUN_STELLA_WRITES.unasked;
  const searchesUnasked =
    !networkLimited &&
    CHAT_LOCAL_RUN_WEB_SEARCH_BY_HARNESS["claude-code"][approvals] ===
      CHAT_LOCAL_RUN_WEB_SEARCH.unasked;
  const allowed = [
    ...(writesUnasked ? [`mcp__${serverName}`] : []),
    ...(browserServerName === null ? [] : [`mcp__${browserServerName}`]),
    ...(searchesUnasked ? [WEB_SEARCH_TOOL] : []),
  ];
  return allowed.length === 0
    ? []
    : [{ flag: "--allowedTools", value: allowed.join(",") }];
};

const PROTOCOL_ARGS = [
  { flag: "--output-format", value: "stream-json" },
  { flag: "--verbose" },
  { flag: "--input-format", value: "stream-json" },
  // Permission prompts arrive as `can_use_tool` control requests.
  { flag: "--permission-prompt-tool", value: "stdio" },
  // No settings, memory files, hooks or plugins from the workspace or a
  // home directory: a document folder cannot reconfigure the harness.
  { flag: "--setting-sources", value: "" },
  // Only the MCP servers stella registers.
  { flag: "--strict-mcp-config" },
  // A user message written mid-turn is echoed back with its uuid once the
  // turn takes it, which is how a steer learns it was taken.
  { flag: "--replay-user-messages" },
] as const satisfies readonly ClaudeArg[];

/**
 * The CLI's row for its recommended model. It is not a model: it names,
 * through `resolvedModel`, which listed model is the default.
 */
const DEFAULT_MODEL_ROW = "default";
/** A name in an allow rule and a tool prefix; kept to plain characters. */
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/u;
/** What the agent is told when the browser server did not start. */
const BROWSER_UNAVAILABLE_NOTE =
  "(The browser is unavailable for this message: its tools could not be connected. Do not try to use it; if the task needs it, tell the user the browser is unavailable right now.)";

const validateOptions = (options: ClaudeCodeHarnessAdapterOptions) => {
  if (!path.isAbsolute(options.launch.executable)) {
    panic(
      "Claude Code adapter: the harness executable must be an absolute path",
    );
  }
  if (!path.isAbsolute(options.claudeConfigDir)) {
    panic("Claude Code adapter: CLAUDE_CONFIG_DIR must be an absolute path");
  }
  if (
    path.resolve(options.claudeConfigDir) ===
    path.resolve(path.join(homedir(), ".claude"))
  ) {
    panic(
      "Claude Code adapter: CLAUDE_CONFIG_DIR must be stella's, not the user's ~/.claude",
    );
  }
};

const isStripped = (name: string) =>
  STRIPPED_ENV_NAMES.has(name) ||
  STRIPPED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));

const childEnvironment = (
  options: ClaudeCodeHarnessAdapterOptions,
  environment: Readonly<Record<string, string>>,
) => ({
  ...Object.fromEntries(
    Object.entries(options.environment).filter(([name]) => !isStripped(name)),
  ),
  ...environment,
  ...FIXED_ENV,
  CLAUDE_CONFIG_DIR: options.claudeConfigDir,
});

type Initialized = v.InferOutput<typeof InitializeResponseSchema>;
type Connection = { client: ClaudeCliClient; init: Initialized };
type ConnectFailure = {
  /**
   * The CLI started and reported why it cannot run
   * (`ClaudeStartupRefusal`), or it never got that far.
   */
  reason:
    | "harness_unavailable"
    | "protocol_violation"
    | ClaudeStartupRefusal["reason"];
  message: string;
  /** The CLI did not answer a startup request in time: a slow start. */
  timedOut?: true;
};

/** A connect failure as the turn's start error: a missing session is a refused start. */
const startErrorReason = (
  reason: ConnectFailure["reason"],
): HarnessStartError["reason"] =>
  reason === "session_not_found" ? "start_rejected" : reason;

/**
 * Why a resume or fork the CLI refused starts fresh from the transcript
 * instead; `null` for a failure a fresh start would meet again.
 */
const resumeFallbackReason = (
  reason: ConnectFailure["reason"],
): "session_not_found" | "resume_rejected" | null => {
  switch (reason) {
    case "session_not_found":
      return "session_not_found";
    case "start_rejected":
      return "resume_rejected";
    case "harness_unavailable":
    case "protocol_violation":
    case "sandbox_unavailable":
      return null;
    default:
      reason satisfies never;
      return panic("Claude Code adapter: unknown connect failure");
  }
};

type ConnectOptions = {
  options: ClaudeCodeHarnessAdapterOptions;
  cwd: string;
  args: readonly ClaudeArg[];
  /** Set over the base environment for this process. */
  environment: Readonly<Record<string, string>>;
  handlers: ClaudeCliHandlers;
  /** Gets the running process before `initialize` is answered. */
  spawned?: (client: ClaudeCliClient) => void;
  /** Extra `initialize` fields, such as the turn's instructions. */
  initialize: Record<string, unknown>;
};

/** Spawn the CLI and complete `initialize`, which sends no prompt. */
const connect = async ({
  options,
  cwd,
  args,
  environment,
  handlers,
  spawned,
  initialize,
}: ConnectOptions): Promise<Result<Connection, ConnectFailure>> => {
  // A CLI that cannot start the session (a missing resume target, say)
  // writes a result with its errors before it answers `initialize`.
  const startup: {
    initialized: boolean;
    refusal: ClaudeStartupRefusal | null;
  } = {
    initialized: false,
    refusal: null,
  };
  const started = startClaudeCli({
    launch: options.launch,
    protocolLog: options.protocolLog,
    args,
    detached: createDetached(options.onBackgroundError),
    deadlines: {
      requestMs: options.requestTimeoutMs,
      startupRequestMs: options.startupRequestTimeoutMs,
      terminateMs: options.gracePeriodMs,
      schedule: options.scheduleRequestTimeout,
    },
    cwd,
    env: childEnvironment(options, environment),
    handlers: {
      ...handlers,
      message: (type, raw) => {
        if (!startup.initialized && type === "result") {
          const refused = v.safeParse(StartupResultSchema, raw);
          startup.refusal = classifyStartupRefusal(
            refused.success ? refused.output : { errors: [] },
          );
        }
        handlers.message(type, raw);
      },
    },
  });
  if (Result.isError(started)) {
    return Result.err({
      reason: "harness_unavailable",
      message: "The harness could not be started.",
    });
  }
  const client = started.value;
  spawned?.(client);
  const initialized = await client.request("initialize", initialize);
  startup.initialized = true;
  const parsed = Result.isOk(initialized)
    ? v.safeParse(InitializeResponseSchema, initialized.value)
    : null;
  if (parsed?.success === true) {
    return Result.ok({ client, init: parsed.output });
  }
  await client.kill();
  if (startup.refusal !== null) {
    return Result.err(startup.refusal);
  }
  return Result.err(
    Result.isError(initialized)
      ? {
          reason: "harness_unavailable",
          message: initialized.error.message,
          ...(initialized.error.reason === "timed_out"
            ? { timedOut: true as const }
            : {}),
        }
      : {
          reason: "protocol_violation",
          message: "The harness answered initialize with an unexpected shape.",
        },
  );
};

/** The sign-in method a release that leaves out `tokenSource` stands for. */
const SUBSCRIPTION_SIGN_IN = "claude.ai";

/** A field's value, unless it is missing, blank or `none`. */
const given = (value: string | undefined): string | null =>
  value === undefined || value.trim() === "" || value === "none" ? null : value;

/**
 * Only a subscription sign-in runs a turn. An API key in use (one created by
 * a Console sign-in, say) would bill the API, so it reads as signed out.
 *
 * Older releases name the subscription sign-in in `tokenSource`; 2.1.309
 * leaves `tokenSource` out for one and reports the first-party account
 * (`email`, `subscriptionType`) instead, while a signed-out CLI still says
 * `tokenSource: "none"`.
 */
const authOf = ({ account }: Initialized): HarnessAuth => {
  if (given(account.apiKeySource) !== null || account.tokenSource === "none") {
    return { type: "signed_out" };
  }
  const plan = given(account.subscriptionType);
  const tokenSource = given(account.tokenSource);
  if (tokenSource !== null) {
    return { type: "signed_in", method: tokenSource, plan };
  }
  const firstParty =
    account.apiProvider === undefined || account.apiProvider === "firstParty";
  if (
    account.tokenSource === undefined &&
    firstParty &&
    (plan !== null || given(account.email) !== null)
  ) {
    return { type: "signed_in", method: SUBSCRIPTION_SIGN_IN, plan };
  }
  return { type: "signed_out" };
};

/**
 * The CLI lists no input modalities per model, so none beyond text is claimed
 * for one; the adapter's `image_input` says what a turn hands every model.
 */
const TEXT_ONLY = ["text"] as const;

type ListedModel = Initialized["models"][number];

const resolvesTo = (model: ListedModel) => model.resolvedModel ?? model.value;

/**
 * Each real model once. The default row marks the first listed model it
 * resolves to; when it resolves to a model the CLI does not list, that model
 * is reported under its own id.
 */
const modelsOf = ({ models }: Initialized): HarnessModel[] => {
  const marker = models.find(({ value }) => value === DEFAULT_MODEL_ROW);
  const defaultModel = marker?.resolvedModel ?? null;
  const listed = models.filter(({ value }) => value !== DEFAULT_MODEL_ROW);
  const rows =
    marker === undefined ||
    defaultModel === null ||
    listed.some((model) => resolvesTo(model) === defaultModel)
      ? listed
      : [...listed, { ...marker, value: defaultModel, displayName: "" }];
  const defaultIndex = rows.findIndex(
    (model) => resolvesTo(model) === defaultModel,
  );
  return rows.map((model, index) => ({
    id: model.value,
    displayName: model.displayName,
    isDefault: index === defaultIndex,
    reasoningEfforts: knownReasoningEfforts(model.supportedEffortLevels),
    inputModalities: TEXT_ONLY,
  }));
};

/** `get_usage` is experimental upstream; a failed read reports no limit. */
const readUsageLimit = async (
  client: ClaudeCliClient,
): Promise<HarnessUsageLimit | null> => {
  const usage = await client.request("get_usage", { skip_behaviors: true });
  const parsed = Result.isOk(usage)
    ? v.safeParse(GetUsageResponseSchema, usage.value)
    : null;
  if (parsed === null || !parsed.success) {
    return null;
  }
  const { rate_limits_available: available, rate_limits: windows } =
    parsed.output;
  const resetsAt = available
    ? usageLimitResetsAt(windows, Temporal.Now.instant())
    : null;
  return resetsAt === null ? null : { resetsAt };
};

const close = async (client: ClaudeCliClient, gracePeriodMs: number) => {
  client.closeInput();
  if (!(await settlesWithin(client.exited, gracePeriodMs))) {
    await client.kill();
  }
};

const refusingHandlers = (holder: {
  client: ClaudeCliClient | null;
}): ClaudeCliHandlers => ({
  message: () => undefined,
  controlRequest: (requestId, subtype) => {
    holder.client?.respondError(
      requestId,
      `Stella does not answer ${subtype}.`,
    );
  },
  controlCancel: () => undefined,
  violation: () => undefined,
  exit: () => undefined,
});

/** Account, models and plan limit as the harness reports them, no prompt. */
const probe = async (
  options: ClaudeCodeHarnessAdapterOptions,
): Promise<Result<HarnessProbe, HarnessProbeError>> => {
  const holder: { client: ClaudeCliClient | null } = { client: null };
  const connected = await connect({
    options,
    cwd: options.claudeConfigDir,
    args: [...PROTOCOL_ARGS, { flag: "--no-session-persistence" }],
    environment: {},
    handlers: refusingHandlers(holder),
    initialize: {},
  });
  if (Result.isError(connected)) {
    return Result.err(
      new HarnessProbeError({
        reason:
          connected.error.reason === "protocol_violation"
            ? "protocol_violation"
            : "harness_unavailable",
        message: connected.error.message,
      }),
    );
  }
  const { client, init } = connected.value;
  holder.client = client;
  const version = init.claude_code_version ?? null;
  const auth = authOf(init);
  const result: Result<HarnessProbe, HarnessProbeError> =
    version === null
      ? Result.err(
          new HarnessProbeError({
            reason: "protocol_violation",
            message: "The harness did not report its version.",
          }),
        )
      : Result.ok({
          version,
          auth,
          models: auth.type === "signed_out" ? [] : modelsOf(init),
          capabilities: capabilities(options.platform, version),
          approvalModes: approvalModes(options.platform),
          usageLimit:
            auth.type === "signed_out" ? null : await readUsageLimit(client),
        });
  await close(client, options.gracePeriodMs);
  return result;
};

/** The model, then the reasoning effort that applies to it. */
const modelArgs = ({
  model,
  reasoningEffort,
}: Pick<HarnessTurnInput, "model" | "reasoningEffort">): ClaudeArg[] => [
  { flag: "--model", value: model },
  ...(reasoningEffort === null
    ? []
    : ([{ flag: "--effort", value: reasoningEffort }] satisfies ClaudeArg[])),
];

type SessionTarget =
  | { type: "fresh"; sessionId: HarnessSessionId }
  | { type: "resume"; sessionId: HarnessSessionId }
  /** `sessionId` is the new session's, chosen here; `source` stays as it was. */
  | {
      type: "fork";
      sessionId: HarnessSessionId;
      source: HarnessSessionId;
      boundary: HarnessBoundary;
    };

const sessionArgs = (target: SessionTarget): ClaudeArg[] => {
  switch (target.type) {
    case "fresh":
      return [{ flag: "--session-id", value: target.sessionId }];
    case "resume":
      return [{ flag: "--resume", value: target.sessionId }];
    case "fork":
      return [
        { flag: "--session-id", value: target.sessionId },
        { flag: "--fork-session" },
        { flag: "--resume", value: target.source },
        { flag: "--resume-session-at", value: target.boundary },
      ];
    default:
      target satisfies never;
      return panic("Unknown Claude Code session target");
  }
};

const turnArgs = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  target: SessionTarget,
  skills: SkillPlugin | null,
): ClaudeArg[] => [
  ...PROTOCOL_ARGS,
  { flag: "--include-partial-messages" },
  { flag: "--permission-mode", value: PERMISSION_MODE[input.policy.approvals] },
  ...settingsArgs(options, input, skills),
  ...(skills === null
    ? []
    : ([{ flag: "--plugin-dir", value: skills.dir }] satisfies ClaudeArg[])),
  ...toolsArgs(input),
  // stella's tools and web search follow the level, and the browser server
  // asks by the run's approval mode. In plan nothing is allowed ahead: every
  // call is asked about until the member approves the plan, so nothing lands
  // before it (the turn stays this way after approval: asks more, not less).
  ...allowedToolsArgs({
    approvals: input.policy.approvals,
    browserServerName: input.browser?.serverName ?? null,
    serverName: input.mcp.serverName,
    networkLimited: limitsNetwork(input.policy),
  }),
  ...sessionArgs(target),
  ...modelArgs(input),
];

type OpenedSession = {
  session: ClaudeCodeTurnSession;
  client: ClaudeCliClient;
  cli: ClaudeProcess;
  /** The browser server the turn asked for runs in the process. */
  browserServed: boolean;
};
type OpenFailure =
  | { type: "connect"; failure: ConnectFailure }
  | { type: "start"; error: HarnessStartError; timedOut?: true };

/**
 * The CLI was started but missed a startup deadline: a first launch after an
 * update, or a busy computer. Worth one more start; a refusal is not.
 */
const startTimedOut = (failure: OpenFailure) =>
  failure.type === "connect"
    ? failure.failure.timedOut === true
    : failure.timedOut === true;

/**
 * A turn's session on `cli`, which hands it the process's messages; `skills`
 * is the plugin the process was started with.
 */
const turnSession = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  cli: ClaudeProcess,
  skills: SkillPlugin | null,
) => {
  const session = new ClaudeCodeTurnSession({
    workspaceDir: input.workspaceDir,
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    stellaServer: input.mcp.serverName,
    // Outside full auto the sandbox is off and every command is asked about;
    // under the organization's network limit only its hosts are reached,
    // whatever the skills declare.
    sandboxNetworkHosts: new Set(
      input.policy.approvals === "full_auto" && !limitsNetwork(input.policy)
        ? input.networkHosts
        : [],
    ),
    network: turnNetworkOf(input.policy),
    skillPluginDir: skills?.dir ?? null,
    approvedPlanMode:
      input.policy.approvals === "plan" ? APPROVED_PLAN_MODE : null,
    background: cli.turnBackground(),
  });
  cli.route(session.handlers);
  return session;
};

/**
 * Extra `initialize` fields for a turn's approval mode. In `auto` mode,
 * `askWhenAutoModeCannotCheck` routes calls that auto mode's safety check
 * cannot evaluate to `can_use_tool` instead of refusing them outright.
 */
const autoModeInitialize = (
  approvals: HarnessRunPolicy["approvals"],
): { askWhenAutoModeCannotCheck?: true } =>
  approvals === "auto" ? { askWhenAutoModeCannotCheck: true } : {};

/** Start the CLI for the target session and register the stella server. */
const openSession = async (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  target: SessionTarget,
  skills: SkillPlugin | null,
): Promise<Result<OpenedSession, OpenFailure>> => {
  const cli = new ClaudeProcess({
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    sessionId: target.sessionId,
  });
  const session = turnSession(options, input, cli, skills);
  const connected = await connect({
    options,
    cwd: input.workspaceDir,
    args: turnArgs(options, input, target, skills),
    environment: {
      ...packageCacheEnvironment(input.cacheDir),
      ...toolPathEnvironment(options.environment, input.toolPath),
    },
    handlers: cli.handlers,
    // Instructions travel over stdio, never on the command line.
    initialize: {
      appendSystemPrompt: input.instructions,
      ...autoModeInitialize(input.policy.approvals),
      ...CLAUDE_TASK_STOP_DECLARATION,
    },
  });
  if (Result.isError(connected)) {
    session.abandon();
    return Result.err({ type: "connect", failure: connected.error });
  }
  const { client, init } = connected.value;
  cli.attach(client);
  session.attach(client);
  const fail = async (
    error: HarnessStartError,
    timedOut = false,
  ): Promise<Result<OpenedSession, OpenFailure>> => {
    session.abandon();
    await client.kill();
    return Result.err({
      type: "start",
      error,
      ...(timedOut ? { timedOut: true as const } : {}),
    });
  };
  if (authOf(init).type === "signed_out") {
    return fail(
      new HarnessStartError({
        reason: "auth_required",
        message: "The harness is not signed in to a Claude subscription.",
      }),
    );
  }
  // The organization's network limit holds only on a release whose sandbox
  // can refuse hosts without asking; the release is known once it started.
  const networkLimited = limitsNetwork(input.policy);
  if (
    networkLimited &&
    !keepsNetworkPolicy(options.platform, init.claude_code_version ?? "")
  ) {
    return fail(networkPolicyRefusal("this release of Claude Code"));
  }
  // A turn runs only with what confines it in effect (full auto's sandbox,
  // the skill folders' rules at every level, the organization's network
  // limit, the rule that asks before stella's tools): the CLI says which
  // settings it applied before anything is sent that could run a tool.
  const { sandbox, permissions } = turnSettings(options, input, skills);
  const asks = askRules(input);
  const sent = {
    sandbox,
    permissions: { deny: permissions?.deny },
    stellaWrites:
      asks === null
        ? undefined
        : { ...asks, approvals: input.policy.approvals },
  };
  if (confines(sent)) {
    const applied = await client.request("get_settings");
    const notInEffect = settingsNotInEffect(
      sent,
      Result.isOk(applied) ? applied.value : undefined,
      options.platform,
    );
    if (notInEffect !== null) {
      return fail(
        new HarnessStartError({
          reason: networkLimited
            ? "network_policy_unavailable"
            : "sandbox_unavailable",
          message: notInEffect,
        }),
        Result.isError(applied) && applied.error.reason === "timed_out",
      );
    }
  }
  // Only stella's servers are registered; the run's secrets travel over
  // stdio, never on the command line or in a file. A browser step the
  // member must allow waits inside its call, so the browser server's calls
  // are bounded by the member's wait, never by the harness's default.
  const servers = [
    { ...input.mcp, timeout: null },
    ...(input.browser === null
      ? []
      : [{ ...input.browser, timeout: MEMBER_WAIT_CALL_TIMEOUT_MS }]),
  ];
  const registered = await client.request("mcp_set_servers", {
    servers: Object.fromEntries(
      servers.map(({ serverName, token, url, timeout }) => [
        serverName,
        {
          type: "http",
          url,
          headers: { Authorization: `Bearer ${token}` },
          ...(timeout === null ? {} : { timeout }),
        },
      ]),
    ),
  });
  const parsed = Result.isOk(registered)
    ? v.safeParse(McpSetServersResponseSchema, registered.value)
    : null;
  const added = (serverName: string) =>
    parsed?.success === true &&
    parsed.output.added.includes(serverName) &&
    parsed.output.errors[serverName] === undefined;
  // Only stella's own server is the turn's to fail on; without the browser
  // (refused by a managed policy, or failing to start), the turn runs and
  // the agent is told.
  if (!added(input.mcp.serverName)) {
    return fail(
      new HarnessStartError({
        reason: "start_rejected",
        message: "The harness could not connect to the stella MCP server.",
      }),
      Result.isError(registered) && registered.error.reason === "timed_out",
    );
  }
  return Result.ok({
    session,
    client,
    cli,
    browserServed: input.browser !== null && added(input.browser.serverName),
  });
};

const startError = (failure: OpenFailure): HarnessStartError =>
  failure.type === "start"
    ? failure.error
    : new HarnessStartError({
        reason: startErrorReason(failure.failure.reason),
        message: failure.failure.message,
      });

/**
 * The session a new process opens for `request`, and what the turn reports
 * once it did. A fork gets a session id of its own up front, so the turn
 * names its session before the CLI does. A session the chat's last turn
 * reported lost, or that a process of this sidecar said it could not save,
 * would resume without its latest turns, so the turn starts fresh from the
 * chat's messages instead.
 */
const openingOf = (
  request: HarnessContinuationRequest,
  fresh: () => SessionTarget,
): { target: SessionTarget; continuation: HarnessContinuation } => {
  if (
    (request.type === "resume" || request.type === "fork") &&
    isSessionUnsaved(request.sessionId)
  ) {
    return {
      target: fresh(),
      continuation: lostSessionContinuation("session_not_saved"),
    };
  }
  switch (request.type) {
    case "fresh":
      return { target: fresh(), continuation: { type: "fresh" } };
    case "lost":
      return {
        target: fresh(),
        continuation: lostSessionContinuation(request.reason),
      };
    case "resume":
      return {
        target: { type: "resume", sessionId: request.sessionId },
        continuation: { type: "resumed" },
      };
    case "fork":
      return {
        target: {
          type: "fork",
          sessionId: harnessSessionId(crypto.randomUUID()),
          source: request.sessionId,
          boundary: request.boundary,
        },
        continuation: { type: "forked" },
      };
    case "live":
      return panic("Claude Code adapter: a live turn continues in its process");
    default:
      request satisfies never;
      return panic("Unknown continuation request");
  }
};

/**
 * The stella tools the turn answers for: in plan none, as it asks about every
 * call, nor where its writes run unasked, as the server is allowed ahead.
 */
const unaskedTools = async (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
): Promise<ReadonlySet<string>> =>
  input.policy.approvals === "plan" || askRules(input) === null
    ? new Set()
    : (await knownStellaTools(input, options.onBackgroundError)).reads;

const openTurn = async (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  skills: SkillPlugin | null,
  standalone: HarnessTurnParts,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  // Read while the CLI starts; it never rejects.
  const reading = unaskedTools(options, input);
  const fresh = (): SessionTarget => ({
    type: "fresh",
    sessionId: harnessSessionId(crypto.randomUUID()),
  });
  let { target, continuation } = openingOf(input.continuation, fresh);
  let opened = await openSession(options, input, target, skills);
  // One more start after a slow one, on the same continuation: a session the
  // first start was opening gets ids of its own again.
  if (Result.isError(opened) && startTimedOut(opened.error)) {
    ({ target, continuation } = openingOf(input.continuation, fresh));
    opened = await openSession(options, input, target, skills);
  }
  if (
    Result.isError(opened) &&
    target.type !== "fresh" &&
    opened.error.type === "connect"
  ) {
    const { reason, message } = opened.error.failure;
    const fallback = resumeFallbackReason(reason);
    if (fallback !== null) {
      target = fresh();
      continuation = { type: "resume_unavailable", reason: fallback, message };
      opened = await openSession(options, input, target, skills);
    }
  }
  if (Result.isError(opened)) {
    return Result.err(startError(opened.error));
  }
  const { session, client, cli, browserServed } = opened.value;
  const prompt = sessionHoldsHistory(continuation)
    ? buildTurnParts({ transcript: input.transcript, mode: "resumed" })
    : Result.ok(standalone);
  if (Result.isError(prompt)) {
    session.abandon();
    await client.kill();
    return prompt;
  }
  const held = heldProcess(options, input, {
    cli,
    client,
    skills,
    browserServed,
  });
  sendTurn({
    session,
    client,
    input,
    unaskedTools: await reading,
    sessionId: target.sessionId,
    prompt: prompt.value,
    continuation,
    browserServed,
  });
  return Result.ok(processTurn(input, session.turn(), held, cli));
};

/**
 * Announce the turn's session and send its user messages: what stella tells
 * the agent (the chat's earlier messages, a note about the turn) as context
 * of its own, then the member's request as they wrote it, with the files
 * they attached.
 */
const sendTurn = ({
  session,
  client,
  input,
  unaskedTools: unaskedStella,
  sessionId,
  prompt,
  continuation,
  browserServed,
}: {
  session: ClaudeCodeTurnSession;
  client: ClaudeCliClient;
  input: HarnessTurnInput;
  /** `unaskedTools` for the turn. */
  unaskedTools: ReadonlySet<string>;
  sessionId: HarnessSessionId;
  prompt: HarnessTurnParts;
  continuation: HarnessContinuation;
  /** The browser server the turn asked for runs in the process. */
  browserServed: boolean;
}) => {
  // The turn's instructions offer the browser; without its server the agent
  // is told, so it says so rather than reaching for tools it lacks, and the
  // member sees it in the answer.
  const browserUnavailable = input.browser !== null && !browserServed;
  session.begin({
    sessionId,
    continuation,
    unavailable: browserUnavailable ? ["browser"] : [],
    unaskedStellaTools: unaskedStella,
  });
  // A message held since the start can end the turn (settings the CLI
  // dropped): the prompt then never reaches it.
  if (session.ended) {
    return;
  }
  const context = [
    ...(browserUnavailable ? [BROWSER_UNAVAILABLE_NOTE] : []),
    ...(prompt.history === null ? [] : [handoffText(prompt.history)]),
  ];
  if (context.length > 0) {
    const uuid = crypto.randomUUID();
    session.contextWritten(uuid);
    client.sendUser({
      content: context.join("\n\n"),
      sessionId,
      uuid,
      author: "stella",
      context: true,
    });
  }
  // By its uuid, the turn knows its prompt in work the CLI started itself.
  const uuid = crypto.randomUUID();
  session.promptWritten(uuid);
  client.sendUser({
    content: userContent(input.inputFiles, prompt.request),
    sessionId,
    uuid,
    author: "member",
  });
};

const removePlugin = async (
  options: ClaudeCodeHarnessAdapterOptions,
  skills: SkillPlugin,
) => {
  const removed = await removeSkillPlugin(skills.dir);
  if (Result.isError(removed)) {
    options.onBackgroundError(removed.error, "skillPlugin.remove");
  }
};

/**
 * What a CLI process holds for every turn it hosts: the skill plugin it was
 * started with, removed once the process is gone.
 */
type HeldProcess = {
  skills: SkillPlugin | null;
  gone: Promise<void>;
  /** What the process runs at, switched in place by later turns. */
  settings: HeldSettings;
  /** The browser server runs in the process. */
  browserServed: boolean;
};

/**
 * What a turn sets that a kept process can switch: the model and effort by
 * control request, and the approval mode's permission mode. `launch` is what
 * the approval mode fixes at the CLI's start (its sandbox and pre-allowed
 * tools); a turn whose mode starts the CLI otherwise needs a new process.
 */
type HeldSettings = {
  model: string;
  effort: string | null;
  launch: string;
};

const heldSettings = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  skills: SkillPlugin | null,
): HeldSettings => ({
  model: input.model,
  effort: input.reasoningEffort,
  launch: JSON.stringify([
    settingsArgs(options, input, skills),
    toolsArgs(input),
    allowedToolsArgs({
      approvals: input.policy.approvals,
      browserServerName: input.browser?.serverName ?? null,
      serverName: input.mcp.serverName,
      networkLimited: limitsNetwork(input.policy),
    }),
    autoModeInitialize(input.policy.approvals),
  ]),
});

const HELD = new WeakMap<ClaudeProcess, HeldProcess>();

const heldProcess = (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  {
    cli,
    client,
    skills,
    browserServed,
  }: {
    cli: ClaudeProcess;
    client: ClaudeCliClient;
    skills: SkillPlugin | null;
    browserServed: boolean;
  },
): HeldProcess => {
  const held = {
    skills,
    settings: heldSettings(options, input, skills),
    browserServed,
    gone: (async () => {
      await client.exited;
      if (skills !== null) {
        await removePlugin(options, skills);
      }
    })(),
  };
  HELD.set(cli, held);
  return held;
};

/**
 * The turn with its skill paths redacted. Once its process is gone, which a
 * turn that keeps the process for its background work leaves to the session
 * it hands over, `release` and `dispose` also wait for its plugin's removal.
 */
const processTurn = (
  input: HarnessTurnInput,
  native: HarnessTurn,
  held: HeldProcess,
  cli: ClaudeProcess,
): HarnessTurn => {
  const turn = redactingSkillPaths(native, {
    folders: input.skillFolders,
    plugin:
      held.skills === null
        ? null
        : { dir: held.skills.dir, name: SKILL_PLUGIN_NAME },
  });
  const state = { handedOver: false };
  return {
    events: turn.events,
    respond: turn.respond,
    steer: turn.steer,
    interrupt: turn.interrupt,
    release: async () => {
      const kept = await turn.release();
      if (kept === null) {
        await held.gone;
      } else {
        state.handedOver = true;
      }
      return kept;
    },
    dispose: async () => {
      await turn.dispose();
      if (!state.handedOver) {
        await held.gone;
      }
    },
    // The CLI may say so after the turn's last result, or as it exits.
    sessionLost: () => cli.sessionLost,
  };
};

/**
 * The next turn in the process a completed turn kept for its background
 * commands: the next user message on its stdin, so the agent still has them.
 * A session that ended meanwhile is resumed from its transcript like any
 * other.
 */
const continueTurn = async (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
  live: HarnessLiveSession,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  const cli = ClaudeProcess.of(live);
  const held = cli === undefined ? undefined : HELD.get(cli);
  if (cli === undefined || held === undefined || !(await cli.take(live))) {
    await live.end();
    return startTurn(options, {
      ...input,
      continuation: { type: "resume", sessionId: live.sessionId },
    });
  }
  const client = cli.client;
  const relaunch = async () => {
    await settlesWithin(cli.stopAll(client), options.gracePeriodMs);
    await client.kill();
    return startTurn(options, {
      ...input,
      continuation: { type: "resume", sessionId: live.sessionId },
    });
  };
  // The turn runs at its own model, effort and mode, switched here so the
  // work the process holds goes on; what the CLI fixed at its start, or a
  // switch it refuses, needs a new process.
  const wanted = heldSettings(options, input, held.skills);
  if (wanted.launch !== held.settings.launch) {
    return relaunch();
  }
  if (wanted.model !== held.settings.model) {
    const switched = await client.request("set_model", { model: wanted.model });
    if (Result.isError(switched)) {
      return relaunch();
    }
  }
  if (wanted.effort !== held.settings.effort) {
    const switched = await client.request("apply_flag_settings", {
      settings: { effortLevel: wanted.effort },
    });
    if (Result.isError(switched)) {
      return relaunch();
    }
  }
  held.settings = wanted;
  const reading = unaskedTools(options, input);
  // A kept process may have left the mode it started in (an approved plan
  // switches to Ask's mode): every turn starts in its own mode.
  const wantedMode = PERMISSION_MODE[input.policy.approvals];
  const reset = await client.request("set_permission_mode", {
    mode: wantedMode,
  });
  if (
    Result.isError(reset) ||
    !permissionModeConfirmed(reset.value, wantedMode)
  ) {
    return relaunch();
  }
  const session = turnSession(options, input, cli, held.skills);
  session.attach(client);
  const prompt = buildTurnParts({
    transcript: input.transcript,
    mode: "resumed",
  });
  if (Result.isError(prompt)) {
    session.abandon();
    await settlesWithin(cli.stopAll(client), options.gracePeriodMs);
    await client.kill();
    return prompt;
  }
  sendTurn({
    session,
    client,
    input,
    unaskedTools: await reading,
    sessionId: live.sessionId,
    prompt: prompt.value,
    continuation: { type: "resumed" },
    browserServed: held.browserServed,
  });
  return Result.ok(processTurn(input, session.turn(), held, cli));
};

const startTurn = async (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessTurnInput,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  if (input.continuation.type === "live") {
    return continueTurn(options, input, input.continuation.session);
  }
  const standalone = buildTurnParts({
    transcript: input.transcript,
    mode: "standalone",
  });
  if (Result.isError(standalone)) {
    return standalone;
  }
  if (!path.isAbsolute(input.workspaceDir)) {
    panic(
      "Claude Code adapter: the workspace directory must be an absolute path",
    );
  }
  if (
    !MCP_SERVER_NAME.test(input.mcp.serverName) ||
    (input.browser !== null && !MCP_SERVER_NAME.test(input.browser.serverName))
  ) {
    panic("Claude Code adapter: the MCP server name must be plain");
  }
  if (!path.isAbsolute(input.cacheDir)) {
    panic("Claude Code adapter: the cache directory must be an absolute path");
  }
  // Full auto never runs without the sandbox, so where the CLI has none the
  // turn fails before the CLI starts.
  if (!approvalModes(options.platform).includes(input.policy.approvals)) {
    return Result.err(
      new HarnessStartError({
        reason: "sandbox_unavailable",
        message: "This computer cannot run the harness in its sandbox.",
      }),
    );
  }
  // A network limit is kept only by the sandbox, so where the CLI has none
  // the turn fails before the CLI starts.
  if (limitsNetwork(input.policy) && !SANDBOX_PLATFORMS.has(options.platform)) {
    return Result.err(networkPolicyRefusal("Claude Code"));
  }
  // At auto the CLI's own review approves a command with the hosts it names,
  // so an ask network never runs there.
  if (!networkAllowsApprovals(input.policy.network, input.policy.approvals)) {
    return Result.err(
      new HarnessStartError({
        reason: "network_policy_unavailable",
        message:
          "Your organization asks before the coding agent reaches a new host, which Claude Code's auto mode does not do. Choose another option under Permissions.",
      }),
    );
  }
  const skills = await openSkillPlugin({
    configDir: options.claudeConfigDir,
    folders: input.skillFolders,
    platform: options.platform,
    onBackgroundError: options.onBackgroundError,
  });
  if (Result.isError(skills)) {
    return Result.err(
      new HarnessStartError({
        reason: "start_rejected",
        message: skills.error.message,
      }),
    );
  }
  const opened = await openTurn(options, input, skills.value, standalone.value);
  if (Result.isError(opened) && skills.value !== null) {
    await removePlugin(options, skills.value);
  }
  return opened;
};

/** A process that may call nothing, load nothing and keep nothing. */
const TOOL_FREE_ARGS = [
  ...PROTOCOL_ARGS,
  { flag: "--tools", value: "" },
  { flag: "--disable-slash-commands" },
  { flag: "--no-session-persistence" },
  { flag: "--permission-mode", value: "dontAsk" },
] as const satisfies readonly ClaudeArg[];

/**
 * The CLI's arguments for a completion: no built-in tools, no MCP server, no
 * settings, skills or commands from anywhere, no session kept, and nothing
 * that would ask. With an output schema, the CLI answers through its
 * structured output tool, the one call the turn may make.
 */
const completionArgs = (input: HarnessCompletionInput): ClaudeArg[] => [
  ...TOOL_FREE_ARGS,
  ...(input.outputSchema === null
    ? []
    : ([
        { flag: "--json-schema", value: JSON.stringify(input.outputSchema) },
        { flag: "--allowedTools", value: STRUCTURED_OUTPUT_TOOL },
      ] satisfies ClaudeArg[])),
  ...modelArgs(input),
];

/** The tool the CLI answers through when it runs with `--json-schema`. */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/** The server name a completion's session watches for: none is registered. */
const NO_TOOL_SERVER = "stella_completion_none";

/**
 * A completion (`HarnessCompletionInput`) in a new CLI process that ends with
 * its one turn. Not retried: a caller waiting on it answers from elsewhere
 * sooner than a second start would.
 */
const startCompletion = async (
  options: ClaudeCodeHarnessAdapterOptions,
  input: HarnessCompletionInput,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  const prompt = buildTurnPrompt({
    transcript: input.transcript,
    mode: "standalone",
  });
  if (Result.isError(prompt)) {
    return prompt;
  }
  const sessionId = harnessSessionId(crypto.randomUUID());
  const cli = new ClaudeProcess({
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    sessionId,
  });
  const session = new ClaudeCodeTurnSession({
    workspaceDir: input.workspaceDir,
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    stellaServer: NO_TOOL_SERVER,
    sandboxNetworkHosts: new Set(),
    network: "open",
    skillPluginDir: null,
    approvedPlanMode: null,
    background: cli.turnBackground(),
    structuredAnswer: input.outputSchema !== null,
  });
  cli.route(session.handlers);
  const connected = await connect({
    options,
    cwd: input.workspaceDir,
    args: [
      ...completionArgs(input),
      { flag: "--session-id", value: sessionId },
    ],
    environment: toolPathEnvironment(options.environment, []),
    handlers: cli.handlers,
    // Instructions travel over stdio, never on the command line.
    initialize: { appendSystemPrompt: input.instructions },
  });
  if (Result.isError(connected)) {
    session.abandon();
    const { reason, message } = connected.error;
    return Result.err(
      new HarnessStartError({ reason: startErrorReason(reason), message }),
    );
  }
  const { client, init } = connected.value;
  cli.attach(client);
  session.attach(client);
  if (authOf(init).type === "signed_out") {
    session.abandon();
    await client.kill();
    return Result.err(
      new HarnessStartError({
        reason: "auth_required",
        message: "The harness is not signed in to a Claude subscription.",
      }),
    );
  }
  session.begin({
    sessionId,
    continuation: { type: "fresh" },
    unavailable: [],
    unaskedStellaTools: new Set(),
  });
  const uuid = crypto.randomUUID();
  session.promptWritten(uuid);
  client.sendUser({
    content: userContent(input.inputFiles, prompt.value),
    sessionId,
    uuid,
    // The task and its material are stella's, never the member's own word.
    author: "stella",
    context: false,
  });
  const turn = session.turn();
  return Result.ok({
    ...turn,
    // Nothing of a completion's process is kept for a later turn.
    release: async () => {
      await turn.dispose();
      return null;
    },
  });
};

export type ClaudeWarmCompletionInput = {
  /** An empty directory the harness runs in; nothing is written there. */
  workspaceDir: string;
  model: string;
  reasoningEffort: DesktopRunnerReasoningEffort;
  /** The whole system prompt, in place of the CLI's own. */
  systemPrompt: string;
  /** A message with nothing of the member's in it, answered and dropped. */
  warmUp: string;
  /** Ends the process, even before it is warm. */
  signal: AbortSignal;
};

/**
 * A tool-free process like `startCompletion`'s, started before its material
 * exists: it answers `warmUp` first, so the model's caches and the CLI's
 * connection are ready when the one real message comes.
 */
export const openClaudeWarmCompletion = async (
  options: ClaudeCodeHarnessAdapterOptions,
  input: ClaudeWarmCompletionInput,
): Promise<Result<ClaudeWarmCompletion, HarnessFailure>> => {
  validateOptions(options);
  const sessionId = harnessSessionId(crypto.randomUUID());
  const completion = new ClaudeWarmCompletion(sessionId);
  const { signal } = input;
  if (signal.aborted) {
    return Result.err(WARM_COMPLETION_STOPPED);
  }
  // Ends the process at once, also while `initialize` waits for its answer.
  const detached = createDetached(options.onBackgroundError);
  signal.addEventListener(
    "abort",
    () => {
      detached(completion.dispose(), "claude.warm-completion.abort");
    },
    { once: true },
  );
  const connected = await connect({
    options,
    cwd: input.workspaceDir,
    args: [
      ...TOOL_FREE_ARGS,
      ...modelArgs(input),
      { flag: "--session-id", value: sessionId },
    ],
    environment: toolPathEnvironment(options.environment, []),
    handlers: completion.handlers,
    spawned: (client) => {
      completion.attach(client);
    },
    initialize: { systemPrompt: input.systemPrompt },
  });
  if (Result.isError(connected)) {
    return Result.err({
      type: "harness_exited",
      message: connected.error.message,
      exitCode: null,
      signal: null,
    });
  }
  if (authOf(connected.value.init).type === "signed_out") {
    await completion.dispose();
    return Result.err({
      type: "auth_required",
      message: "The harness is not signed in to a Claude subscription.",
    });
  }
  // Aborted meanwhile, it sends nothing and fails.
  const warmed = await completion.warmUp(input.warmUp);
  if (Result.isError(warmed)) {
    await completion.dispose();
    return warmed;
  }
  return Result.ok(completion);
};

export const createClaudeCodeHarnessAdapter = (
  options: ClaudeCodeHarnessAdapterOptions,
): HarnessAdapter => {
  validateOptions(options);
  return {
    harness: "claude-code",
    inputFileTypes: CLAUDE_CODE_INPUT_FILE_TYPES,
    probe: async () => probe(options),
    startTurn: async (input) => startTurn(options, input),
    startCompletion: async (input) => startCompletion(options, input),
  };
};
