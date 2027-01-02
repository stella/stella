import { panic, Result } from "better-result";
import path from "node:path";
import * as v from "valibot";

import { isChatLocalRunHarness } from "@stll/api-contract/chat-run-target";
import { knownReasoningEfforts } from "@stll/api-contract/desktop-runner";
import {
  type FolderNotRemovedError,
  removeFolder,
} from "@stll/concurrency/remove-folder";
import { createDetached, type DetachedRejectionSink } from "@stll/errors";
import type { Fetcher } from "@stll/fetch";
import { Temporal } from "@stll/time";

import type { ProtocolLog } from "../../protocol-log";
import {
  type HarnessAdapter,
  type HarnessCapability,
  type HarnessCompletionInput,
  type HarnessInputFileType,
  type HarnessModel,
  type HarnessProbe,
  HarnessProbeError,
  type HarnessRunPolicy,
  HarnessStartError,
  type HarnessTurn,
  type HarnessTurnInput,
  limitsNetwork,
  networkPolicyRefusal,
  webSearchOf,
  webSearchStandingPermission,
} from "../adapter";
import {
  type HarnessContinuation,
  lostSessionContinuation,
  sessionHoldsHistory,
} from "../events";
import { packageCacheEnvironment } from "../package-cache";
import { redactingSkillPaths } from "../skill-redaction";
import { knownStellaTools } from "../stella-tools";
import { toolPathEnvironment } from "../tool-path";
import { buildTurnPrompt } from "../transcript-handoff";
import { settlesWithin } from "../turn-lifecycle";
import type { ChatAnswers } from "./chat-answers";
import {
  type AcpClient,
  type AcpHandlers,
  type AcpLaunch,
  type AcpRequestError,
  startAcpAgent,
} from "./client";
import type { AcpAgentDefinition } from "./definition";
import {
  ACP_CLIENT_INFO,
  ACP_CLIENT_SESSION_CAPABILITIES,
  ACP_CLIENT_SUBAGENT_CAPABILITIES,
  ACP_ERROR,
  ACP_PROTOCOL_VERSION,
  AcpAuthStatusSchema,
  type AcpConfigOption,
  type AcpInitializeResponse,
  AcpInitializeResponseSchema,
  type AcpMcpServer,
  AcpNewSessionResponseSchema,
  AcpOpenedSessionResponseSchema,
  type AcpSessionState,
  type AcpSystemPrompt,
  isAcpAuthState,
} from "./protocol";
import { withSourceLinks } from "./source-links";
import {
  isFirstNaming,
  isSessionBroken,
  makeProbeDir,
  makeProcessTempDir,
  markSessionBroken,
  probeKey,
  readCachedProbe,
  recordDirOwner,
  sweepProbeDirs,
  sweepTempDirs,
  tempEnvironment,
  writeCachedProbe,
} from "./state-dir";
import {
  type AcpChatAnswers,
  AcpTurnSession,
  type AcpTurnWebSearch,
} from "./turn";

/**
 * A coding agent over the Agent Client Protocol (JSON-RPC on stdio), one
 * process per turn. What differs between agents is their definition
 * (`definition.ts`); the protocol is the same. The agent runs with a
 * stella-owned state directory, so the member's own configuration and
 * sign-in stay untouched, and a session it started resumes from what it
 * keeps there between turns.
 */

export type AcpHarnessAdapterOptions = {
  definition: AcpAgentDefinition;
  /** The managed agent; never resolved from `PATH`. */
  executable: string;
  /** stella-owned directory the agent keeps its state in. */
  configDir: string;
  /** Base environment for the agent. */
  environment: Readonly<Record<string, string>>;
  /** Desktop version, reported to the agent as the client version. */
  clientVersion: string;
  /**
   * How long an interrupt or a shutdown waits before the process is killed,
   * and how long a killed process gets before SIGKILL.
   */
  gracePeriodMs: number;
  /** How long any request to the agent waits for its answer. */
  requestTimeoutMs: number;
  /** How long a startup request waits instead; see `HarnessProcessDeadlines`. */
  startupRequestTimeoutMs?: number;
  onBackgroundError: DetachedRejectionSink;
  /** Where the agent's protocol lines go, redacted. */
  protocolLog: ProtocolLog;
  /**
   * Called with each new process's id before it is asked anything; a
   * process it does not answer `true` for is ended unused.
   */
  onProcess?: (pid: number) => Promise<boolean>;
  /**
   * What members allowed for their chats, which outlives this adapter: the
   * sidecar makes one for each run.
   */
  chatAnswers: ChatAnswers;
  /**
   * Command prefix for the stdio-to-HTTP MCP bridge (`--mcp-stdio-bridge`),
   * used when an ACP agent does not advertise `mcpCapabilities.http`.
   */
  stdioMcpBridge?: readonly string[] | null;
  /** Asks where a source link leads; the global fetch by default. */
  sourceLinkFetch?: Fetcher;
  /** Removes an ended agent's folders; tests stand in for the disk. */
  removeFolder?: typeof removeFolder;
  platform: NodeJS.Platform;
};

/** The input files a turn hands the model; a PDF stays a path it opens. */
const ACP_INPUT_FILE_TYPES = [
  "image",
] as const satisfies readonly HarnessInputFileType[];

/** Why a turn did not start; the desktop names the agent and offers sign-in. */
const SIGNED_OUT = "The agent is not signed in.";

/**
 * Wraps the turn's instructions, sent ahead of every prompt to an agent that
 * takes no system prompt.
 */
const instructionsBlock = (instructions: string) =>
  `<stella-instructions>\n${instructions}\n</stella-instructions>`;

const launchOf = (options: AcpHarnessAdapterOptions): AcpLaunch => ({
  executable: options.executable,
  args: options.definition.args(options.platform),
});

const validateOptions = (options: AcpHarnessAdapterOptions) => {
  if (!path.isAbsolute(options.executable)) {
    panic("ACP adapter: the agent executable must be an absolute path");
  }
  if (!path.isAbsolute(options.configDir)) {
    panic("ACP adapter: the agent's state directory must be an absolute path");
  }
};

