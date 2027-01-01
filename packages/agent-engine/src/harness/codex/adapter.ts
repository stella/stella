import { panic, Result } from "better-result";
import { homedir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { knownReasoningEfforts } from "@stll/api-contract/desktop-runner";
import { removeFolder } from "@stll/concurrency/remove-folder";
import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { createDetached, type DetachedRejectionSink } from "@stll/errors";
import { Temporal } from "@stll/time";

import type { ProtocolLog } from "../../protocol-log";
import {
  type HarnessAdapter,
  type HarnessAuth,
  type HarnessCapability,
  type HarnessCapabilityRecord,
  type HarnessCompletionInput,
  type HarnessInputFile,
  type HarnessInputFileType,
  type HarnessLiveSession,
  type HarnessModel,
  type HarnessProbe,
  HarnessProbeError,
  HarnessStartError,
  type HarnessTurn,
  type HarnessTurnInput,
  type HarnessUsageLimit,
  limitsNetwork,
  networkPolicyRefusal,
  webSearchOf,
} from "../adapter";
import { type HarnessContinuation, sessionHoldsHistory } from "../events";
import { packageCacheEnvironment } from "../package-cache";
import { redactingSkillPaths } from "../skill-redaction";
import { directOnlyServerName } from "../tool-parts";
import { toolPathEnvironment } from "../tool-path";
import { buildTurnPrompt } from "../transcript-handoff";
import { settlesWithin } from "../turn-lifecycle";
import {
  type AppServerClient,
  type AppServerHandlers,
  type AppServerLaunch,
  startAppServer,
} from "./app-server-client";
import { CodexProcess, type CodexProcessSettings } from "./background";
import { readableCodexMessage, usageLimitResetsAt } from "./errors";
import {
  type GitConfigFolder,
  type GitIdentityError,
  readGitIdentity,
  writeGitIdentity,
} from "./git-identity";
import {
  CODEX_CLIENT_INFO,
  CODEX_OPT_OUT_NOTIFICATIONS,
  GetAccountResponseSchema,
  InitializeResponseSchema,
  METHOD_NOT_FOUND,
  ModelListResponseSchema,
  TurnStartResponseSchema,
} from "./protocol";
import { readRateLimits } from "./rate-limits";
import {
  CODEX_APPROVAL_MODES,
  isCodexApprovalMode,
  openCompletionThread,
  openThread,
  permissionsNotKept,
  unsupportedProfilePath,
} from "./thread";
import { type CodexCapacityRetry, CodexTurnSession } from "./turn";

/**
 * Codex over `codex app-server` (JSON-RPC on stdio), one process per turn,
 * kept for the next turn while its background terminals run (`background.ts`).
 * The process runs with a stella-owned `CODEX_HOME`, so the user's own Codex
 * configuration, sessions and sign-in stay untouched, and a session started
 * here resumes from the rollout that home keeps between turns.
 *
 * Approach adapted from t3code (MIT, `CodexAdapterV2.ts`): one initialize per
 * process, account read before any session, resume by native thread id.
 */

/** `codex app-server`, with each configuration override as `-c <override>`. */
export const codexAppServerLaunch = (
  executable: string,
  configOverrides: readonly string[] = [],
): AppServerLaunch => ({
  executable,
  args: [
    "app-server",
    ...configOverrides.flatMap((override) => ["-c", override]),
  ],
});

export type CodexHarnessAdapterOptions = {
  /** The managed CLI; never resolved from `PATH`. */
  launch: AppServerLaunch;
  /** stella-owned Codex home directory, never the user's `~/.codex`. */
  codexHome: string;
  /** Base environment for the harness; `CODEX_HOME` is always overridden. */
  environment: Readonly<Record<string, string>>;
  /** Desktop version, reported to the harness as the client version. */
  clientVersion: string;
  /**
   * How long an interrupt or a shutdown waits before the process is killed,
   * and how long a killed process gets before SIGKILL.
   */
  gracePeriodMs: number;
  /** How long any request to the harness waits for its answer. */
  requestTimeoutMs: number;
  /** See `HarnessProcessDeadlines.startupRequestMs`. */
  startupRequestTimeoutMs?: number;
  /** See `HarnessProcessDeadlines.schedule`. */
  scheduleRequestTimeout?: ScheduleTimeout;
  /** Receives failures of background work, such as a process shutdown. */
  onBackgroundError: DetachedRejectionSink;
  /** Where the app server's protocol lines go, redacted. */
  protocolLog: ProtocolLog;
  /**
   * Called with each new process's id before it is asked anything; a
   * process it does not answer `true` for is ended unused.
   */
  onProcess?: (pid: number) => Promise<boolean>;
  /** `initialize`'s client name, when a credential was registered under one. */
  clientName?: string;
  /** How a turn ended by the model's capacity continues; defaults below. */
  capacityRetry?: CodexCapacityRetry;
};

/** As t3code (MIT) retries: five continuations, 2 s doubling to 30 s. */
const DEFAULT_CAPACITY_RETRY: CodexCapacityRetry = {
  maxAttempts: 5,
  baseDelayMs: 2000,
  maxDelayMs: 30_000,
  sleep: Bun.sleep,
};

const MAX_MODEL_PAGES = 20;
/** `<client name>/<version> (<platform>) ...`, as `initialize` reports it. */
const USER_AGENT_VERSION = /^[^/\s]+\/(\S+)/u;

/** What this adapter does with Codex. */
// Typed, not literal: every row could turn off, so each is a real check.
export const CODEX_CAPABILITIES: HarnessCapabilityRecord = {
  approvals: true,
  interrupt: true,
  resume: true,
  // The turn's images open `turn/start` as image items.
  image_input: true,
  // `turn/steer` adds a message to the running turn.
  steer: true,
  // `thread/fork` with `lastTurnId` copies the thread through one turn.
  fork: true,
  // A read-only thread with `outputSchema` on `turn/start`, from the release
  // that schema was verified on (`CODEX_COMPLETION_RANGE`).
  completion: true,
  // A PDF stays a path for Codex, so a completion's files are never sent to
  // it: it would answer without reading them.
  completion_attachments: false,
  // A closed network shows in the thread's own sandbox (`networkAccess`),
  // but servers from the member's Codex configuration and Codex's own
  // connected apps reach the network outside it, and neither is reported
  // before the prompt; an allowlist has no reported setting at all.
  network_policy: false,
  // Nor can it put a host to the member before reaching it.
  network_ask: false,
  // `item/tool/requestUserInput` takes an empty list for a question.
  partial_answers: true,
};

/**
 * The Codex releases a completion runs on: `turn/start`'s `outputSchema` was
 * verified against 0.172.0's app-server bindings. An older release keeps
 * completions off.
 */
const CODEX_COMPLETION_RANGE = ">=0.172.0";
// Named thread permissions and activePermissionProfile require this protocol.
const CODEX_PROFILE_RANGE = ">=0.177.0";

/** Codex takes images as input; a PDF stays a path the agent opens. */
const CODEX_INPUT_FILE_TYPES = [
  "image",
] as const satisfies readonly HarnessInputFileType[];

/** A `turn/start` input item, as the app-server's `UserInput` defines it. */
type TurnInputItem =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "image"; url: string };

/**
 * The turn's input: images first, then the text, which still names each
 * image's copy so the agent can open it.
 */
const turnInputItems = (
  files: readonly HarnessInputFile[],
  text: string,
): TurnInputItem[] => [
  ...files.flatMap((file): TurnInputItem[] =>
    file.type === "image"
      ? [{ type: "image", url: `data:${file.mediaType};base64,${file.base64}` }]
      : [],
  ),
  { type: "text", text, text_elements: [] },
];

/** What this Codex release does, by its reported version. */
const capabilities = (version: string): HarnessCapability[] =>
  Object.entries(CODEX_CAPABILITIES).flatMap(([capability, supported]) =>
    supported &&
    isCapability(capability) &&
    (capability !== "completion" ||
      Bun.semver.satisfies(version, CODEX_COMPLETION_RANGE))
      ? [capability]
      : [],
  );

const isCapability = (value: string): value is HarnessCapability =>
  Object.hasOwn(CODEX_CAPABILITIES, value);

const validateOptions = (options: CodexHarnessAdapterOptions) => {
  if (!path.isAbsolute(options.launch.executable)) {
    panic("Codex adapter: the harness executable must be an absolute path");
  }
  if (!path.isAbsolute(options.codexHome)) {
    panic("Codex adapter: CODEX_HOME must be an absolute path");
  }
  if (
    path.resolve(options.codexHome) ===
    path.resolve(path.join(homedir(), ".codex"))
  ) {
    panic(
      "Codex adapter: CODEX_HOME must be stella's, not the user's ~/.codex",
    );
  }
};