/** The inherited environment without the variables the agent must not see. */
const agentEnvironment = (
  options: AcpHarnessAdapterOptions,
  extra: Readonly<Record<string, string>>,
): Record<string, string> => {
  // Windows reads variable names without regard to case.
  const key = (name: string) =>
    options.platform === "win32" ? name.toUpperCase() : name;
  const removed = new Set(options.definition.removedEnvironment.map(key));
  return {
    ...Object.fromEntries(
      Object.entries(options.environment).filter(
        ([name]) => !removed.has(key(name)),
      ),
    ),
    ...extra,
    ...options.definition.environment({
      configDir: options.configDir,
      executable: options.executable,
      platform: options.platform,
    }),
  };
};

type Connection = { client: AcpClient; agent: AcpInitializeResponse };
type ConnectFailure = {
  reason: "harness_unavailable" | "protocol_violation";
  message: string;
};

/** A later sweep tries one that stays again. */
const TEMP_DIR_CONTEXT = "acp-agent.temp";
const PROBE_DIR_CONTEXT = "acp-agent.probe";

/** Reports a folder that stays, once however often it is tried. */
const reportLeft = (
  options: AcpHarnessAdapterOptions,
  { dir, error }: { dir: string; error: FolderNotRemovedError },
  context: typeof TEMP_DIR_CONTEXT | typeof PROBE_DIR_CONTEXT,
) => {
  if (isFirstNaming(dir)) {
    options.onBackgroundError(error, context);
  }
};

/** Removes a folder whose process has ended, and reports one that stays. */
const removeEndedFolder = async (
  options: AcpHarnessAdapterOptions,
  dir: string,
  context: typeof TEMP_DIR_CONTEXT | typeof PROBE_DIR_CONTEXT,
): Promise<void> => {
  const removed = await (options.removeFolder ?? removeFolder)(dir);
  if (Result.isError(removed)) {
    reportLeft(options, { dir, error: removed.error }, context);
  }
};

/** Spawn the agent and complete `initialize`. */
const connect = async ({
  options,
  cwd,
  handlers,
  environment,
}: {
  options: AcpHarnessAdapterOptions;
  cwd: string;
  handlers: AcpHandlers;
  environment: Readonly<Record<string, string>>;
}): Promise<Result<Connection, ConnectFailure>> => {
  const detached = createDetached(options.onBackgroundError);
  const tempDir = options.definition.ownTempDir
    ? makeProcessTempDir(options.configDir)
    : null;
  const started = startAcpAgent({
    launch: launchOf(options),
    protocolLog: options.protocolLog,
    detached,
    deadlines: {
      requestMs: options.requestTimeoutMs,
      startupRequestMs: options.startupRequestTimeoutMs,
      terminateMs: options.gracePeriodMs,
    },
    cwd,
    env: agentEnvironment(options, {
      ...environment,
      ...(tempDir === null ? {} : tempEnvironment(tempDir, options.platform)),
    }),
    handlers,
    // A definition that reads the agent's errors from stderr needs it kept.
    captureStderr: options.definition.classifyErrorOutput !== undefined,
  });
  if (Result.isError(started)) {
    if (tempDir !== null) {
      detached(
        removeEndedFolder(options, tempDir, TEMP_DIR_CONTEXT),
        TEMP_DIR_CONTEXT,
      );
    }
    return Result.err({
      reason: "harness_unavailable",
      message: `${options.definition.displayName} could not be started.`,
    });
  }
  const client = started.value;
  if (tempDir !== null && !recordDirOwner(tempDir, client.pid)) {
    // Without its owner on record a later sweep could remove the folder
    // under the running process.
    await client.kill();
    detached(
      removeEndedFolder(options, tempDir, TEMP_DIR_CONTEXT),
      TEMP_DIR_CONTEXT,
    );
    return Result.err({
      reason: "harness_unavailable",
      message: "The agent's temporary folder cannot be written.",
    });
  }
  if (tempDir !== null) {
    detached(
      (async () => {
        await client.exited;
        await removeEndedFolder(options, tempDir, TEMP_DIR_CONTEXT);
      })(),
      TEMP_DIR_CONTEXT,
    );
  }
  const authorized =
    options.onProcess === undefined
      ? Result.ok(true)
      : await Result.tryPromise(async () => options.onProcess?.(client.pid));
  if (Result.isError(authorized) || authorized.value !== true) {
    await client.kill();
    return Result.err({
      reason: "harness_unavailable",
      message: "The desktop did not authorize the agent process.",
    });
  }
  const initialized = await client.request("initialize", {
    protocolVersion: ACP_PROTOCOL_VERSION,
    // stella reads and writes files and runs commands only through the
    // agent's own tools, which ask for permission.
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: ACP_CLIENT_SESSION_CAPABILITIES,
      subagents: ACP_CLIENT_SUBAGENT_CAPABILITIES,
    },
    clientInfo: { ...ACP_CLIENT_INFO, version: options.clientVersion },
  });
  const parsed = Result.isOk(initialized)
    ? v.safeParse(AcpInitializeResponseSchema, initialized.value)
    : null;
  if (parsed === null || !parsed.success) {
    await client.kill();
    return Result.err(
      Result.isError(initialized)
        ? { reason: "harness_unavailable", message: initialized.error.message }
        : {
            reason: "protocol_violation",
            message: "The agent answered initialize with an unexpected shape.",
          },
    );
  }
  if (parsed.output.protocolVersion !== ACP_PROTOCOL_VERSION) {
    await client.kill();
    return Result.err({
      reason: "protocol_violation",
      message: `The agent speaks protocol version ${String(parsed.output.protocolVersion)}, not ${String(ACP_PROTOCOL_VERSION)}.`,
    });
  }
  return Result.ok({ client, agent: parsed.output });
};

const close = async (client: AcpClient, gracePeriodMs: number) => {
  client.closeInput();
  if (!(await settlesWithin(client.exited, gracePeriodMs))) {
    await client.kill();
  }
};

/**
 * For an agent whose sign-in is stored in its state directory: have it read
 * that sign-in. `signed_out` when there is none, or the agent refused it.
 */
const authenticate = async (
  client: AcpClient,
  options: AcpHarnessAdapterOptions,
): Promise<Result<"signed_in" | "signed_out", AcpRequestError>> => {
  const stored = options.definition.storedSignIn;
  if (stored === null) {
    return Result.ok("signed_in");
  }
  if (!stored.signedIn(options.configDir, options.environment)) {
    return Result.ok("signed_out");
  }
  const answered = await client.request("authenticate", {
    methodId: stored.methodId,
  });
  if (Result.isOk(answered)) {
    return Result.ok("signed_in");
  }
  // An agent that cannot use the stored sign-in asks for a new one; with
  // no browser to open it answers an internal error.
  return answered.error.reason === "rejected" &&
    (answered.error.code === ACP_ERROR.authRequired ||
      answered.error.code === ACP_ERROR.internalError)
    ? Result.ok("signed_out")
    : Result.err(answered.error);
};

const speaksHttpMcp = (agent: AcpInitializeResponse) =>
  agent.agentCapabilities?.mcpCapabilities?.http === true;

const supportsAuthStatus = (agent: AcpInitializeResponse) =>
  agent.agentCapabilities?.auth?.status !== undefined &&
  agent.agentCapabilities.auth.status !== null;

/**
 * Queries `auth/status` when the agent advertises `auth.status`. Unknown
 * states are treated as `"unknown"` per ACP and continue to `session/new`.
 */
const probeAuthStatus = async (
  client: AcpClient,
): Promise<Result<"signed_in" | "signed_out", HarnessProbeError>> => {
  const answered = await client.request("auth/status", {});
  if (Result.isError(answered)) {
    if (answered.error.reason === "rejected") {
      if (answered.error.code === ACP_ERROR.authRequired) {
        return Result.ok("signed_out");
      }
      if (answered.error.code === ACP_ERROR.methodNotFound) {
        return Result.ok("signed_in");
      }
    }
    return Result.err(
      new HarnessProbeError({
        reason: "harness_unavailable",
        message: answered.error.message,
      }),
    );
  }
  const parsed = v.safeParse(AcpAuthStatusSchema, answered.value);
  if (!parsed.success) {
    return Result.err(
      new HarnessProbeError({
        reason: "protocol_violation",
        message: "The agent answered auth/status with an unexpected shape.",
      }),
    );
  }
  const state = isAcpAuthState(parsed.output.state)
    ? parsed.output.state
    : "unknown";
  return Result.ok(state === "unauthenticated" ? "signed_out" : "signed_in");
};

const canReachMcp = (
  agent: AcpInitializeResponse,
  options: AcpHarnessAdapterOptions,
) => speaksHttpMcp(agent) || (options.stdioMcpBridge?.length ?? 0) > 0;

/**
 * stella's MCP servers for a session: HTTP when the agent supports it, else
 * over stdio through stella's local `--mcp-stdio-bridge`.
 */
const mcpServers = (
  agent: AcpInitializeResponse,
  options: AcpHarnessAdapterOptions,
  input: HarnessTurnInput,
): AcpMcpServer[] => {
  const bindings = [
    input.mcp,
    ...(input.browser === null ? [] : [input.browser]),
  ];
  if (speaksHttpMcp(agent)) {
    return bindings.map((binding): AcpMcpServer => ({
      type: "http",
      name: binding.serverName,
      url: binding.url,
      headers: [{ name: "Authorization", value: `Bearer ${binding.token}` }],
    }));
  }
  const bridge = options.stdioMcpBridge;
  if (bridge === undefined || bridge === null || bridge.length === 0) {
    return [];
  }
  const [command, ...prefixArgs] = bridge;
  if (command === undefined) {
    return [];
  }
  return bindings.map((binding): AcpMcpServer => ({
    name: binding.serverName,
    command,
    args: [...prefixArgs, "--mcp-stdio-bridge"],
    env: [
      { name: "STELLA_MCP_URL", value: binding.url },
      { name: "STELLA_MCP_TOKEN", value: binding.token },
    ],
  }));
};

const canResume = (agent: AcpInitializeResponse) =>
  agent.agentCapabilities?.sessionCapabilities?.resume !== undefined &&
  agent.agentCapabilities.sessionCapabilities.resume !== null;

const canLoad = (agent: AcpInitializeResponse) =>
  agent.agentCapabilities?.loadSession === true;

/** How the agent reopens a session: `resume` replays nothing, `load` all. */
const reopenMethod = (agent: AcpInitializeResponse) => {
  if (canResume(agent)) {
    return "session/resume";
  }
  return canLoad(agent) ? "session/load" : null;
};

const steers = (agent: AcpInitializeResponse, definition: AcpAgentDefinition) =>
  agent.agentInfo !== null &&
  agent.agentInfo !== undefined &&
  definition.steers(agent.agentInfo.version);

const takesImages = (agent: AcpInitializeResponse) =>
  agent.agentCapabilities?.promptCapabilities?.image === true;

/** Every agent that takes a system prompt takes it in `append` mode. */
const takesSystemPrompt = (agent: AcpInitializeResponse) =>
  agent.agentCapabilities?.sessionCapabilities?.systemPrompt !== undefined &&
  agent.agentCapabilities.sessionCapabilities.systemPrompt !== null;

/**
 * The turn's instructions as the session's system prompt, after the agent's
 * own, where the agent takes one. Sent each time a session is opened, so a
 * resumed session gets this turn's instructions; else they go in the prompt.
 */
const systemPromptParams = (
  agent: AcpInitializeResponse,
  input: Pick<HarnessTurnInput, "instructions">,
): { systemPrompt?: AcpSystemPrompt } =>
  takesSystemPrompt(agent)
    ? {
        systemPrompt: {
          mode: "append",
          content: [{ type: "text", text: input.instructions }],
        },
      }
    : {};

export const capabilities = (
  agent: AcpInitializeResponse,
  definition: AcpAgentDefinition,
): HarnessCapability[] => [
  "approvals",
  "completion",
  "interrupt",
  ...(steers(agent, definition) ? (["steer"] as const) : []),
  ...(canResume(agent) || canLoad(agent) ? (["resume"] as const) : []),
  ...(takesImages(agent) ? (["image_input"] as const) : []),
];