type Connection = { client: AppServerClient; version: string | null };
type ConnectFailure = {
  reason: "harness_unavailable" | "protocol_violation";
  message: string;
  /** The server did not answer `initialize` in time: a slow start. */
  timedOut?: true;
};

type ConnectOptions = {
  options: CodexHarnessAdapterOptions;
  cwd: string;
  handlers: AppServerHandlers;
  /** Set over the base environment for this process. */
  environment: Readonly<Record<string, string>>;
};

/** Spawn the server and complete the handshake; `initialize` is once only. */
const connect = async ({
  options,
  cwd,
  handlers,
  environment,
}: ConnectOptions): Promise<Result<Connection, ConnectFailure>> => {
  const started = startAppServer({
    launch: options.launch,
    protocolLog: options.protocolLog,
    detached: createDetached(options.onBackgroundError),
    deadlines: {
      requestMs: options.requestTimeoutMs,
      startupRequestMs: options.startupRequestTimeoutMs,
      terminateMs: options.gracePeriodMs,
      schedule: options.scheduleRequestTimeout,
    },
    cwd,
    env: {
      ...options.environment,
      ...environment,
      CODEX_HOME: options.codexHome,
    },
    handlers,
  });
  if (Result.isError(started)) {
    return Result.err({
      reason: "harness_unavailable",
      message: "The harness could not be started.",
    });
  }
  const client = started.value;
  if (
    options.onProcess !== undefined &&
    !(await options.onProcess(client.pid))
  ) {
    await client.kill();
    return Result.err({
      reason: "harness_unavailable",
      message: "The desktop did not authorize the harness process.",
    });
  }
  const initialized = await client.request("initialize", {
    clientInfo: {
      name: options.clientName ?? CODEX_CLIENT_INFO.name,
      title: CODEX_CLIENT_INFO.title,
      version: options.clientVersion,
    },
    capabilities: {
      // Questions and their async delivery are experimental protocol fields.
      experimentalApi: true,
      requestAttestation: false,
      optOutNotificationMethods: [...CODEX_OPT_OUT_NOTIFICATIONS],
    },
  });
  const parsed = Result.isOk(initialized)
    ? v.safeParse(InitializeResponseSchema, initialized.value)
    : null;
  if (parsed === null || !parsed.success) {
    await client.kill();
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
            message:
              "The harness answered initialize with an unexpected shape.",
          },
    );
  }
  client.notify("initialized");
  return Result.ok({
    client,
    version: USER_AGENT_VERSION.exec(parsed.output.userAgent)?.[1] ?? null,
  });
};

const readAccount = async (
  client: AppServerClient,
): Promise<HarnessAuth | null> => {
  const account = await client.request("account/read", {});
  const parsed = Result.isOk(account)
    ? v.safeParse(GetAccountResponseSchema, account.value)
    : null;
  if (parsed === null || !parsed.success) {
    return null;
  }
  const native = parsed.output.account;
  if (native === null) {
    return parsed.output.requiresOpenaiAuth
      ? { type: "signed_out" }
      : { type: "signed_in", method: "none", plan: null };
  }
  return {
    type: "signed_in",
    method: native.type,
    plan: native.planType ?? null,
  };
};

const listModels = async (
  client: AppServerClient,
): Promise<HarnessModel[] | null> => {
  const models: HarnessModel[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
    const listed = await client.request(
      "model/list",
      cursor === null ? {} : { cursor },
    );
    const parsed = Result.isOk(listed)
      ? v.safeParse(ModelListResponseSchema, listed.value)
      : null;
    if (parsed === null || !parsed.success) {
      return null;
    }
    for (const model of parsed.output.data) {
      if (!model.hidden) {
        models.push({
          id: model.id,
          displayName: model.displayName,
          isDefault: model.isDefault,
          reasoningEfforts: knownReasoningEfforts(
            model.supportedReasoningEfforts.map(
              ({ reasoningEffort }) => reasoningEffort,
            ),
          ),
          inputModalities: model.inputModalities,
        });
      }
    }
    cursor = parsed.output.nextCursor;
    if (cursor === null) {
      return models;
    }
  }
  return models;
};