/** A select setting's values, flat, groups included. */
const selectValues = (option: AcpConfigOption) =>
  (option.options ?? []).flatMap((entry) =>
    "value" in entry ? [entry] : entry.options,
  );

const configOf = (state: AcpSessionState, category: string) =>
  state?.configOptions?.find((option) => option.category === category) ?? null;

/**
 * The models a session offers: its model setting, which a turn sets, else
 * its older model list.
 */
const sessionModels = (
  state: AcpSessionState,
  agent: AcpInitializeResponse,
): HarnessModel[] => {
  const inputModalities = takesImages(agent) ? ["text", "image"] : ["text"];
  const thought = configOf(state, "thought_level");
  const efforts = knownReasoningEfforts(
    thought === null ? [] : selectValues(thought).map(({ value }) => value),
  );
  const setting = configOf(state, "model");
  if (setting !== null) {
    return selectValues(setting).map((model) => ({
      id: model.value,
      displayName: model.name,
      isDefault: model.value === setting.currentValue,
      reasoningEfforts: model.value === setting.currentValue ? efforts : [],
      inputModalities,
    }));
  }
  const listed = state?.models;
  if (listed !== null && listed !== undefined) {
    return listed.availableModels.map((model) => ({
      id: model.modelId,
      displayName: model.name,
      isDefault: model.modelId === listed.currentModelId,
      // The thought levels an agent reports are the current model's.
      reasoningEfforts: model.modelId === listed.currentModelId ? efforts : [],
      inputModalities,
    }));
  }
  return [];
};

/** Beside the probe, whose answer does not wait for a folder still held. */
const removeProbeFolder = (options: AcpHarnessAdapterOptions, dir: string) => {
  createDetached(options.onBackgroundError)(
    removeEndedFolder(options, dir, PROBE_DIR_CONTEXT),
    PROBE_DIR_CONTEXT,
  );
};

const probeAgent = async (
  options: AcpHarnessAdapterOptions,
): Promise<Result<HarnessProbe, HarnessProbeError>> => {
  const holder: { client: AcpClient | null } = { client: null };
  const folder = makeProbeDir(options.configDir);
  if (Result.isError(folder)) {
    return Result.err(
      new HarnessProbeError({
        reason: "harness_unavailable",
        message: "The agent's state directory cannot be written.",
      }),
    );
  }
  const cwd = folder.value;
  const connected = await connect({
    options,
    cwd,
    environment: {},
    handlers: {
      notification: () => undefined,
      request: (id, method) => {
        holder.client?.respondError(
          id,
          ACP_ERROR.methodNotFound,
          `stella does not answer ${method}.`,
        );
      },
      violation: () => undefined,
      exit: () => undefined,
    },
  });
  if (Result.isError(connected)) {
    removeProbeFolder(options, cwd);
    return Result.err(new HarnessProbeError(connected.error));
  }
  const { client, agent } = connected.value;
  holder.client = client;
  const probeSession: { id: string | null } = { id: null };
  const result = await (async (): Promise<
    Result<HarnessProbe, HarnessProbeError>
  > => {
    const version = agent.agentInfo?.version ?? null;
    if (version === null) {
      return Result.err(
        new HarnessProbeError({
          reason: "protocol_violation",
          message: "The agent did not report its version.",
        }),
      );
    }
    if (!canReachMcp(agent, options)) {
      return Result.err(
        new HarnessProbeError({
          reason: "harness_unavailable",
          message: `${options.definition.displayName} cannot reach stella's tools: it takes no MCP servers over HTTP.`,
        }),
      );
    }
    const signedIn = await authenticate(client, options);
    if (Result.isError(signedIn)) {
      return Result.err(
        new HarnessProbeError({
          reason: "harness_unavailable",
          message: signedIn.error.message,
        }),
      );
    }
    const signedOut: HarnessProbe = {
      version,
      auth: { type: "signed_out" },
      models: [],
      capabilities: capabilities(agent, options.definition),
      approvalModes: [...options.definition.approvalModes],
      usageLimit: null,
    };
    if (signedIn.value === "signed_out") {
      return Result.ok(signedOut);
    }
    if (supportsAuthStatus(agent)) {
      const authStatus = await probeAuthStatus(client);
      if (Result.isError(authStatus)) {
        return authStatus;
      }
      if (authStatus.value === "signed_out") {
        return Result.ok(signedOut);
      }
    }
    // Its models are a session's: one is opened and never prompted.
    const opened = await client.request("session/new", {
      cwd,
      mcpServers: [],
    });
    if (Result.isError(opened)) {
      return opened.error.code === ACP_ERROR.authRequired
        ? Result.ok(signedOut)
        : Result.err(
            new HarnessProbeError({
              reason: "harness_unavailable",
              message: opened.error.message,
            }),
          );
    }
    const session = v.safeParse(AcpNewSessionResponseSchema, opened.value);
    if (!session.success) {
      return Result.err(
        new HarnessProbeError({
          reason: "protocol_violation",
          message: "The agent answered session/new with an unexpected shape.",
        }),
      );
    }
    probeSession.id = session.output.sessionId;
    return Result.ok({
      ...signedOut,
      auth: { type: "signed_in", method: "agent", plan: null },
      models: sessionModels(session.output, agent),
    } satisfies HarnessProbe);
  })();
  await close(client, options.gracePeriodMs);
  if (probeSession.id !== null) {
    // While the folder is there: a session is told by its folder's real path.
    options.definition.discardSession?.({
      configDir: options.configDir,
      sessionId: probeSession.id,
      environment: options.environment,
      cwd,
    });
  }
  removeProbeFolder(options, cwd);
  return result;
};

/**
 * The agent's account, models and abilities. An agent slow to launch
 * answers from the last probe while its executable and stored sign-in are
 * unchanged.
 */
/**
 * The installed version when it is older than the agent's ACP server, which
 * is then never started; `null` when it serves ACP or the definition sets no
 * minimum.
 */
const tooOldVersion = async (
  options: AcpHarnessAdapterOptions,
): Promise<Result<string | null, HarnessProbeError>> => {
  const minimum = options.definition.minimumVersion;
  if (minimum === null) {
    return Result.ok(null);
  }
  const read = await Result.tryPromise(async () =>
    minimum.read(options.executable),
  );
  if (Result.isError(read)) {
    return Result.err(
      new HarnessProbeError({
        reason: "harness_unavailable",
        message: `${options.definition.displayName} could not be started.`,
      }),
    );
  }
  const version = read.value;
  if (version === null) {
    // Without its version it cannot be known to serve ACP.
    return Result.err(
      new HarnessProbeError({
        reason: "harness_unavailable",
        message: `${options.definition.displayName} did not report its version.`,
      }),
    );
  }
  return Result.ok(
    Bun.semver.satisfies(version, `<${minimum.version}`) ? version : null,
  );
};

const probe = async (
  options: AcpHarnessAdapterOptions,
): Promise<Result<HarnessProbe, HarnessProbeError>> => {
  const checked = await tooOldVersion(options);
  if (Result.isError(checked)) {
    return checked;
  }
  const tooOld = checked.value;
  if (tooOld !== null) {
    // The compatibility policy reports it as one to update.
    return Result.ok({
      version: tooOld,
      auth: { type: "signed_out" },
      models: [],
      capabilities: [],
      approvalModes: [...options.definition.approvalModes],
      usageLimit: null,
    });
  }
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  createDetached(options.onBackgroundError)(
    (async () => {
      const sweeping = {
        configDir: options.configDir,
        nowMs,
        remove: options.removeFolder,
      };
      for (const left of await sweepTempDirs(sweeping)) {
        reportLeft(options, left, TEMP_DIR_CONTEXT);
      }
      for (const left of await sweepProbeDirs(sweeping)) {
        reportLeft(options, left, PROBE_DIR_CONTEXT);
      }
    })(),
    TEMP_DIR_CONTEXT,
  );
  const { probeCacheMs, storedSignIn } = options.definition;
  const key =
    probeCacheMs > 0
      ? probeKey(
          options.executable,
          storedSignIn === null
            ? null
            : storedSignIn.signedIn(options.configDir, options.environment),
        )
      : null;
  if (key !== null) {
    const cached = readCachedProbe({
      configDir: options.configDir,
      key,
      maxAgeMs: probeCacheMs,
      nowMs,
    });
    if (cached !== null) {
      return Result.ok(cached);
    }
  }
  const probed = await probeAgent(options);
  if (key !== null && Result.isOk(probed)) {
    writeCachedProbe({
      configDir: options.configDir,
      key,
      nowMs,
      probe: probed.value,
    });
  }
  return probed;
};

type OpenedSession = {
  sessionId: string;
  state: AcpSessionState;
  continuation: HarnessContinuation;
};

const newSession = async ({
  client,
  agent,
  options,
  input,
  continuation,
}: {
  client: AcpClient;
  agent: AcpInitializeResponse;
  options: AcpHarnessAdapterOptions;
  input: HarnessTurnInput;
  continuation: HarnessContinuation;
}): Promise<Result<OpenedSession, HarnessStartError>> => {
  const opened = await client.request("session/new", {
    cwd: input.workspaceDir,
    mcpServers: mcpServers(agent, options, input),
    ...systemPromptParams(agent, input),
  });
  if (Result.isError(opened)) {
    return Result.err(
      new HarnessStartError(
        opened.error.code === ACP_ERROR.authRequired
          ? { reason: "auth_required", message: SIGNED_OUT }
          : { reason: "start_rejected", message: opened.error.message },
      ),
    );
  }
  const parsed = v.safeParse(AcpNewSessionResponseSchema, opened.value);
  if (!parsed.success) {
    return Result.err(
      new HarnessStartError({
        reason: "protocol_violation",
        message: "The agent answered session/new with an unexpected shape.",
      }),
    );
  }
  return Result.ok({
    sessionId: parsed.output.sessionId,
    state: parsed.output,
    continuation,
  });
};

/**
 * The session the turn continues: resumed where the agent can (`resume`
 * replays nothing; `load` replays the history, which the turn drops), else
 * a new one that gets the transcript.
 */
const openSession = async ({
  client,
  agent,
  options,
  input,
  session,
  configDir,
}: {
  client: AcpClient;
  agent: AcpInitializeResponse;
  options: AcpHarnessAdapterOptions;
  input: HarnessTurnInput;
  session: AcpTurnSession;
  configDir: string;
}): Promise<Result<OpenedSession, HarnessStartError>> => {
  const { continuation } = input;
  if (continuation.type === "fresh" || continuation.type === "live") {
    return newSession({
      client,
      agent,
      options,
      input,
      continuation: { type: "fresh" },
    });
  }
  if (continuation.type === "lost") {
    return newSession({
      client,
      agent,
      options,
      input,
      continuation: lostSessionContinuation(continuation.reason),
    });
  }
  const unavailable = (
    reason: "session_not_found" | "resume_rejected",
    message: string,
  ): HarnessContinuation => ({ type: "resume_unavailable", reason, message });
  if (continuation.type === "fork") {
    return newSession({
      client,
      agent,
      options,
      input,
      continuation: unavailable(
        "resume_rejected",
        "The agent cannot fork a session.",
      ),
    });
  }
  const method = reopenMethod(agent);
  if (method === null) {
    return newSession({
      client,
      agent,
      options,
      input,
      continuation: unavailable(
        "resume_rejected",
        "The agent cannot resume a session.",
      ),
    });
  }
  const sessionId: string = continuation.sessionId;
  if (isSessionBroken(configDir, sessionId)) {
    return newSession({
      client,
      agent,
      options,
      input,
      continuation: unavailable(
        "resume_rejected",
        "The agent can no longer continue its saved session.",
      ),
    });
  }
  const reopened = await client.request(
    method,
    {
      sessionId,
      cwd: input.workspaceDir,
      mcpServers: mcpServers(agent, options, input),
      ...systemPromptParams(agent, input),
    },
    method === "session/load" ? session.loading(sessionId) : undefined,
  );
  session.loaded();
  if (Result.isError(reopened)) {
    if (reopened.error.reason !== "rejected") {
      return Result.err(
        new HarnessStartError({
          reason: "harness_unavailable",
          message: reopened.error.message,
        }),
      );
    }
    if (reopened.error.code === ACP_ERROR.authRequired) {
      return Result.err(
        new HarnessStartError({
          reason: "auth_required",
          message: SIGNED_OUT,
        }),
      );
    }
    return newSession({
      client,
      agent,
      options,
      input,
      continuation: unavailable(
        reopened.error.code === ACP_ERROR.resourceNotFound ||
          reopened.error.code === ACP_ERROR.invalidParams
          ? "session_not_found"
          : "resume_rejected",
        reopened.error.message,
      ),
    });
  }
  const state = v.safeParse(AcpOpenedSessionResponseSchema, reopened.value);
  if (!state.success) {
    return Result.err(
      new HarnessStartError({
        reason: "protocol_violation",
        message: `The agent answered ${method} with an unexpected shape.`,
      }),
    );
  }
  return Result.ok({
    sessionId,
    state: state.output,
    continuation: { type: "resumed" },
  });
};