/**
 * The turn's input files, if the model lists images as input. A model that
 * does not, or a listing that fails, keeps them the paths the prompt names.
 */
const filesTheModelReads = async (
  client: AppServerClient,
  input: HarnessTurnInput,
): Promise<readonly HarnessInputFile[]> => {
  if (!input.inputFiles.some(({ type }) => type === "image")) {
    return [];
  }
  const models = await listModels(client);
  const model = models?.find(({ id }) => id === input.model);
  return model?.inputModalities.includes("image") === true
    ? input.inputFiles
    : [];
};

const close = async (client: AppServerClient, gracePeriodMs: number) => {
  client.closeInput();
  if (!(await settlesWithin(client.exited, gracePeriodMs))) {
    await client.kill();
  }
};

/**
 * The plan's limit, when Codex reports it exhausted with a known reset and
 * no credits to continue on.
 *
 * A read that failed says nothing about the limits, so it is not taken as
 * "within the limit" either: it is the probe contract's "cannot say", which
 * keeps the harness ready, as an API key account (which has no plan limits
 * to read) must stay. Readiness says a run can start; a run that then meets
 * the limit fails as a usage limit and reads its reset itself.
 */
const probeUsageLimit = async (
  client: AppServerClient,
): Promise<HarnessUsageLimit | null> => {
  const read = await readRateLimits(client);
  switch (read.type) {
    case "read": {
      const { credits } = read.limits;
      // An account with credits keeps running once its windows are spent.
      if (credits?.hasCredits === true || credits?.unlimited === true) {
        return null;
      }
      const resetsAt = usageLimitResetsAt(read.limits, Temporal.Now.instant());
      return resetsAt === null ? null : { resetsAt };
    }
    case "none":
    case "failed":
      return null;
    default:
      read satisfies never;
      return panic("Unhandled rate limits read");
  }
};

/** Account and models as the harness reports them, without a session. */
const probe = async (
  options: CodexHarnessAdapterOptions,
): Promise<Result<HarnessProbe, HarnessProbeError>> => {
  const holder: { client: AppServerClient | null } = { client: null };
  const connected = await connect({
    options,
    cwd: options.codexHome,
    environment: {},
    handlers: {
      notification: () => undefined,
      request: (id, method) => {
        holder.client?.respondError(
          id,
          METHOD_NOT_FOUND,
          `Stella does not answer ${method}.`,
        );
      },
      violation: () => undefined,
      exit: () => undefined,
    },
  });
  if (Result.isError(connected)) {
    return Result.err(new HarnessProbeError(connected.error));
  }
  const { client, version } = connected.value;
  holder.client = client;
  const result = await (async (): Promise<
    Result<HarnessProbe, HarnessProbeError>
  > => {
    const auth = await readAccount(client);
    if (version === null || auth === null) {
      return Result.err(
        new HarnessProbeError({
          reason: "protocol_violation",
          message: "The harness did not report its version and account.",
        }),
      );
    }
    const models = auth.type === "signed_out" ? [] : await listModels(client);
    if (models === null) {
      return Result.err(
        new HarnessProbeError({
          reason: "protocol_violation",
          message: "The harness did not list its models.",
        }),
      );
    }
    const usageLimit =
      auth.type === "signed_out" ? null : await probeUsageLimit(client);
    return Result.ok({
      version,
      auth,
      models,
      capabilities: capabilities(version),
      // Codex sandboxes every command at each of its levels.
      approvalModes: [...CODEX_APPROVAL_MODES],
      usageLimit,
    });
  })();
  await close(client, options.gracePeriodMs);
  return result;
};