/** The turn's mode, model and effort, where the session offers them. */
/** The session's settings after a change, when the agent reported them. */
const ConfigOptionsAnswerSchema = v.object({
  configOptions: v.array(v.unknown()),
});

const rejectedStart = (message: string) =>
  Result.err(new HarnessStartError({ reason: "start_rejected", message }));

/**
 * The turn's mode, model and effort, where the session offers them. A
 * setting is changed through the session's settings (`config_option`), or
 * the older mode and model methods where the agent lists only those.
 */
const configure = async (
  client: AcpClient,
  options: AcpHarnessAdapterOptions,
  input: Pick<HarnessTurnInput, "policy" | "model" | "reasoningEffort">,
  opened: OpenedSession,
): Promise<Result<void, HarnessStartError>> => {
  const { sessionId } = opened;
  const session = { state: opened.state };
  /** Whether the agent reported its settings after the change. */
  const setOption = async (
    configId: string,
    value: string,
  ): Promise<Result<boolean, AcpRequestError>> => {
    const set = await client.request("session/set_config_option", {
      sessionId,
      configId,
      value,
    });
    if (Result.isOk(set)) {
      // A change may change what else is offered (a model's efforts).
      const answered = v.safeParse(ConfigOptionsAnswerSchema, set.value);
      const state = answered.success
        ? v.safeParse(AcpOpenedSessionResponseSchema, {
            configOptions: answered.output.configOptions,
          })
        : null;
      if (
        state?.success === true &&
        state.output !== null &&
        state.output !== undefined
      ) {
        session.state = {
          ...session.state,
          configOptions: state.output.configOptions,
        };
        return Result.ok(true);
      }
      return Result.ok(false);
    }
    return set;
  };

  const applyMode = async (): Promise<Result<void, HarnessStartError>> => {
    const { approvals } = input.policy;
    const modeId =
      approvals === "full_auto"
        ? undefined
        : options.definition.sessionModes[approvals];
    const modeSetting = configOf(session.state, "mode");
    const modes = session.state?.modes ?? null;
    if (modeId !== undefined && modeSetting !== null) {
      if (
        modeSetting.currentValue !== modeId &&
        selectValues(modeSetting).some(({ value }) => value === modeId)
      ) {
        const set = await setOption(modeSetting.id, modeId);
        if (Result.isError(set)) {
          return rejectedStart(set.error.message);
        }
      }
    } else if (
      modeId !== undefined &&
      modes !== null &&
      modes.currentModeId !== modeId &&
      modes.availableModes.some(({ id }) => id === modeId)
    ) {
      const set = await client.request("session/set_mode", {
        sessionId,
        modeId,
      });
      if (Result.isError(set)) {
        return rejectedStart(set.error.message);
      }
    }
    return Result.ok();
  };
  const moded = await applyMode();
  if (Result.isError(moded)) {
    return moded;
  }

  const modelSetting = configOf(session.state, "model");
  const listed = session.state?.models ?? null;
  const offered =
    modelSetting === null
      ? (listed?.availableModels.some(
          ({ modelId }) => modelId === input.model,
        ) ?? true)
      : selectValues(modelSetting).some(({ value }) => value === input.model);
  if (!offered) {
    return rejectedStart(
      `${options.definition.displayName} does not offer this model.`,
    );
  }
  /** Whether the model changed without the agent saying what else did. */
  const unreported = { settings: false };
  if (modelSetting !== null) {
    if (modelSetting.currentValue !== input.model) {
      const set = await setOption(modelSetting.id, input.model);
      if (Result.isError(set)) {
        return rejectedStart(set.error.message);
      }
      unreported.settings = !set.value;
    }
  } else if (listed !== null && listed.currentModelId !== input.model) {
    const set = await client.request("session/set_model", {
      sessionId,
      modelId: input.model,
    });
    if (Result.isError(set)) {
      return rejectedStart(set.error.message);
    }
    unreported.settings = true;
  }

  const thought = configOf(session.state, "thought_level");
  if (
    input.reasoningEffort !== null &&
    thought !== null &&
    // After a model change the agent did not report on, the effort it had
    // may be gone: it is set whatever the old value said.
    (unreported.settings || thought.currentValue !== input.reasoningEffort) &&
    selectValues(thought).some(({ value }) => value === input.reasoningEffort)
  ) {
    const set = await setOption(thought.id, input.reasoningEffort);
    if (Result.isError(set)) {
      return rejectedStart(set.error.message);
    }
  }
  return Result.ok();
};

/**
 * The prompt's content blocks: the instructions (unless the session took
 * them as its system prompt), images, then the request.
 */
const promptBlocks = (
  agent: AcpInitializeResponse,
  input: Pick<HarnessTurnInput, "instructions" | "inputFiles">,
  prompt: string,
) => [
  ...(takesSystemPrompt(agent)
    ? []
    : [{ type: "text", text: instructionsBlock(input.instructions) }]),
  ...(takesImages(agent)
    ? input.inputFiles.flatMap((file) =>
        file.type === "image"
          ? [{ type: "image", mimeType: file.mediaType, data: file.base64 }]
          : [],
      )
    : []),
  { type: "text", text: prompt },
];

/** How the agent's own web search looks and runs in a turn, if it has one. */
const agentWebSearch = (
  { harness, webSearchTool }: AcpAgentDefinition,
  policy: HarnessRunPolicy,
): AcpTurnWebSearch | null =>
  webSearchTool !== null && isChatLocalRunHarness(harness)
    ? { tool: webSearchTool, runs: webSearchOf(harness, policy) }
    : null;

/**
 * What the member allowed earlier in the chat that holds in this turn, and
 * where its answers go. Only a turn that may offer such an answer reads it,
 * so a limit set since, or another level, asks again.
 *
 * A turn that carries the member's stored permission drops the chat's own
 * answer: one "Always" gives both, and removing the permission must ask
 * again.
 */
const chatAnswersFor = (
  answers: ChatAnswers,
  { cacheDir, policy }: HarnessTurnInput,
): AcpChatAnswers => {
  if (
    policy.agentPermissions?.granted
      .map(({ type }) => type)
      .includes("web_search") === true
  ) {
    answers.drop(cacheDir);
  }
  return {
    allowed:
      webSearchStandingPermission(policy) === null
        ? new Set()
        : answers.of(cacheDir),
    allow: (subject) => {
      answers.allow(cacheDir, subject);
    },
  };
};

const startTurn = async (
  options: AcpHarnessAdapterOptions,
  input: HarnessTurnInput,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  const approvals = input.policy.approvals;
  if (
    approvals === "full_auto" ||
    !options.definition.approvalModes.includes(approvals)
  ) {
    return Result.err(
      new HarnessStartError({
        reason: "start_rejected",
        message: `${options.definition.displayName} does not run in this approval mode.`,
      }),
    );
  }
  // Without an OS sandbox nothing holds the agent's commands to the
  // organization's network limit, so a limited turn fails before it starts.
  if (limitsNetwork(input.policy)) {
    return Result.err(networkPolicyRefusal(options.definition.displayName));
  }
  const checked = await tooOldVersion(options);
  if (Result.isError(checked)) {
    return Result.err(new HarnessStartError(checked.error));
  }
  if (checked.value !== null) {
    return Result.err(
      new HarnessStartError({
        reason: "start_rejected",
        message: `This version of ${options.definition.displayName} does not serve the Agent Client Protocol.`,
      }),
    );
  }
  const stored = options.definition.storedSignIn;
  if (
    stored !== null &&
    !stored.signedIn(options.configDir, options.environment)
  ) {
    return Result.err(
      new HarnessStartError({ reason: "auth_required", message: SIGNED_OUT }),
    );
  }
  if (input.continuation.type === "live") {
    // This adapter never keeps a process between turns.
    await input.continuation.session.end();
  }
  const standalone = buildTurnPrompt({
    transcript: input.transcript,
    mode: "standalone",
  });
  if (Result.isError(standalone)) {
    return standalone;
  }
  if (!path.isAbsolute(input.workspaceDir)) {
    panic("ACP adapter: the workspace directory must be an absolute path");
  }
  // Read while the agent starts; it never rejects. An ACP agent's stella
  // writes ask at every level.
  const reading = knownStellaTools(input, options.onBackgroundError);
  const sessionHolder: { id: string | null } = { id: null };
  const session = new AcpTurnSession({
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    displayName: options.definition.displayName,
    mcpNames: {
      stella: input.mcp.serverName,
      others: input.browser === null ? [] : [input.browser.serverName],
    },
    webSearch: agentWebSearch(options.definition, input.policy),
    policy: input.policy,
    workspaceDir: input.workspaceDir,
    unreadablePaths: input.unreadablePaths,
    onPromptError: (message) => {
      if (
        options.definition.brokenSession(message) &&
        sessionHolder.id !== null
      ) {
        markSessionBroken(options.configDir, sessionHolder.id);
      }
    },
    onBrokenSession: () => {
      if (sessionHolder.id !== null) {
        markSessionBroken(options.configDir, sessionHolder.id);
      }
    },
    ...(options.definition.toolOutlivesPrompt === undefined
      ? {}
      : { toolOutlivesPrompt: options.definition.toolOutlivesPrompt }),
    ...(options.definition.classifyErrorOutput === undefined
      ? {}
      : { classifyErrorOutput: options.definition.classifyErrorOutput }),
  });
  const connected = await connect({
    options,
    cwd: input.workspaceDir,
    environment: {
      ...packageCacheEnvironment(input.cacheDir),
      ...toolPathEnvironment(options.environment, input.toolPath),
    },
    handlers: session.handlers,
  });
  if (Result.isError(connected)) {
    session.abandon();
    return Result.err(new HarnessStartError(connected.error));
  }
  const { client, agent } = connected.value;
  session.attach(client);
  await session.settleStderrMark();
  const fail = async (error: HarnessStartError) => {
    session.abandon();
    await client.kill();
    return Result.err(error);
  };
  if (!canReachMcp(agent, options)) {
    return fail(
      new HarnessStartError({
        reason: "harness_unavailable",
        message: `${options.definition.displayName} cannot reach stella's tools.`,
      }),
    );
  }
  const signedIn = await authenticate(client, options);
  if (Result.isError(signedIn) || signedIn.value === "signed_out") {
    return fail(
      new HarnessStartError(
        Result.isError(signedIn)
          ? { reason: "harness_unavailable", message: signedIn.error.message }
          : { reason: "auth_required", message: SIGNED_OUT },
      ),
    );
  }
  const opened = await openSession({
    client,
    agent,
    options,
    input,
    session,
    configDir: options.configDir,
  });
  if (Result.isError(opened)) {
    return fail(opened.error);
  }
  const configured = await configure(client, options, input, opened.value);
  if (Result.isError(configured)) {
    return fail(configured.error);
  }
  const { sessionId, continuation } = opened.value;
  const prompt = sessionHoldsHistory(continuation)
    ? buildTurnPrompt({ transcript: input.transcript, mode: "resumed" })
    : standalone;
  if (Result.isError(prompt)) {
    return fail(prompt.error);
  }
  sessionHolder.id = sessionId;
  session.steers(steers(agent, options.definition));
  session.knowsStellaTools(await reading);
  session.remembers(chatAnswersFor(options.chatAnswers, input));
  session.begin(sessionId, continuation);
  session.prompted(
    client.request("session/prompt", {
      sessionId,
      prompt: promptBlocks(agent, input, prompt.value),
    }),
  );
  const turn = redactingSkillPaths(session.turn(), {
    folders: input.skillFolders,
    plugin: null,
  });
  const redirect = options.definition.sourceLinkRedirect;
  return Result.ok(
    redirect === null
      ? turn
      : withSourceLinks(turn, {
          redirect,
          onBackgroundError: options.onBackgroundError,
          ...(options.sourceLinkFetch === undefined
            ? {}
            : { fetch: options.sourceLinkFetch }),
        }),
  );
};