const turnSession = (
  options: CodexHarnessAdapterOptions,
  input: HarnessTurnInput,
  appServer: CodexProcess,
) => {
  const session = new CodexTurnSession({
    workspaceDir: input.workspaceDir,
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    stellaServer: input.mcp.serverName,
    // The browser is registered twice (`browserServers` in `thread.ts`);
    // either one failing leaves the turn without it.
    browserServers:
      input.browser === null
        ? new Set()
        : new Set([
            input.browser.serverName,
            directOnlyServerName(input.browser.serverName),
          ]),
    capacityRetry: options.capacityRetry ?? DEFAULT_CAPACITY_RETRY,
    background: appServer.turnBackground,
  });
  appServer.route(session.handlers);
  return session;
};

/** The turn's prompt, its images and `turn/start` on the open thread. */
const beginTurn = async ({
  appServer,
  client,
  input,
  session,
  threadId,
  prompt,
  files,
  continuation,
  model,
}: {
  appServer: CodexProcess;
  client: AppServerClient;
  input: HarnessTurnInput;
  session: CodexTurnSession;
  threadId: string;
  prompt: string;
  /** From `filesTheModelReads`. */
  files: readonly HarnessInputFile[];
  continuation: HarnessContinuation;
  /** Another model than the thread's, for this turn and later ones. */
  model?: string;
}): Promise<Result<HarnessTurn, HarnessStartError>> => {
  // The last look before the prompt leaves, for every turn of a session.
  if (!appServer.permissionsKept()) {
    return Result.err(permissionsNotKept());
  }
  const started = await client.request("turn/start", {
    threadId,
    input: turnInputItems(files, prompt),
    ...(model === undefined ? {} : { model }),
    // Codex keeps it for later turns of the process, so a capacity
    // continuation runs at it too; omitted, the harness's own setting holds.
    ...(input.reasoningEffort === null
      ? {}
      : { effort: input.reasoningEffort }),
  });
  const parsed = Result.isOk(started)
    ? v.safeParse(TurnStartResponseSchema, started.value)
    : null;
  if (parsed === null || !parsed.success) {
    // Its process was ended for widening while this request was open.
    if (!appServer.permissionsKept()) {
      return Result.err(permissionsNotKept());
    }
    return Result.err(
      new HarnessStartError({
        reason: "start_rejected",
        message: Result.isError(started)
          ? readableCodexMessage(started.error.message)
          : "The harness answered turn/start with an unexpected shape.",
      }),
    );
  }
  session.begin({
    threadId,
    turnId: parsed.output.turn.id,
    startedAt: parsed.output.turn.startedAt ?? null,
    continuation,
  });
  return Result.ok(
    redactingSkillPaths(session.turn(), {
      folders: input.skillFolders,
      plugin: null,
    }),
  );
};

/**
 * The next turn in the process a completed turn kept for its background
 * work: the thread is loaded there with its terminals and its subagents'
 * reports, so the turn starts on it without resuming. A session that ended
 * meanwhile is resumed from its rollout like any other.
 */
const continueTurn = async (
  options: CodexHarnessAdapterOptions,
  input: HarnessTurnInput,
  live: HarnessLiveSession,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  const appServer = CodexProcess.of(live);
  const threadId = appServer?.threadId ?? null;
  // Read before the process is taken: until then it answers for a turn the
  // thread starts itself, which must end before this one's prompt is sent.
  const files =
    appServer === undefined
      ? []
      : await filesTheModelReads(appServer.client, input);
  if (
    appServer === undefined ||
    threadId === null ||
    !(await appServer.take(live))
  ) {
    await live.end();
    return startTurn(options, {
      ...input,
      continuation: { type: "resume", sessionId: live.sessionId },
    });
  }
  const client = appServer.client;
  // The approval mode and the web search are fixed with the thread, and an
  // effort left unset would keep the last turn's: each needs a new process.
  const ran = appServer.settings;
  if (ran && ran.fileScope !== fileScope(input)) {
    await settlesWithin(appServer.stop(client), options.gracePeriodMs);
    await client.kill();
    return Result.err(
      new HarnessStartError({
        reason: "sandbox_unavailable",
        message:
          "The local session's file access changed. Start a new session.",
      }),
    );
  }
  if (
    ran === null ||
    !appServer.permissionsKept() ||
    ran.approvals !== input.policy.approvals ||
    ran.webSearch !== webSearchOf("codex", input.policy) ||
    (input.reasoningEffort === null && ran.effort !== null)
  ) {
    await settlesWithin(appServer.stop(client), options.gracePeriodMs);
    await client.kill();
    return startTurn(options, {
      ...input,
      continuation: { type: "resume", sessionId: live.sessionId },
    });
  }
  const session = turnSession(options, input, appServer);
  session.attach(client);
  const prompt = buildTurnPrompt({
    transcript: input.transcript,
    mode: "resumed",
  });
  const fail = async (error: HarnessStartError) => {
    session.abandon();
    await settlesWithin(appServer.stop(client), options.gracePeriodMs);
    await client.kill();
    return Result.err(error);
  };
  if (Result.isError(prompt)) {
    return fail(prompt.error);
  }
  const begun = await beginTurn({
    appServer,
    client,
    input,
    session,
    threadId,
    prompt: prompt.value,
    files,
    continuation: { type: "resumed" },
    ...(input.model === ran.model ? {} : { model: input.model }),
  });
  if (Result.isError(begun)) {
    return fail(begun.error);
  }
  appServer.settings = settingsOf(input);
  return begun;
};

// The holder checks native session identity. Desktop's threadId changes
// from the first run id to the native session id on the next turn.
const fileScope = (input: HarnessTurnInput) =>
  JSON.stringify([
    input.workspaceDir,
    input.cacheDir,
    input.unreadablePaths,
    input.toolPath,
    input.skillFolders,
    input.policy.network,
  ]);

const settingsOf = (input: HarnessTurnInput): CodexProcessSettings => ({
  fileScope: fileScope(input),
  model: input.model,
  effort: input.reasoningEffort,
  approvals: input.policy.approvals,
  webSearch: webSearchOf("codex", input.policy),
});

const startTurn = async (
  options: CodexHarnessAdapterOptions,
  input: HarnessTurnInput,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  // A mode the probe never offered fails before Codex starts.
  if (!isCodexApprovalMode(input.policy.approvals)) {
    return Result.err(
      new HarnessStartError({
        reason: "start_rejected",
        message: "Codex does not run in this approval mode.",
      }),
    );
  }
  // Codex cannot keep a turn to the organization's network limit
  // (`network_policy`), so a limited turn fails before Codex starts.
  if (limitsNetwork(input.policy)) {
    return Result.err(networkPolicyRefusal("Codex"));
  }
  // Reject unrepresentable read limits before starting or reusing a process.
  if (input.unreadablePaths.some(unsupportedProfilePath)) {
    return Result.err(
      new HarnessStartError({
        reason: "sandbox_unavailable",
        message:
          "Codex cannot keep this run's commands out of other chats' folders, the app's data and your credential stores, so it cannot run here.",
      }),
    );
  }
  if (input.continuation.type === "live") {
    return continueTurn(options, input, input.continuation.session);
  }
  const standalone = buildTurnPrompt({
    transcript: input.transcript,
    mode: "standalone",
  });
  if (Result.isError(standalone)) {
    return standalone;
  }
  if (!path.isAbsolute(input.workspaceDir)) {
    panic("Codex adapter: the workspace directory must be an absolute path");
  }
  // Asked once, beside the start; only a run kept out of the home needs it.
  const gitIdentity =
    input.unreadablePaths.length > 0
      ? readGitIdentity(options.environment)
      : null;
  // One more start after a slow one: a first launch after an update, or a
  // busy computer. A refusal is not retried.
  const first = await startProcessTurn(options, input, {
    standalone: standalone.value,
    gitIdentity,
  });
  if (Result.isOk(first)) {
    return Result.ok(first.value);
  }
  if (!first.error.timedOut) {
    return Result.err(first.error.error);
  }
  const second = await startProcessTurn(options, input, {
    standalone: standalone.value,
    gitIdentity,
  });
  return Result.isOk(second)
    ? Result.ok(second.value)
    : Result.err(second.error.error);
};

/** Why a new server could not take the turn, and whether it was only slow. */
type ProcessStartFailure = { error: HarnessStartError; timedOut: boolean };