const completionInstructions = (input: HarnessCompletionInput): string =>
  input.outputSchema === null
    ? input.instructions
    : `${input.instructions}\n\nRespond with a single JSON value matching this JSON Schema (no markdown fences or surrounding prose):\n${JSON.stringify(input.outputSchema)}`;

const startCompletion = async (
  options: AcpHarnessAdapterOptions,
  input: HarnessCompletionInput,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  const checked = await tooOldVersion(options);
  if (Result.isError(checked)) {
    return Result.err(new HarnessStartError(checked.error));
  }
  if (checked.value !== null) {
    return Result.err(
      new HarnessStartError({
        reason: "start_rejected",
        message: `This version of ${options.definition.displayName} does not serve the Agent Client Protocol.`,
      }),
    );
  }
  const stored = options.definition.storedSignIn;
  if (
    stored !== null &&
    !stored.signedIn(options.configDir, options.environment)
  ) {
    return Result.err(
      new HarnessStartError({ reason: "auth_required", message: SIGNED_OUT }),
    );
  }
  const prompt = buildTurnPrompt({
    transcript: input.transcript,
    mode: "standalone",
  });
  if (Result.isError(prompt)) {
    return prompt;
  }
  if (!path.isAbsolute(input.workspaceDir)) {
    panic("ACP adapter: the workspace directory must be an absolute path");
  }
  const instructions = completionInstructions(input);
  const approvalMode = options.definition.approvalModes.includes("plan")
    ? "plan"
    : "ask";
  const policy = {
    approvals: approvalMode,
    fs: "workspace",
    network: "open",
  } as const;
  const session = new AcpTurnSession({
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    displayName: options.definition.displayName,
    mcpNames: { stella: "", others: [] },
    policy,
    workspaceDir: input.workspaceDir,
    unreadablePaths: [],
    denyAllPermissions: true,
    onPromptError: () => undefined,
    onBrokenSession: () => undefined,
    ...(options.definition.toolOutlivesPrompt === undefined
      ? {}
      : { toolOutlivesPrompt: options.definition.toolOutlivesPrompt }),
    ...(options.definition.classifyErrorOutput === undefined
      ? {}
      : { classifyErrorOutput: options.definition.classifyErrorOutput }),
  });
  const connected = await connect({
    options,
    cwd: input.workspaceDir,
    environment: toolPathEnvironment(options.environment, []),
    handlers: session.handlers,
  });
  if (Result.isError(connected)) {
    session.abandon();
    return Result.err(new HarnessStartError(connected.error));
  }
  const { client, agent } = connected.value;
  session.attach(client);
  await session.settleStderrMark();
  const fail = async (error: HarnessStartError) => {
    session.abandon();
    await client.kill();
    return Result.err(error);
  };
  const signedIn = await authenticate(client, options);
  if (Result.isError(signedIn) || signedIn.value === "signed_out") {
    return fail(
      new HarnessStartError(
        Result.isError(signedIn)
          ? { reason: "harness_unavailable", message: signedIn.error.message }
          : { reason: "auth_required", message: SIGNED_OUT },
      ),
    );
  }
  const openedRaw = await client.request("session/new", {
    cwd: input.workspaceDir,
    mcpServers: [],
    ...systemPromptParams(agent, { instructions }),
  });
  if (Result.isError(openedRaw)) {
    return fail(
      new HarnessStartError(
        openedRaw.error.code === ACP_ERROR.authRequired
          ? { reason: "auth_required", message: SIGNED_OUT }
          : { reason: "start_rejected", message: openedRaw.error.message },
      ),
    );
  }
  const parsedOpened = v.safeParse(
    AcpNewSessionResponseSchema,
    openedRaw.value,
  );
  if (!parsedOpened.success) {
    return fail(
      new HarnessStartError({
        reason: "protocol_violation",
        message: "The agent answered session/new with an unexpected shape.",
      }),
    );
  }
  const opened: OpenedSession = {
    sessionId: parsedOpened.output.sessionId,
    state: parsedOpened.output,
    continuation: { type: "fresh" },
  };
  const configured = await configure(
    client,
    options,
    {
      policy,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
    },
    opened,
  );
  if (Result.isError(configured)) {
    return fail(configured.error);
  }
  const { sessionId, continuation } = opened;
  session.steers(false);
  session.begin(sessionId, continuation);
  session.prompted(
    client.request("session/prompt", {
      sessionId,
      prompt: promptBlocks(
        agent,
        { instructions, inputFiles: input.inputFiles },
        prompt.value,
      ),
    }),
  );
  return Result.ok(session.turn());
};

export const createAcpHarnessAdapter = (
  options: AcpHarnessAdapterOptions,
): HarnessAdapter => {
  validateOptions(options);
  return {
    harness: options.definition.harness,
    inputFileTypes: ACP_INPUT_FILE_TYPES,
    probe: async () => probe(options),
    startTurn: async (input) => startTurn(options, input),
    startCompletion: async (input) => startCompletion(options, input),
  };
};