/**
 * The git config a server's commands read, kept until that server exits,
 * however it does: later turns of a live session run in the same thread.
 */
const gitConfigFor = async ({
  options,
  client,
  gitIdentity,
}: {
  options: CodexHarnessAdapterOptions;
  client: AppServerClient;
  gitIdentity: ReturnType<typeof readGitIdentity> | null;
}): Promise<Result<GitConfigFolder | null, GitIdentityError>> => {
  const identity = (await gitIdentity) ?? Result.ok(null);
  if (Result.isError(identity)) {
    return Result.err(identity.error);
  }
  if (identity.value === null) {
    return Result.ok(null);
  }
  const written = await writeGitIdentity(identity.value);
  if (Result.isError(written)) {
    return written;
  }
  createDetached(options.onBackgroundError)(
    (async () => {
      await client.exited;
      const removed = await removeFolder(written.value.folder);
      if (Result.isError(removed)) {
        options.onBackgroundError(removed.error, "codex.git-config");
      }
    })(),
    "codex.git-config",
  );
  return written;
};

/** Start a server for the turn and begin it there. */
const startProcessTurn = async (
  options: CodexHarnessAdapterOptions,
  input: HarnessTurnInput,
  {
    standalone,
    gitIdentity,
  }: {
    standalone: string;
    gitIdentity: ReturnType<typeof readGitIdentity> | null;
  },
): Promise<Result<HarnessTurn, ProcessStartFailure>> => {
  const appServer = new CodexProcess({
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    reportError: options.onBackgroundError,
  });
  const session = turnSession(options, input, appServer);
  const connected = await connect({
    options,
    cwd: input.workspaceDir,
    environment: {
      ...packageCacheEnvironment(input.cacheDir),
      ...toolPathEnvironment(options.environment, input.toolPath),
    },
    handlers: appServer.handlers,
  });
  if (Result.isError(connected)) {
    session.abandon();
    const { reason, message, timedOut } = connected.error;
    return Result.err({
      error: new HarnessStartError({ reason, message }),
      timedOut: timedOut === true,
    });
  }
  const { client } = connected.value;
  appServer.attach(client);
  session.attach(client);
  /**
   * Up to the turn's own start, a missed deadline is only a slow start; once
   * the prompt went out, the turn may have begun and is never sent again.
   */
  const fail = async (error: HarnessStartError, beforePrompt = true) => {
    session.abandon();
    await client.kill();
    return Result.err({
      error,
      timedOut: beforePrompt && client.missedDeadline(),
    });
  };

  const auth = await readAccount(client);
  if (auth === null || auth.type === "signed_out") {
    return fail(
      new HarnessStartError(
        auth === null
          ? {
              reason: "protocol_violation",
              message: "The harness did not report its account.",
            }
          : {
              reason: "auth_required",
              message: "The harness is not signed in.",
            },
      ),
    );
  }
  const { version } = connected.value;
  if (
    input.unreadablePaths.length > 0 &&
    (!version || !Bun.semver.satisfies(version, CODEX_PROFILE_RANGE))
  ) {
    return fail(
      new HarnessStartError({
        reason: "sandbox_unavailable",
        message: "Update Codex to use file permissions for local runs.",
      }),
    );
  }
  const gitConfig = await gitConfigFor({ options, client, gitIdentity });
  // A run does without the member's identity rather than fail.
  if (Result.isError(gitConfig)) {
    options.onBackgroundError(gitConfig.error, "codex.git-config");
  }
  const opened = await openThread(client, input, gitConfig.unwrapOr(null));
  if (Result.isError(opened)) {
    return fail(opened.error);
  }
  const { threadId, continuation, asked } = opened.value;
  appServer.open(threadId, asked);
  appServer.settings = settingsOf(input);
  const prompt = sessionHoldsHistory(continuation)
    ? buildTurnPrompt({ transcript: input.transcript, mode: "resumed" })
    : Result.ok(standalone);
  if (Result.isError(prompt)) {
    return fail(prompt.error);
  }
  const begun = await beginTurn({
    appServer,
    client,
    input,
    session,
    threadId,
    prompt: prompt.value,
    files: await filesTheModelReads(client, input),
    continuation,
  });
  return Result.isError(begun)
    ? fail(begun.error, false)
    : Result.ok(begun.value);
};

/**
 * The tool server name a completion's turn session watches for: none is
 * registered, so no call ever carries it.
 */
const NO_TOOL_SERVER = "stella_completion_none";

/**
 * A completion (`HarnessCompletionInput`) in a new server: one fresh thread
 * that cannot act (`completionThreadParams`) and one turn whose final message
 * Codex holds to `outputSchema`. Not retried: a caller waiting on it answers
 * from elsewhere sooner than a second start would.
 */
const startCompletion = async (
  options: CodexHarnessAdapterOptions,
  input: HarnessCompletionInput,
): Promise<Result<HarnessTurn, HarnessStartError>> => {
  const prompt = buildTurnPrompt({
    transcript: input.transcript,
    mode: "standalone",
  });
  if (Result.isError(prompt)) {
    return prompt;
  }
  if (!path.isAbsolute(input.workspaceDir)) {
    panic("Codex adapter: the workspace directory must be an absolute path");
  }
  const appServer = new CodexProcess({
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    reportError: options.onBackgroundError,
  });
  const session = new CodexTurnSession({
    workspaceDir: input.workspaceDir,
    gracePeriodMs: options.gracePeriodMs,
    detached: createDetached(options.onBackgroundError),
    stellaServer: NO_TOOL_SERVER,
    browserServers: new Set(),
    capacityRetry: options.capacityRetry ?? DEFAULT_CAPACITY_RETRY,
    background: appServer.turnBackground,
  });
  appServer.route(session.handlers);
  const connected = await connect({
    options,
    cwd: input.workspaceDir,
    environment: toolPathEnvironment(options.environment, []),
    handlers: appServer.handlers,
  });
  if (Result.isError(connected)) {
    session.abandon();
    const { reason, message } = connected.error;
    return Result.err(new HarnessStartError({ reason, message }));
  }
  const { client } = connected.value;
  appServer.attach(client);
  session.attach(client);
  const fail = async (error: HarnessStartError) => {
    session.abandon();
    await client.kill();
    return Result.err(error);
  };
  const auth = await readAccount(client);
  if (auth === null || auth.type === "signed_out") {
    return fail(
      new HarnessStartError(
        auth === null
          ? {
              reason: "protocol_violation",
              message: "The harness did not report its account.",
            }
          : {
              reason: "auth_required",
              message: "The harness is not signed in.",
            },
      ),
    );
  }
  const opened = await openCompletionThread(client, input);
  if (Result.isError(opened)) {
    return fail(opened.error);
  }
  const { threadId, continuation, asked } = opened.value;
  appServer.open(threadId, asked);
  if (!appServer.permissionsKept()) {
    return fail(permissionsNotKept());
  }
  const started = await client.request("turn/start", {
    threadId,
    input: turnInputItems(input.inputFiles, prompt.value),
    ...(input.reasoningEffort === null
      ? {}
      : { effort: input.reasoningEffort }),
    ...(input.outputSchema === null
      ? {}
      : { outputSchema: input.outputSchema }),
  });
  const parsed = Result.isOk(started)
    ? v.safeParse(TurnStartResponseSchema, started.value)
    : null;
  if (parsed === null || !parsed.success) {
    if (!appServer.permissionsKept()) {
      return fail(permissionsNotKept());
    }
    return fail(
      new HarnessStartError({
        reason: "start_rejected",
        message: Result.isError(started)
          ? readableCodexMessage(started.error.message)
          : "The harness answered turn/start with an unexpected shape.",
      }),
    );
  }
  session.begin({
    threadId,
    turnId: parsed.output.turn.id,
    startedAt: parsed.output.turn.startedAt ?? null,
    continuation,
  });
  return Result.ok(session.turn());
};

export const createCodexHarnessAdapter = (
  options: CodexHarnessAdapterOptions,
): HarnessAdapter => {
  validateOptions(options);
  return {
    harness: "codex",
    inputFileTypes: CODEX_INPUT_FILE_TYPES,
    probe: async () => probe(options),
    startTurn: async (input) => startTurn(options, input),
    startCompletion: async (input) => startCompletion(options, input),
  };
};
