import { EventType } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import type { AgentHarness } from "@stll/api-contract/agent-harness";
import {
  CHAT_LOCAL_RUN_STEPS_AWAITED_EVENT,
  CHAT_LOCAL_RUN_STEPS_AWAITED_MAX,
} from "@stll/api-contract/chat-local-run-step-content";
import { desktopVersionSchema } from "@stll/api-contract/desktop-presence";
import type {
  DESKTOP_RUNNER_APPROVAL_DECISIONS,
  DESKTOP_RUNNER_RUN_OUTCOMES,
  DesktopRunnerCheckpointEvent,
} from "@stll/api-contract/desktop-runner";
import { DICTATION_CLEANUP_TEXT_SYSTEM_PROMPT } from "@stll/api-contract/dictation-cleanup-model";
import { scheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { createDetached } from "@stll/errors";
import { Temporal } from "@stll/time";

import { createAcpHarnessAdapter } from "../harness/acp/adapter";
import { antigravityDefinition } from "../harness/acp/antigravity";
import { ChatAnswers } from "../harness/acp/chat-answers";
import type {
  HarnessAdapter,
  HarnessContinuationRequest,
  HarnessInputFile,
  HarnessInputFileType,
  HarnessInteractionResponse,
  HarnessLiveSession,
  HarnessProbe,
  HarnessRunNetwork,
  HarnessStartError,
  HarnessSteerInput,
  HarnessTurn,
} from "../harness/adapter";
import { createChunkCoalescer } from "../harness/chunk-coalescer";
import {
  type ClaudeCodeHarnessAdapterOptions,
  claudeCodeLaunch,
  createClaudeCodeHarnessAdapter,
  openClaudeWarmCompletion,
} from "../harness/claude-code/adapter";
import {
  codexAppServerLaunch,
  createCodexHarnessAdapter,
} from "../harness/codex/adapter";
import {
  bundledHarnessCompatibility,
  HARNESS_COMPATIBILITY_DISPOSITION,
  resolveHarnessCompatibility,
} from "../harness/compatibility";
import { createEventQueue } from "../harness/event-queue";
import {
  approvalMessage,
  HARNESS_FAILURE_OUTCOME,
  type HarnessBoundary,
  harnessBoundary,
  type HarnessEvent,
  type HarnessFailure,
  harnessSessionId,
  type HarnessSessionLoss,
} from "../harness/events";
import { readSkillFolderNetworkHosts } from "../harness/skill-network-hosts";
import { listStellaTools } from "../harness/stella-tools";
import type { HarnessStepOutput } from "../harness/step-output";
import { harnessEventsToChunks } from "../harness/stream-chunks";
import { harnessTranscriptSchema } from "../harness/transcript-handoff";
import type { ProtocolLog } from "../protocol-log";
import { copyAttachments, stagingFolderOf } from "./attachments";
import {
  browserDownloadFiler,
  keepLocalInPlan,
} from "./browser-download-filing";
import {
  type ActionApprovals,
  createActionApprovals,
} from "./browser/action-approvals";
import { withLocalBrowserInstructions } from "./browser/instructions";
import type { LocalBrowserMcp } from "./browser/mcp-server";
import {
  captureCheckpoint,
  checkpointChunk,
  diffCheckpoint,
  restoreCheckpoint,
} from "./checkpoints";
import {
  DICTATION_WARM_UP_PROMPT,
  DictationCleanup,
} from "./dictation-cleanup";
import {
  createDocumentCopies,
  documentCopiesRoot,
  withDocumentCopiesInstructions,
} from "./document-copies";
import { readInputFiles } from "./input-files";
import { type McpProxy, startMcpProxy } from "./mcp-proxy";
import {
  outputReportChunk,
  type OutputSnapshot,
  runOutputUploader,
  shareOutputs,
  snapshotOutputs,
} from "./outputs";
import {
  SIDECAR_MAX_BACKGROUND_TASKS,
  SIDECAR_RUN_SESSION,
  type SidecarCompletionStart,
  type SidecarFolderDiff,
  type SidecarFolderRestore,
  type SidecarHarnessLaunchSettings,
  type SidecarHostMessage,
  type SidecarHostOutput,
  type SidecarProbeOutcome,
  type SidecarRejection,
  type SidecarRestoreOutcome,
  type SidecarRunInput,
  type SidecarRunStart,
} from "./protocol";
import { SKIPPED_CAPTURE, SlowCheckpointFolders } from "./slow-folders";
import { keepStepOutput, stepOutputRunDir } from "./step-outputs";
import { createStepUploads, stepContentUploader } from "./step-uploads";

/**
 * The sidecar's command loop: any number of concurrent runs, one harness
 * process per run. Every accepted `run.start` ends with exactly one
 * `run.finished`, also when the harness never started, so the host's run
 * bookkeeping needs no second failure path. The holder (`holder.ts`) owns the
 * connection, the handshake and the numbering of what this loop sends.
 *
 * A run whose turn completed while work its agent started in the background
 * still runs leaves its harness process to the chat's folder (a live
 * session, `HarnessLiveSession`): the chat's next run continues in it when it
 * resumes that session with the same launch, and sees that work. Anything
 * else ends it first: another session or launch, a fork of a session (that
 * work belongs to turns the fork leaves out), a stop of the next run, a
 * restore of the folder, the idle limit, the holder stopping, or another API
 * origin. It also ends by itself once its background work does. While it
 * waits, `background.tasks` reports how much work it holds.
 */

/** The host messages that act on harnesses and runs. */
export type SidecarCommand = Exclude<
  SidecarHostMessage,
  { type: "hello" | "ack" | "resume" | "drain" | "shutdown" }
>;

type RunOutcome = (typeof DESKTOP_RUNNER_RUN_OUTCOMES)[number];

/** How a run's turn ended, and what it left of its native session. */
type RunEnd = {
  value: RunOutcome;
  sessionId: string | null;
  /** Where the turn ended in the session, once it completed. */
  boundary: HarnessBoundary | null;
  /** Why the session cannot be resumed, once the harness said so. */
  lost: HarnessSessionLoss | null;
};

/**
 * A run's last message. Only a completed turn's end is a point a later run
 * may continue from; a run the desktop missed part of fails and names none.
 * A lost session is named by its loss alone, so nothing continues it.
 */
const runFinishedMessage = (runId: string, end: RunEnd, broken: boolean) => {
  const outcome = broken ? "failed" : end.value;
  const sessionId = end.lost === null ? end.sessionId : null;
  return {
    type: "run.finished",
    runId,
    outcome,
    harnessSessionId: sessionId,
    harnessBoundary:
      outcome === "completed" && sessionId !== null ? end.boundary : null,
    harnessSessionLost: end.lost,
  } as const;
};

/** How long an interrupt or a shutdown waits before a harness is killed. */
const HARNESS_GRACE_MS = 5000;
/**
 * How long one request to a harness waits for its answer. Requests return
 * once the harness accepts them (a turn streams afterwards), so this only
 * catches a harness that stopped answering.
 */
const HARNESS_REQUEST_TIMEOUT_MS = 30_000;
/**
 * How long a startup request waits: the CLI's first launch, which a busy
 * computer or an antivirus scan slows, and connecting stella's MCP server,
 * which the CLI itself gives up to 30 seconds.
 */
const HARNESS_STARTUP_REQUEST_TIMEOUT_MS = 2 * 60_000;
/** The plan's fastest model, by the name every supported release knows. */
const DICTATION_CLEANUP_MODEL = "haiku";
const MAX_PROBED_MODELS = 100;
/**
 * How long a chat's harness process kept for its background work waits for
 * the chat's next turn before that work is ended: long enough for a server
 * or a watcher to outlast a break, bounded so none runs on unseen for days.
 */
const LIVE_SESSION_IDLE_MS = 4 * 60 * 60_000;
/**
 * Most lost sessions of kept processes the holder sends again to a new
 * desktop; the oldest go first. Far more than one holder's kept processes
 * end with a loss between two desktop connections.
 */
const MAX_LATE_LOSSES = 64;

/**
 * The turn's network as the harness takes it. The wire schema keeps hosts
 * with an allowlist or ask network and only with them.
 */
const runNetworkOf = (policy: SidecarRunStart["policy"]): HarnessRunNetwork => {
  switch (policy.network) {
    case "allowlist":
    case "ask":
      return {
        network: policy.network,
        allowedDomains: policy.allowedDomains ?? [],
      };
    case "open":
    case "closed":
      return { network: policy.network };
    default:
      policy.network satisfies never;
      return panic("Unknown run network");
  }
};

/**
 * What a harness process was started with that a later turn cannot change:
 * a turn continues in a kept process only when this is the same. The model,
 * the reasoning effort and the approval mode are not part of it: the adapter
 * switches them in the kept process, or starts a new one when its harness
 * cannot (`HarnessLiveSession`).
 */
const launchKey = (
  message: SidecarRunStart,
  networkHosts: readonly string[],
): string =>
  JSON.stringify([
    message.harness,
    message.executable,
    message.configDir,
    message.launch,
    message.workspaceDir,
    message.cacheDir,
    message.toolPath,
    message.skillFolders,
    networkHosts,
    message.instructions,
    // A changed network limit never continues in a process started under
    // another: the next turn starts one with the limit as it stands now.
    message.policy.network,
    message.policy.allowedDomains ?? [],
    message.policy.fs,
    message.mcp.serverName,
  ]);

/** How the run's turn continues the chat's native session, if at all. */
const continuationOf = (
  message: SidecarRunStart,
  taken: LiveFolder | null,
): HarnessContinuationRequest => {
  if (taken !== null) {
    return { type: "live", session: taken.session };
  }
  const { session } = message;
  switch (session.type) {
    case SIDECAR_RUN_SESSION.fresh:
      return { type: "fresh" };
    case SIDECAR_RUN_SESSION.lost:
      return { type: "lost", reason: session.reason };
    case SIDECAR_RUN_SESSION.resume:
      return {
        type: "resume",
        sessionId: harnessSessionId(session.sessionId),
      };
    case SIDECAR_RUN_SESSION.fork: {
      const boundary = harnessBoundary(session.boundary);
      return boundary === null
        ? panic("The protocol carries only boundaries a harness can name")
        : {
            type: "fork",
            sessionId: harnessSessionId(session.sessionId),
            boundary,
          };
    }
    default:
      session satisfies never;
      return panic("Unknown run session");
  }
};

/**
 * The session a kept process holds that the run's turn continues whole; a
 * fork continues none, since its session is a new one.
 */
const resumedSessionOf = (message: SidecarRunStart): string | null =>
  message.session.type === SIDECAR_RUN_SESSION.resume
    ? message.session.sessionId
    : null;

export type HarnessLaunch = {
  harness: AgentHarness;
  executable: string;
  configDir: string;
  launch: SidecarHarnessLaunchSettings;
  clientVersion: string;
};

export type SidecarHostOptions = {
  /**
   * Hands one message to the holder. `false` when the message cannot be
   * written within the contract (`encodeSidecarMessage`); the holder kept and
   * sent nothing then.
   */
  send: (message: SidecarHostOutput) => boolean;
  /** One line in the holder's log. Never passed tokens, prompts or outputs. */
  log: (line: string) => void;
  /** Where each harness process's protocol lines go, redacted. */
  protocolLog: ProtocolLog;
  /** The harness's environment; `CODEX_HOME` and the like are set per run. */
  environment: Readonly<Record<string, string>>;
  /**
   * How long a harness process whose launch asked for a grant waits for the
   * desktop's `harness.process_granted` before the run or probe fails.
   */
  processGrantTimeoutMs: number;
  /** How long a kept process waits for the chat's next turn. */
  liveSessionIdleMs?: number;
  /** The browser tools each run gets; `null` without a browser bridge. */
  browser: LocalBrowserMcp | null;
};

/** The inherited environment with the launch's removals and settings applied. */
const launchEnvironment = (
  base: Readonly<Record<string, string>>,
  settings: SidecarHarnessLaunchSettings,
): Record<string, string> => {
  const removed = new Set(settings.removedEnvironment);
  return {
    ...Object.fromEntries(
      Object.entries(base).filter(([name]) => !removed.has(name)),
    ),
    ...settings.environment,
  };
};

/**
 * Why a run was asked to stop, if it was. A cancel outranks an interrupt, so
 * its `run.finished` reports `cancelled`; the host stopping cancels its runs.
 */
const RUN_STOP = {
  none: "none",
  interrupt: "interrupt",
  cancel: "cancel",
} as const;

type RunStop = (typeof RUN_STOP)[keyof typeof RUN_STOP];

type ApprovalDecision = (typeof DESKTOP_RUNNER_APPROVAL_DECISIONS)[number];

/** How a question the run's approvals let go on reads once it closes. */
const APPROVED = "approve" satisfies ApprovalDecision;

type HeldRun = {
  /** The run's folder, resolved: no restore touches it while the run is held. */
  readonly workspaceDir: string;
  turn: HarnessTurn | null;
  /** Steering messages that came before the turn opened; it takes them then. */
  heldInputs: HarnessSteerInput[];
  /** Set before the turn starts too: a turn that opens later stops at once. */
  stop: RunStop;
  /** Ends the attachment copy before the turn, and the run's document copies. */
  readonly stopCopying: AbortController;
  /**
   * Runner request id (a UUID) to the harness's own request id, for both
   * approvals and blocking questions.
   */
  requests: Map<string, string>;
  /**
   * The runner request ids the member's answer was handed over for, with
   * the decision an approval's answer gave (`null` for a question's).
   */
  answered: Map<string, ApprovalDecision | null>;
  /** The run's `outputs/` folder when it started; `null` until it opened. */
  outputs: OutputSnapshot | null;
  /** Cut by a stop, so sharing a stopped run's files ends at once. */
  outputSharing: AbortController;
  /** Whether the folder was saved before the harness started; `null` until then. */
  checkpoint: DesktopRunnerCheckpointEvent | null;
  /** The browser tools' questions to the member about their steps. */
  readonly approvals: ActionApprovals;
  /**
   * The websites the run's browser steps run on without asking, by exact
   * origin: the member's approvals, and those the member allowed in this
   * run. The browser tools hold this very set, so a change reaches their
   * next step.
   */
  readonly siteGrants: Set<string>;
  /**
   * The member's approvals as the run last received them (`run.start`,
   * then each `run.site_grants`): what a newer set no longer holds leaves
   * `siteGrants`.
   */
  memberSiteGrants: ReadonlySet<string>;
  /**
   * The revision of the newest `run.site_grants` the run took; `null` while
   * it has only those of `run.start`. Revisions are time-ordered UUIDs.
   */
  siteGrantsRevision: string | null;
  /** Cut by a stop, so the run's browser steps end with it, not with the turn. */
  readonly browserStop: AbortController;
  /**
   * The folder's kept harness process, taken at the start: the turn
   * continues in it, or it ends first. `null` once the adapter has it.
   */
  live: LiveFolder | null;
  /** The run's `launchKey`, once its harness is about to start. */
  launch: string | null;
};

/** A chat folder's harness process, kept for the chat's next turn. */
type LiveFolder = {
  readonly session: HarnessLiveSession;
  readonly launch: string;
  /** The folder, resolved. */
  readonly workspaceDir: string;
  /** The run whose turn left the work running; counts are reported for it. */
  readonly runId: string;
  /** The process's parked MCP endpoint, on the proxy it was parked on. */
  readonly endpoint: string;
  /** The process's parked browser endpoint; `null` when it had none. */
  readonly browserEndpoint: string | null;
  readonly proxy: McpProxy;
  /** Ends the session once the idle limit passes. */
  readonly idle: ReturnType<typeof setTimeout>;
};

/**
 * Whether the run was asked to stop. A call, not a field read, so a check
 * after an await is not narrowed away by an earlier one.
 */
const isStopped = (run: HeldRun) => run.stop !== RUN_STOP.none;

type Config = { appVersion: string; apiOrigin: string; proxy: McpProxy };

/** Adapters by harness; `null` until the harness has one. */
const claudeCodeOptions = (
  launch: Pick<HarnessLaunch, "executable" | "configDir" | "launch">,
  options: Pick<
    AdapterOptions,
    "environment" | "onBackgroundError" | "protocolLog"
  >,
): ClaudeCodeHarnessAdapterOptions => {
  // Claude Code takes no configuration overrides or client name, and
  // nothing on the desktop authorizes its processes.
  if (
    launch.launch.configOverrides.length > 0 ||
    launch.launch.clientName !== null ||
    launch.launch.processGrant
  ) {
    panic("Claude Code adapter: launch settings it cannot apply");
  }
  return {
    launch: claudeCodeLaunch(launch.executable),
    claudeConfigDir: launch.configDir,
    environment: launchEnvironment(options.environment, launch.launch),
    gracePeriodMs: HARNESS_GRACE_MS,
    requestTimeoutMs: HARNESS_REQUEST_TIMEOUT_MS,
    startupRequestTimeoutMs: HARNESS_STARTUP_REQUEST_TIMEOUT_MS,
    onBackgroundError: options.onBackgroundError,
    protocolLog: options.protocolLog,
    platform: process.platform,
  };
};

const ADAPTERS = {
  codex: (launch: HarnessLaunch, options: AdapterOptions) =>
    createCodexHarnessAdapter({
      launch: codexAppServerLaunch(
        launch.executable,
        launch.launch.configOverrides,
      ),
      codexHome: launch.configDir,
      environment: launchEnvironment(options.environment, launch.launch),
      clientVersion: launch.clientVersion,
      gracePeriodMs: HARNESS_GRACE_MS,
      requestTimeoutMs: HARNESS_REQUEST_TIMEOUT_MS,
      startupRequestTimeoutMs: HARNESS_STARTUP_REQUEST_TIMEOUT_MS,
      onBackgroundError: options.onBackgroundError,
      protocolLog: options.protocolLog,
      ...(options.onProcess === null ? {} : { onProcess: options.onProcess }),
      ...(launch.launch.clientName === null
        ? {}
        : { clientName: launch.launch.clientName }),
    }),
  "claude-code": (launch: HarnessLaunch, options: AdapterOptions) =>
    createClaudeCodeHarnessAdapter(claudeCodeOptions(launch, options)),
  opencode: null,
  antigravity: (launch: HarnessLaunch, options: AdapterOptions) => {
    // Antigravity takes no configuration overrides or client name.
    if (
      launch.launch.configOverrides.length > 0 ||
      launch.launch.clientName !== null
    ) {
      panic("Antigravity adapter: launch settings it cannot apply");
    }
    return createAcpHarnessAdapter({
      definition: antigravityDefinition(launch.executable),
      chatAnswers: options.chatAnswers,
      executable: launch.executable,
      configDir: launch.configDir,
      environment: launchEnvironment(options.environment, launch.launch),
      clientVersion: launch.clientVersion,
      gracePeriodMs: HARNESS_GRACE_MS,
      requestTimeoutMs: HARNESS_REQUEST_TIMEOUT_MS,
      startupRequestTimeoutMs: HARNESS_STARTUP_REQUEST_TIMEOUT_MS,
      onBackgroundError: options.onBackgroundError,
      protocolLog: options.protocolLog,
      stdioMcpBridge: existsSync(Bun.main)
        ? [process.execPath, Bun.main]
        : [process.execPath],
      platform: process.platform,
      ...(options.onProcess === null ? {} : { onProcess: options.onProcess }),
    });
  },
} as const satisfies Record<
  AgentHarness,
  ((launch: HarnessLaunch, options: AdapterOptions) => HarnessAdapter) | null
>;

type AdapterOptions = {
  environment: Readonly<Record<string, string>>;
  onBackgroundError: (error: unknown, context: string) => void;
  protocolLog: ProtocolLog;
  /** Waits for the desktop's grant of a new harness process; `null` without one. */
  onProcess: ((pid: number) => Promise<boolean>) | null;
  /** For an agent whose process does not outlast a turn. */
  chatAnswers: ChatAnswers;
};

const START_FAILURE: Record<
  HarnessStartError["reason"],
  (message: string) => HarnessFailure
> = {
  auth_required: (message) => ({ type: "auth_required", message }),
  harness_unavailable: (message) => ({
    type: "harness_exited",
    message,
    exitCode: null,
    signal: null,
  }),
  invalid_transcript: (message) => ({ type: "protocol_violation", message }),
  protocol_violation: (message) => ({ type: "protocol_violation", message }),
  start_rejected: (message) => ({
    type: "provider_error",
    message,
    code: "start_rejected",
  }),
  sandbox_unavailable: (message) => ({ type: "sandbox_unavailable", message }),
  network_policy_unavailable: (message) => ({
    type: "network_policy_unavailable",
    message,
  }),
};

type ProbeOutcomeOptions = {
  harness: AgentHarness;
  probe: HarnessProbe;
  /** The desktop release the policy is resolved for. */
  appVersion: string;
};

/**
 * What the runner learns from a probe. A version the bundled compatibility
 * policy refuses is reported as unsupported before anything else, so the
 * desktop never launches, and the server never routes to, a harness this
 * release cannot drive.
 */
const probeOutcome = ({
  harness,
  probe,
  appVersion,
}: ProbeOutcomeOptions): SidecarProbeOutcome => {
  if (!v.is(desktopVersionSchema, probe.version)) {
    return {
      type: "failed",
      reason: "protocol_violation",
      message: "The harness reported a version that is not semantic.",
    };
  }
  const compatibility = resolveHarnessCompatibility({
    manifest: bundledHarnessCompatibility(),
    harness,
    harnessVersion: probe.version,
    desktopVersion: appVersion,
  });
  if (HARNESS_COMPATIBILITY_DISPOSITION[compatibility.status] === "refuse") {
    return {
      type: "unsupported",
      version: probe.version,
      recommendedVersion: compatibility.recommendedVersion,
    };
  }
  if (probe.auth.type === "signed_out") {
    return { type: "needs_login", version: probe.version };
  }
  if (probe.usageLimit !== null) {
    return {
      type: "limit_until",
      version: probe.version,
      resetsAt: probe.usageLimit.resetsAt,
    };
  }
  return {
    type: "ready",
    version: probe.version,
    capabilities: [...probe.capabilities],
    approvalModes: [...probe.approvalModes],
    models: probe.models.slice(0, MAX_PROBED_MODELS).map((model) => ({
      id: model.id,
      label: model.displayName === "" ? model.id : model.displayName,
      isDefault: model.isDefault,
      reasoningEfforts: [...model.reasoningEfforts],
    })),
  };
};

/**
 * The runner request id a harness request id was relabelled with
 * (`HeldRun.requests`), or the harness's own id when it was never relabelled.
 */
const runnerRequestIdOf = (
  requests: ReadonlyMap<string, string>,
  nativeId: string,
) => {
  for (const [requestId, native] of requests) {
    if (native === nativeId) {
      return requestId;
    }
  }
  return nativeId;
};

/**
 * A closed request of `run` under its runner id, saying how it closed:
 * answered when the member's answer reached it, stopped when the run's turn
 * was stopped first, else withdrawn by the harness while the turn went on.
 */
const resolvedInteraction = (
  run: Pick<HeldRun, "answered" | "requests" | "stop">,
  event: Extract<HarnessEvent, { type: "interaction.resolved" }>,
): HarnessEvent => {
  const requestId = runnerRequestIdOf(run.requests, event.requestId);
  if (event.closed !== undefined) {
    // The adapter closed it itself: the member's answer was not given to the
    // harness, or an earlier answer of theirs covers this request too.
    return { ...event, requestId };
  }
  // A browser question the run's approvals let go on before it was
  // relabelled is recorded under its own id.
  const decision = run.answered.has(requestId)
    ? run.answered.get(requestId)
    : run.answered.get(event.requestId);
  if (decision === undefined) {
    return {
      ...event,
      requestId,
      closed: run.stop === RUN_STOP.none ? "withdrawn" : "stopped",
    };
  }
  return {
    ...event,
    requestId,
    closed: "answered",
    ...(decision === null ? {} : { decision }),
  };
};

/**
 * Settles the run's waiting browser questions its gate now runs without
 * asking, each recorded as approved under its runner id (the harness's own
 * id while the question is not relabelled yet), so its close reads as the
 * answer that let it go on.
 */
const settleAllowedSteps = (
  run: Pick<HeldRun, "answered" | "approvals" | "requests">,
) => {
  run.approvals.settleAllowed((nativeId) => {
    run.answered.set(runnerRequestIdOf(run.requests, nativeId), APPROVED);
  });
};

/**
 * Takes the member's approvals as they stand now into the run: a website
 * the member no longer allows leaves the run's set, even where the member
 * allowed it in this run too, a new one joins it, and a website allowed only
 * in this run stays. The browser tools' own set changes, then the questions
 * the new set answers go on.
 */
const updateSiteGrants = (
  run: Pick<
    HeldRun,
    | "answered"
    | "approvals"
    | "memberSiteGrants"
    | "requests"
    | "siteGrants"
    | "siteGrantsRevision"
  >,
  { origins, revision }: { origins: readonly string[]; revision: string },
) => {
  // A set sent again, or one older than the newest the run took, changes
  // nothing: a website revoked since then stays revoked.
  const ordered = revision.toLowerCase();
  if (run.siteGrantsRevision !== null && ordered <= run.siteGrantsRevision) {
    return;
  }
  run.siteGrantsRevision = ordered;
  const next = new Set(origins);
  for (const origin of run.memberSiteGrants) {
    if (!next.has(origin)) {
      run.siteGrants.delete(origin);
    }
  }
  for (const origin of next) {
    run.siteGrants.add(origin);
  }
  run.memberSiteGrants = next;
  settleAllowedSteps(run);
};

/** The event stream for a run that ends before its harness starts. */
const stoppedBeforeStart = (): AsyncIterable<HarnessEvent> => {
  const queue = createEventQueue<HarnessEvent>();
  queue.push({ type: "turn.interrupted" });
  queue.close();
  return queue.items;
};

/**
 * How long a step's event waits for its content to be sent: a healthy
 * connection stores the content before the step's result is shown, and a slow
 * or absent one holds no event longer than this.
 */
const STEP_UPLOAD_WAIT_MS = 3000;
/** How long a turn's end pauses before it tries again to send what waits. */
const STEP_UPLOAD_RETRY_MS = 2000;
/** How long a turn's end waits for what its steps still have to send. */
const STEP_UPLOAD_END_WAIT_MS = {
  completed: 2 * 60_000,
  stopped: 20_000,
} as const;

/**
 * Beside a run's kept steps, the folder of the steps still to send: the
 * sidecar's while the run goes, and under the second name the desktop app's
 * once the run announced them at its end.
 */
const STEP_PENDING_SUFFIX = ".pending";
const STEP_AWAITED_SUFFIX = ".awaited";

type RunStepsOptions = {
  /** The API the run's steps are sent to, and the proxy holding its token. */
  config: Pick<Config, "apiOrigin" | "proxy">;
  /** Where the run keeps its steps, and the folder it works in. */
  message: { stepOutputDir: string; workspaceDir: string };
  runId: string;
  log: SidecarHostOptions["log"];
  /**
   * Hands one of the run's messages to the holder, which keeps it for the
   * desktop app; `false` when the holder did not take it.
   */
  send: (message: SidecarHostOutput) => boolean;
};

/**
 * What a run's steps produce: kept on this computer and sent to stella,
 * where it is stored with the conversation. The run goes on without either:
 * a step then says its content was not stored.
 */
const openRunSteps = ({
  config: { apiOrigin, proxy },
  message: { stepOutputDir, workspaceDir },
  runId,
  log,
  send,
}: RunStepsOptions) => {
  const runDir = stepOutputRunDir(stepOutputDir, runId);
  const uploads = createStepUploads({
    pendingDir: `${runDir}${STEP_PENDING_SUFFIX}`,
    awaitedDir: `${runDir}${STEP_AWAITED_SUFFIX}`,
    keptFile: (stepKey) => path.join(runDir, stepKey),
    upload: stepContentUploader({
      apiOrigin,
      runId,
      token: () => proxy.tokenOf(runId),
    }),
    log,
  });
  return {
    /** Keep a step's output and send it, before the step's event goes on. */
    keep: async (toolCallId: string, output: HarnessStepOutput | undefined) => {
      if (output === undefined) {
        return;
      }
      const kept = await keepStepOutput({
        stepOutputDir,
        workspaceDir,
        runId,
        toolCallId,
        output,
      });
      if (Result.isError(kept)) {
        log("a step's output was not kept on this computer");
        return;
      }
      if (kept.value !== null) {
        await uploads.send(kept.value, STEP_UPLOAD_WAIT_MS);
      }
    },
    /**
     * The turn ends. Before its last event: send what the steps still have
     * to send (`signal` ends the wait), then stop sending and announce the
     * steps this computer still holds. A run that finished takes nothing
     * more, except the steps it named before its finish.
     */
    end: async (
      end: keyof typeof STEP_UPLOAD_END_WAIT_MS,
      signal?: AbortSignal,
    ) => {
      await uploads.drain({
        waitMs: STEP_UPLOAD_END_WAIT_MS[end],
        retryEveryMs: STEP_UPLOAD_RETRY_MS,
        ...(signal === undefined ? {} : { signal }),
      });
      const left = await uploads.leave(CHAT_LOCAL_RUN_STEPS_AWAITED_MAX);
      if (Result.isError(left)) {
        // What cannot be listed is not named, so it is not sent later.
        log("a run's unsent step content could not be listed");
        return;
      }
      if (left.value.stepKeys.length === 0 && left.value.more === 0) {
        return;
      }
      // The folder is handed over before it is announced, so no stop of
      // this process leaves announced steps where nobody sends them from: a
      // folder handed over and never announced is refused by the API and
      // removed. An announcement the holder did not take awaits nothing.
      const announced = send({
        type: "run.event",
        runId,
        chunk: {
          type: EventType.CUSTOM,
          name: CHAT_LOCAL_RUN_STEPS_AWAITED_EVENT,
          value: left.value,
          timestamp: Temporal.Now.instant().epochMilliseconds,
        },
      });
      if (!announced) {
        await uploads.withdraw();
      }
    },
    /** The run is over: what waited and was not announced is dropped. */
    close: uploads.close,
  };
};

const failedBeforeStart = (
  failure: HarnessFailure,
): AsyncIterable<HarnessEvent> => {
  const queue = createEventQueue<HarnessEvent>();
  queue.push({ type: "turn.failed", failure });
  queue.close();
  return queue.items;
};

export class SidecarHost {
  private readonly options: SidecarHostOptions;
  private config: Config | null = null;
  private readonly runs = new Map<string, HeldRun>();
  private readonly finished = new Set<Promise<void>>();
  /** Harness processes waiting for the desktop's grant, by run or probe id. */
  private readonly grants = new Map<string, (granted: boolean) => void>();
  /**
   * Run folders being restored, resolved, with the run whose checkpoint each
   * goes back to and how it ends: no run starts in one meanwhile, and the
   * same restore asked again waits for that one.
   */
  private readonly restoring = new Map<
    string,
    { runId: string; ended: Promise<SidecarRestoreOutcome> }
  >();
  /** Kept harness processes by their chat's folder, resolved. */
  private readonly live = new Map<string, LiveFolder>();
  private readonly slowFolders = new SlowCheckpointFolders();
  /** Kept processes being ended, by folder, until each is gone. */
  private readonly endingLive = new Map<string, Promise<void>>();
  /**
   * The work each kept process being ended held, by the run that kept it:
   * reported as it stood until the process is gone, then as 0.
   */
  private readonly endingTasks = new Map<string, number>();
  /**
   * Sessions kept processes could not save, by the run that kept each, in
   * the order they were reported: sent again to each new desktop, since one
   * that was not connected missed it.
   */
  private readonly lateLosses = new Map<string, HarnessSessionLoss>();
  /** Antigravity's alone, the one agent whose adapter is given it. */
  private readonly chatAnswers = new ChatAnswers();
  private stopping = false;
  private readonly detached: ReturnType<typeof createDetached>;
  private readonly dictation: DictationCleanup;

  constructor(options: SidecarHostOptions) {
    this.options = options;
    this.detached = createDetached((_error, context) => {
      options.log(`background work failed: ${context}`);
    });
    this.dictation = new DictationCleanup({
      open: async (message, { workspaceDir, signal }) =>
        await openClaudeWarmCompletion(
          claudeCodeOptions(message, {
            environment: options.environment,
            onBackgroundError: (_error, context) => {
              options.log(`harness background work failed: ${context}`);
            },
            protocolLog: options.protocolLog,
          }),
          {
            workspaceDir,
            signal,
            model: DICTATION_CLEANUP_MODEL,
            reasoningEffort: "low",
            systemPrompt: DICTATION_CLEANUP_TEXT_SYSTEM_PROMPT,
            warmUp: DICTATION_WARM_UP_PROMPT,
          },
        ),
      send: (message) => {
        if (!options.send(message)) {
          options.log("a dictation cleanup's answer could not be written");
        }
      },
      log: options.log,
      detached: this.detached,
      schedule: scheduleTimeout,
    });
  }

  /**
   * Take the connected desktop's version and API origin. The MCP proxy
   * forwards to one origin, so another one is refused while runs use the
   * proxy; with no run held, the proxy restarts on the new origin.
   */
  configure(appVersion: string, apiOrigin: string): boolean {
    const config = this.config;
    if (config?.apiOrigin === apiOrigin) {
      config.appVersion = appVersion;
      return true;
    }
    if (config !== null && this.runs.size > 0) {
      return false;
    }
    if (config !== null) {
      // Kept processes belong to the other origin's chats.
      for (const entry of [...this.live.values()]) {
        this.track(this.endLive(entry));
      }
      this.detached(config.proxy.stop(), "sidecar.proxy.stop");
    }
    this.config = {
      appVersion,
      apiOrigin,
      proxy: startMcpProxy({ apiOrigin }),
    };
    return true;
  }

  /** Whether the run is still going: its `run.finished` is not sent yet. */
  holds(runId: string) {
    return this.runs.has(runId);
  }

  /** How many runs are still going. */
  get running() {
    return this.runs.size;
  }

  /**
   * Report every kept process's background work again, and every session a
   * kept process could not save, to a new desktop.
   */
  reportBackground() {
    for (const entry of this.live.values()) {
      this.reportTasks(entry.runId, entry.session.backgroundTasks);
    }
    for (const [runId, count] of this.endingTasks) {
      this.reportTasks(runId, count);
    }
    for (const [runId, reason] of this.lateLosses) {
      this.options.send({ type: "run.session_lost", runId, reason });
    }
  }

  /** Handle one command; the holder passes them only after `configure`. */
  handle(message: SidecarCommand) {
    const config =
      this.config ?? panic("The holder passed a command before configure");
    switch (message.type) {
      case "harness.probe":
        this.track(this.probe(message, config));
        return;
      case "run.start":
        this.start(message, config);
        return;
      case "completion.start":
        this.startCompletion(message, config);
        return;
      case "dictation.warm":
        this.dictation.warm(message);
        return;
      case "dictation.cool":
        this.dictation.coolFor(message.requestId);
        return;
      case "dictation.clean_up":
        this.dictation.cleanUp(message);
        return;
      case "dictation.cancel":
        this.dictation.cancel(message.requestId);
        return;
      case "run.input":
        this.withRun(message, (run) => {
          this.steer(run, message);
        });
        return;
      case "run.approval":
        this.withRun(message, (run) => {
          // A browser tool's question about one of its steps is answered here.
          const native = run.requests.get(message.requestId);
          if (native !== undefined && run.approvals.asked(native)) {
            // A question withdrawn before its answer came keeps reading as
            // withdrawn: the answer records nothing and reaches nothing.
            const answered = run.approvals.answer(
              native,
              message.decision,
              () => {
                run.answered.set(message.requestId, message.decision);
              },
            );
            // Always allowing a website lets its other waiting steps go on.
            if (answered) {
              settleAllowedSteps(run);
            }
            return;
          }
          this.respond(
            run,
            message.requestId,
            (requestId) => ({
              type: "approval",
              requestId,
              decision: message.decision,
            }),
            message.decision,
          );
        });
        return;
      case "run.answer":
        this.withRun(message, (run) => {
          this.respond(run, message.requestId, (requestId) => ({
            type: "answers",
            requestId,
            answers: message.answers,
          }));
        });
        return;
      case "run.site_grants":
        this.withRun(message, (run) => {
          updateSiteGrants(run, message);
        });
        return;
      case "run.interrupt":
        this.withRun(message, (run) => {
          this.stop(run, RUN_STOP.interrupt);
        });
        return;
      case "run.cancel":
        this.cancel(message.runId);
        return;
      case "harness.process_granted":
        // A grant nobody waits for answers a report sent again on resume.
        this.grants.get(message.id)?.(true);
        return;
      case "folder.restore":
        this.track(this.restoreFolder(message));
        return;
      case "folder.diff":
        this.track(this.diffFolder(message));
        return;
      case "background.stop":
        this.stopBackground(message.runId);
        return;
      case "run.token":
        this.withRun(message, () => {
          if (
            !config.proxy.refresh(
              message.runId,
              message.token,
              message.expiresAt,
            )
          ) {
            this.options.log("ignored an MCP token older than the held one");
          }
        });
        return;
      default:
        message satisfies never;
        panic("Unhandled sidecar command");
    }
  }

  /** Cancel a run; its `run.finished` reports `cancelled`. */
  cancel(runId: string) {
    this.withRun({ type: "run.cancel", runId }, (run) => {
      this.stop(run, RUN_STOP.cancel);
    });
  }

  /** A line the host wrote that the holder refused. */
  reject(
    reason: SidecarRejection,
    messageType: string | null,
    runId: string | null,
  ) {
    this.options.log(`rejected a host line: ${reason}`);
    this.options.send({ type: "rejected", reason, messageType, runId });
  }

  /**
   * Stop every run and every kept process, wait for each to finish, and
   * close the proxy.
   */
  async shutdown() {
    this.stopping = true;
    for (const refuse of [...this.grants.values()]) {
      refuse(false);
    }
    for (const run of this.runs.values()) {
      this.stop(run, RUN_STOP.cancel);
    }
    for (const entry of [...this.live.values()]) {
      this.track(this.endLive(entry));
    }
    await Promise.allSettled([...this.finished, this.dictation.stopped()]);
    await this.config?.proxy.stop();
  }

  /** The desktop is gone: nobody waits for a dictation's cleanup. */
  desktopClosed() {
    this.dictation.stop();
  }

  private track(work: Promise<void>) {
    const tracked = work.finally(() => {
      this.finished.delete(tracked);
    });
    this.finished.add(tracked);
  }

  private withRun(
    message: { type: string; runId: string },
    act: (run: HeldRun) => void,
  ) {
    const run = this.runs.get(message.runId);
    if (run === undefined) {
      this.reject("unknown_run", message.type, message.runId);
      return;
    }
    act(run);
  }

  /**
   * Report a harness process to the desktop and wait for its grant; `false`
   * once the wait times out or the holder stops.
   */
  private async awaitGrant(id: string, pid: number): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => {
      this.options.log("the desktop did not authorize a harness process");
      settle(false);
    }, this.options.processGrantTimeoutMs);
    const settle = (granted: boolean) => {
      clearTimeout(timer);
      this.grants.delete(id);
      resolve(granted);
    };
    this.grants.set(id, settle);
    // A report the contract cannot carry is never granted: fail at once.
    if (!this.options.send({ type: "harness.process", id, pid })) {
      settle(false);
    }
    return promise;
  }

  /** The adapter for a run or probe; `id` names it in a process grant. */
  private adapter(
    launch: HarnessLaunch,
    id: string,
  ): Result<HarnessAdapter, { message: string }> {
    const create = ADAPTERS[launch.harness];
    if (create === null) {
      return Result.err({ message: "This harness has no local adapter yet." });
    }
    // The adapter panics on options it refuses, such as the user's own home.
    return Result.try({
      try: () =>
        create(launch, {
          environment: this.options.environment,
          onBackgroundError: (_error, context) => {
            this.options.log(`harness background work failed: ${context}`);
          },
          protocolLog: this.options.protocolLog,
          onProcess: launch.launch.processGrant
            ? async (pid) => this.awaitGrant(id, pid)
            : null,
          chatAnswers: this.chatAnswers,
        }),
      catch: () => ({ message: "The harness launch options were refused." }),
    });
  }

  private async probe(
    message: Extract<SidecarHostMessage, { type: "harness.probe" }>,
    config: Config,
  ) {
    const adapter = this.adapter(
      { ...message, clientVersion: config.appVersion },
      message.requestId,
    );
    const outcome: SidecarProbeOutcome = await (async () => {
      if (Result.isError(adapter)) {
        return {
          type: "failed",
          reason: "unsupported",
          message: adapter.error.message,
        } as const;
      }
      const probed = await adapter.value.probe();
      return Result.isOk(probed)
        ? probeOutcome({
            harness: message.harness,
            probe: probed.value,
            appVersion: config.appVersion,
          })
        : ({
            type: "failed",
            reason: probed.error.reason,
            message: probed.error.message,
          } as const);
    })();
    const probed = (reported: SidecarProbeOutcome) =>
      this.options.send({
        type: "harness.probed",
        requestId: message.requestId,
        harness: message.harness,
        outcome: reported,
      });
    // A report the contract cannot carry still answers the probe.
    if (!probed(outcome)) {
      probed({
        type: "failed",
        reason: "protocol_violation",
        message: "The harness reported more than the sidecar can relay.",
      });
    }
  }

  /**
   * Hold a completion run like any run, so `run.cancel` and the shutdown
   * stop it; it never keeps a process or a folder.
   */
  private startCompletion(message: SidecarCompletionStart, config: Config) {
    if (this.runs.has(message.runId)) {
      this.reject("duplicate_run", message.type, message.runId);
      return;
    }
    const run: HeldRun = {
      workspaceDir: "",
      turn: null,
      heldInputs: [],
      stop: this.stopping ? RUN_STOP.cancel : RUN_STOP.none,
      stopCopying: new AbortController(),
      requests: new Map(),
      answered: new Map(),
      outputs: null,
      outputSharing: new AbortController(),
      checkpoint: null,
      approvals: createActionApprovals(),
      siteGrants: new Set(),
      memberSiteGrants: new Set(),
      siteGrantsRevision: null,
      browserStop: new AbortController(),
      live: null,
      launch: null,
    };
    this.runs.set(message.runId, run);
    this.track(
      this.executeCompletion(message, config, run).finally(() => {
        this.runs.delete(message.runId);
      }),
    );
  }

  /** Open a completion's turn in `workspaceDir`, or say why it could not open. */
  private async openCompletion(
    message: SidecarCompletionStart,
    config: Config,
    workspaceDir: string,
    run: HeldRun,
  ): Promise<Result<HarnessTurn, HarnessFailure>> {
    const transcript = v.safeParse(harnessTranscriptSchema, message.messages);
    if (!transcript.success) {
      this.options.log("refused a completion whose messages cannot be read");
      return Result.err({
        type: "protocol_violation",
        message: "The completion has a message stella cannot read.",
      });
    }
    const adapter = this.adapter(
      { ...message, clientVersion: config.appVersion },
      message.runId,
    );
    if (Result.isError(adapter)) {
      return Result.err({
        type: "harness_exited",
        message: adapter.error.message,
        exitCode: null,
        signal: null,
      });
    }
    const { startCompletion } = adapter.value;
    if (startCompletion === undefined) {
      return Result.err({
        type: "harness_exited",
        message: "This harness does not answer completions.",
        exitCode: null,
        signal: null,
      });
    }
    const inputFiles = await this.completionFiles(message, workspaceDir, {
      accepts: adapter.value.inputFileTypes,
      signal: run.stopCopying.signal,
    });
    if (Result.isError(inputFiles)) {
      return Result.err({
        type: "harness_exited",
        message: inputFiles.error,
        exitCode: null,
        signal: null,
      });
    }
    if (isStopped(run)) {
      return Result.err({
        type: "harness_exited",
        message: "The run was stopped before it started.",
        exitCode: null,
        signal: null,
      });
    }
    const started = await startCompletion({
      runId: message.runId,
      workspaceDir,
      model: message.model,
      reasoningEffort: message.reasoningEffort,
      instructions: message.instructions,
      transcript: transcript.output,
      inputFiles: inputFiles.value,
      outputSchema: message.outputSchema ?? null,
    });
    return Result.isOk(started)
      ? Result.ok(started.value)
      : Result.err(START_FAILURE[started.error.reason](started.error.message));
  }

  /**
   * A completion's files, copied into its folder and read as model input,
   * every one of them: a file the harness cannot hand its model fails the
   * completion, whose caller then answers from elsewhere, rather than letting
   * it answer without the file.
   */
  private async completionFiles(
    message: SidecarCompletionStart,
    workspaceDir: string,
    {
      accepts,
      signal,
    }: { accepts: readonly HarnessInputFileType[]; signal: AbortSignal },
  ): Promise<Result<HarnessInputFile[], string>> {
    const attachments = message.attachments ?? [];
    if (attachments.length === 0) {
      return Result.ok([]);
    }
    const copied = await copyAttachments(attachments, workspaceDir, {
      signal,
    });
    if (Result.isError(copied)) {
      this.options.log(
        `a completion's attachment failed: ${copied.error.message}`,
      );
      return Result.err(
        "An attached file could not be copied to this computer.",
      );
    }
    // Every file is the model's input: the request names each one.
    const input = await readInputFiles({
      attachments,
      workspaceDir,
      request: {
        role: "user",
        content: attachments.map(({ path: named }) => named).join("\n"),
      },
      accepts,
    });
    if (input.skipped.length > 0 || input.files.length !== attachments.length) {
      for (const reason of input.skipped) {
        this.options.log(`a completion's file is not model input: ${reason}`);
      }
      return Result.err("An attached file cannot be handed to the model.");
    }
    return Result.ok(input.files);
  }

  /**
   * Run a completion in a folder made for it and removed after: its events
   * stream as a run's do and it ends with one `run.finished`. Nothing may be
   * asked in a completion, so a question it raises anyway is refused, and
   * the turn's process is never kept.
   */
  private async executeCompletion(
    message: SidecarCompletionStart,
    config: Config,
    run: HeldRun,
  ) {
    const { runId } = message;
    const outcome: RunEnd = {
      value: "failed",
      sessionId: null,
      boundary: null,
      lost: null,
    };
    const delivery = { broken: false };
    const send = (runMessage: SidecarHostOutput) => {
      if (!delivery.broken && !this.options.send(runMessage)) {
        delivery.broken = true;
        this.options.log(
          `a completion's ${runMessage.type} message could not be written; stopping it`,
        );
        this.stop(run, RUN_STOP.interrupt);
      }
      return !delivery.broken;
    };
    const made = await Result.tryPromise(
      async () => await mkdtemp(path.join(tmpdir(), "stella-completion-")),
    );
    let opened: Result<HarnessTurn, HarnessFailure>;
    if (Result.isError(made)) {
      this.options.log("a completion's folder could not be made");
      opened = Result.err({
        type: "harness_exited",
        message: "The completion's folder could not be made on this computer.",
        exitCode: null,
        signal: null,
      });
    } else if (isStopped(run)) {
      opened = Result.err({
        type: "harness_exited",
        message: "The run was stopped before it started.",
        exitCode: null,
        signal: null,
      });
    } else {
      opened = await this.openCompletion(message, config, made.value, run);
    }
    const workspaceDir = Result.isOk(made) ? made.value : "";
    let events: AsyncIterable<HarnessEvent>;
    if (Result.isOk(opened)) {
      run.turn = opened.value;
      if (run.stop !== RUN_STOP.none) {
        this.detached(opened.value.interrupt(), "sidecar.interrupt");
      }
      events = opened.value.events;
    } else if (run.stop !== RUN_STOP.none) {
      events = stoppedBeforeStart();
    } else {
      events = failedBeforeStart(opened.error);
    }
    const turn = run.turn;
    const detached = this.detached.bind(this);
    /**
     * The turn's events, with its end recorded. A question is answered with
     * a refusal; one that needs words, not a decision, stops the turn.
     *
     * @yields Each event of the turn.
     */
    async function* relayed(
      source: AsyncIterable<HarnessEvent>,
    ): AsyncGenerator<HarnessEvent> {
      for await (const event of source) {
        switch (event.type) {
          case "approval.requested":
            if (turn !== null) {
              detached(
                turn.respond({
                  type: "approval",
                  requestId: event.request.requestId,
                  decision: "deny",
                }),
                "sidecar.completion.deny",
              );
            }
            break;
          case "question.requested":
            if (turn !== null) {
              detached(turn.interrupt(), "sidecar.completion.question");
            }
            break;
          case "turn.completed":
            outcome.value = "completed";
            yield event;
            break;
          case "turn.interrupted":
            outcome.value =
              run.stop === RUN_STOP.cancel ? "cancelled" : "interrupted";
            yield event;
            break;
          case "turn.failed":
            outcome.value = HARNESS_FAILURE_OUTCOME[event.failure.type];
            yield event;
            break;
          case "session.started":
          case "interaction.resolved":
          case "tool.completed":
          case "text.delta":
          case "text.completed":
          case "reasoning.completed":
          case "tool.started":
          case "notice":
          case "input.settled":
          case "model.rerouted":
            yield event;
            break;
          default:
            event satisfies never;
            panic("Unhandled harness event");
        }
      }
    }
    const chunks = harnessEventsToChunks(relayed(events), {
      harness: message.harness,
      model: message.model,
      runId,
      threadId: runId,
      workspaceDir,
      generateId: () => crypto.randomUUID(),
      now: () => Temporal.Now.instant().epochMilliseconds,
    });
    const coalescer = createChunkCoalescer({
      emit: (chunk) => {
        send({ type: "run.event", runId, chunk: { ...chunk } });
      },
      schedule: scheduleTimeout,
    });
    for await (const chunk of chunks) {
      coalescer.push(chunk);
    }
    coalescer.flush();
    // Nothing of a completion is kept for a later turn.
    const kept = (await run.turn?.release()) ?? null;
    if (kept !== null) {
      await kept.end();
    }
    if (Result.isOk(made)) {
      await rm(made.value, { recursive: true, force: true });
    }
    // A completion keeps no session: its finish names none.
    const finished = runFinishedMessage(
      runId,
      { ...outcome, sessionId: null, boundary: null, lost: null },
      delivery.broken,
    );
    this.options.send(finished);
  }

  private start(message: SidecarRunStart, config: Config) {
    if (this.runs.has(message.runId)) {
      this.reject("duplicate_run", message.type, message.runId);
      return;
    }
    const run: HeldRun = {
      workspaceDir: path.resolve(message.workspaceDir),
      turn: null,
      heldInputs: [],
      // A run that starts while the host stops is cancelled like the held ones.
      stop: this.stopping ? RUN_STOP.cancel : RUN_STOP.none,
      stopCopying: new AbortController(),
      requests: new Map(),
      answered: new Map(),
      outputs: null,
      outputSharing: new AbortController(),
      checkpoint: null,
      approvals: createActionApprovals(),
      siteGrants: new Set(message.policy.browserSiteGrants),
      memberSiteGrants: new Set(message.policy.browserSiteGrants),
      siteGrantsRevision: null,
      browserStop: new AbortController(),
      live: null,
      launch: null,
    };
    // Taken now, so no other start or restore finds it: the run continues
    // in it or ends it before its own harness starts.
    const kept = this.live.get(run.workspaceDir);
    if (kept !== undefined) {
      this.forgetLive(kept);
      this.reportTasks(kept.runId, 0);
      run.live = kept;
    }
    this.runs.set(message.runId, run);
    this.track(
      this.execute(message, config, run).finally(() => {
        run.stopCopying.abort();
        config.proxy.unregister(message.runId);
        this.options.browser?.unregister(message.runId);
        this.runs.delete(message.runId);
      }),
    );
  }

  /**
   * Put a run's folder back as its checkpoint saved it, unless a run uses the
   * folder or a restore to another run's checkpoint does. Both are checked
   * and the folder claimed before the first await, so a `run.start` handled
   * after this one finds the folder taken. The same restore asked again while
   * it runs, as after the desktop's connection dropped, is answered when that
   * one ends; asked after, the run is already undone and answers `restored`.
   * Tracked: the holder does not exit halfway through.
   */
  private async restoreFolder(message: SidecarFolderRestore) {
    const workspaceDir = path.resolve(message.workspaceDir);
    const answer = (outcome: SidecarRestoreOutcome) => {
      this.options.log(`a folder restore ended: ${outcome}`);
      this.options.send({
        type: "folder.restored",
        requestId: message.requestId,
        outcome,
      });
    };
    const going = this.restoring.get(workspaceDir);
    if (going?.runId === message.runId) {
      answer(await going.ended);
      return;
    }
    const busy =
      this.stopping ||
      going !== undefined ||
      [...this.runs.values()].some((run) => run.workspaceDir === workspaceDir);
    if (busy) {
      answer("folder_busy");
      return;
    }
    const ended = (async () => {
      // Undoing the turn ends the work it left running in the folder.
      const kept = this.live.get(workspaceDir);
      if (kept !== undefined) {
        await this.endLive(kept);
      }
      const restored = await restoreCheckpoint({
        workspaceDir,
        runId: message.runId,
        log: this.options.log,
      });
      if (restored.detail !== null) {
        this.options.log(`a folder restore: ${restored.detail}`);
      }
      return restored.outcome;
    })();
    this.restoring.set(workspaceDir, { runId: message.runId, ended });
    try {
      answer(await ended);
    } finally {
      this.restoring.delete(workspaceDir);
    }
  }

  /**
   * Count how many files in the run's folder differ from its checkpoint.
   * Count only: no file names, paths, or sizes are returned or logged.
   */
  private async diffFolder(message: SidecarFolderDiff) {
    const workspaceDir = path.resolve(message.workspaceDir);
    const busy =
      this.stopping ||
      this.restoring.has(workspaceDir) ||
      [...this.runs.values()].some((run) => run.workspaceDir === workspaceDir);
    if (busy) {
      this.options.send({
        type: "folder.diffed",
        requestId: message.requestId,
        outcome: "folder_busy",
      });
      return;
    }
    const diffed = await diffCheckpoint({
      workspaceDir,
      runId: message.runId,
      log: this.options.log,
    });
    if (diffed.outcome === "ok") {
      this.options.send({
        type: "folder.diffed",
        requestId: message.requestId,
        outcome: "ok",
        changedFileCount: diffed.changedFileCount,
      });
      return;
    }
    if (diffed.detail !== null) {
      this.options.log(`a folder diff: ${diffed.detail}`);
    }
    this.options.send({
      type: "folder.diffed",
      requestId: message.requestId,
      outcome: diffed.outcome,
    });
  }

  /**
   * Keep the process a completed turn left work running in, for the chat's
   * next turn; registered before the run's `run.finished`, so that turn's
   * start finds it. A launch a later turn cannot continue (one whose process
   * holds a credential grant only for this run), a stopping host or an
   * endpoint that cannot be parked ends it instead.
   */
  private async keepLive({
    message,
    config,
    run,
    session,
  }: {
    message: SidecarRunStart;
    config: Config;
    run: HeldRun;
    session: HarnessLiveSession;
  }) {
    const endpoint =
      this.stopping ||
      run.launch === null ||
      message.launch.processGrant ||
      this.live.has(run.workspaceDir) ||
      // Its work ended meanwhile, and the session with it.
      session.status === "ended"
        ? null
        : config.proxy.park(message.runId);
    if (endpoint === null) {
      await session.end();
      return;
    }
    const workspaceDir = run.workspaceDir;
    const entry: LiveFolder = {
      session,
      launch: run.launch ?? panic("A kept process without its launch"),
      workspaceDir,
      runId: message.runId,
      endpoint,
      browserEndpoint: this.options.browser?.park(message.runId) ?? null,
      proxy: config.proxy,
      idle: setTimeout(() => {
        this.options.log("ended a chat's background work at the idle limit");
        this.track(this.endLive(entry));
      }, this.options.liveSessionIdleMs ?? LIVE_SESSION_IDLE_MS),
    };
    this.live.set(workspaceDir, entry);
    this.options.log("kept a harness process for its background work");
    let told: number | null = null;
    // A process held for an unread result alone reported its 0 already.
    const tell = (count: number) => {
      if (count !== told) {
        told = count;
        this.reportTasks(entry.runId, count);
      }
    };
    const forgetEnded = () => {
      if (this.live.get(workspaceDir) !== entry) {
        return;
      }
      this.forgetLive(entry);
      tell(0);
      this.dropEndpoints(entry);
      this.track(this.reportLateLoss(entry));
    };
    session.watch((count) => {
      if (session.status === "ended") {
        // The work ended, and the session with it; reported as 0.
        forgetEnded();
        return;
      }
      if (this.live.get(workspaceDir) === entry) {
        tell(count);
      }
    });
    // A session that held only a result had no count left to change.
    this.detached(session.ended.then(forgetEnded), "sidecar.live.ended");
    tell(session.backgroundTasks);
  }

  /** Take a kept process out of the folder's keeping. */
  private forgetLive(entry: LiveFolder) {
    clearTimeout(entry.idle);
    if (this.live.get(entry.workspaceDir) === entry) {
      this.live.delete(entry.workspaceDir);
    }
  }

  /**
   * End what a finished run left running in the background, as the member
   * asked. Named by the run, never by its folder: a process a later run took
   * meanwhile is that run's.
   */
  private stopBackground(runId: string) {
    if (this.endingTasks.has(runId)) {
      return;
    }
    const entry = [...this.live.values()].find((kept) => kept.runId === runId);
    if (entry === undefined) {
      // It ended meanwhile, or the chat's next run took it.
      this.reportTasks(runId, 0);
      return;
    }
    this.options.log("ending a chat's background work as asked");
    this.track(this.endLive(entry));
  }

  /** A kept process is gone: the endpoints it was configured with go too. */
  private dropEndpoints(entry: LiveFolder) {
    entry.proxy.drop(entry.endpoint);
    if (entry.browserEndpoint !== null) {
      this.options.browser?.drop(entry.browserEndpoint);
    }
  }

  /**
   * End a kept process and the work it holds. Until it is gone, a run in its
   * folder waits (`open`), so no new harness writes there beside it, and its
   * work still counts: 0 is what tells the member that it stopped.
   */
  private async endLive(entry: LiveFolder) {
    if (this.live.get(entry.workspaceDir) === entry) {
      this.endingTasks.set(entry.runId, entry.session.backgroundTasks);
    }
    this.forgetLive(entry);
    const ending = (async () => {
      await entry.session.end();
      if (this.endingTasks.delete(entry.runId)) {
        this.reportTasks(entry.runId, 0);
      }
      this.dropEndpoints(entry);
      await this.reportLateLoss(entry);
    })();
    this.endingLive.set(entry.workspaceDir, ending);
    try {
      await ending;
    } finally {
      if (this.endingLive.get(entry.workspaceDir) === ending) {
        this.endingLive.delete(entry.workspaceDir);
      }
    }
  }

  /**
   * A kept process that ended outside a turn may have said, as it exited,
   * that it could not save its session. Its run already finished, so the
   * loss goes to the desktop on its own, which keeps it for the API: a later
   * turn on any holder then starts fresh rather than resume what the
   * harness kept on disk.
   */
  private async reportLateLoss(entry: LiveFolder) {
    await entry.session.ended;
    const reason = entry.session.sessionLost();
    if (reason === null) {
      return;
    }
    this.options.log("a kept harness process could not save its session");
    this.lateLosses.delete(entry.runId);
    this.lateLosses.set(entry.runId, reason);
    for (const runId of this.lateLosses.keys()) {
      if (this.lateLosses.size <= MAX_LATE_LOSSES) {
        break;
      }
      this.lateLosses.delete(runId);
    }
    this.options.send({
      type: "run.session_lost",
      runId: entry.runId,
      reason,
    });
  }

  private reportTasks(runId: string, count: number) {
    this.options.send({
      type: "background.tasks",
      runId,
      count: Math.min(count, SIDECAR_MAX_BACKGROUND_TASKS),
    });
  }

  private stop(run: HeldRun, reason: RunStop) {
    run.stop =
      run.stop === RUN_STOP.cancel || reason === RUN_STOP.cancel
        ? RUN_STOP.cancel
        : RUN_STOP.interrupt;
    run.stopCopying.abort();
    run.outputSharing.abort();
    run.approvals.declineAll();
    run.browserStop.abort();
    if (run.turn !== null) {
      this.detached(run.turn.interrupt(), "sidecar.interrupt");
    }
  }

  /**
   * Hand a steering message to the run's turn, or hold it until the turn
   * opens. The turn reports what became of it on the run's stream; a turn
   * that already ended reports nothing, and the run's finish follows.
   */
  private steer(run: HeldRun, message: SidecarRunInput) {
    const input = { inputId: message.inputId, text: message.message.content };
    if (run.turn === null) {
      run.heldInputs.push(input);
      return;
    }
    this.handInput(run.turn, input);
  }

  private handInput(turn: HarnessTurn, input: HarnessSteerInput) {
    const hand = async () => {
      const steered = await turn.steer(input);
      if (Result.isError(steered)) {
        this.options.log(
          `a steer reached an ended turn: ${steered.error.reason}`,
        );
      }
    };
    this.detached(hand(), "sidecar.steer");
  }

  /**
   * Hand an approval decision or question answers to the harness. The answer
   * itself is never logged: it may hold a secret the question asked for.
   */
  private respond(
    run: HeldRun,
    requestId: string,
    response: (nativeId: string) => HarnessInteractionResponse,
    decision: ApprovalDecision | null = null,
  ) {
    const native = run.requests.get(requestId);
    if (native === undefined || run.turn === null) {
      this.options.log("a response named a request the run does not hold");
      return;
    }
    const turn = run.turn;
    // Marked before the harness hears it: the harness may close the
    // request the moment it takes the answer. An earlier answer's mark
    // stands; a repeat never rewrites the decision that reached it.
    const marks = !run.answered.has(requestId);
    if (marks) {
      run.answered.set(requestId, decision);
    }
    const answer = async () => {
      const answered = await turn.respond(response(native));
      if (Result.isError(answered)) {
        this.options.log(
          `the harness refused a response: ${answered.error.reason}`,
        );
        // Refused: the request closes as the harness says, not answered.
        if (marks) {
          run.answered.delete(requestId);
        }
      }
    };
    this.detached(answer(), "sidecar.respond");
  }

  /** Open the turn, or the reason it could not open as a failure event. */
  private async open(
    message: SidecarRunStart,
    config: Config,
    run: HeldRun,
  ): Promise<Result<HarnessTurn, HarnessFailure>> {
    if (this.restoring.has(run.workspaceDir)) {
      this.options.log("refused a run whose folder is being restored");
      return Result.err({
        type: "harness_exited",
        message: "The chat's folder is being restored on this computer.",
        exitCode: null,
        signal: null,
      });
    }
    // The wire checks each message's role only, as the runner socket does;
    // the turn reads more, so the rest is checked before anything starts.
    const transcript = v.safeParse(harnessTranscriptSchema, message.messages);
    if (!transcript.success) {
      this.options.log("refused a run whose transcript cannot be read");
      return Result.err({
        type: "protocol_violation",
        message: "The run's transcript has a message stella cannot read.",
      });
    }
    // A kept process of this folder still ending (another origin's, the idle
    // limit's) goes first: no new harness writes there beside it.
    await this.endingLive.get(run.workspaceDir);
    const declared = await readSkillFolderNetworkHosts(message.skillFolders);
    for (const skill of declared.unreadable) {
      this.options.log(
        `a skill's network hosts could not be read and add none: ${skill}`,
      );
    }
    run.launch = launchKey(message, declared.hosts);
    const live = run.live;
    if (
      live !== null &&
      !(
        live.session.harness === message.harness &&
        live.launch === run.launch &&
        live.session.sessionId === resumedSessionOf(message) &&
        live.proxy === config.proxy
      )
    ) {
      // Another session or launch: the work the kept process holds is not
      // this turn's to see, so it ends before this turn's harness starts.
      run.live = null;
      this.options.log("ended a chat's kept harness process for a new launch");
      await this.endLive(live);
    }
    const endpoint = {
      runId: message.runId,
      serverName: message.mcp.serverName,
      upstreamUrl: message.mcp.url,
      token: message.mcp.token,
      expiresAt: message.mcp.expiresAt,
      documents: createDocumentCopies({
        apiOrigin: config.apiOrigin,
        runId: message.runId,
        token: () => config.proxy.tokenOf(message.runId),
        ended: run.stopCopying.signal,
        root: documentCopiesRoot(message),
        workspaceDir: message.workspaceDir,
      }),
    };
    const binding =
      run.live === null
        ? config.proxy.register(endpoint)
        : config.proxy.adopt(run.live.endpoint, endpoint);
    if (Result.isError(binding)) {
      this.options.log(`refused a run's MCP endpoint: ${binding.error.reason}`);
      return Result.err({
        type: "protocol_violation",
        message: binding.error.message,
      });
    }
    const adapter = this.adapter(
      { ...message, clientVersion: config.appVersion },
      message.runId,
    );
    if (Result.isError(adapter)) {
      return Result.err({
        type: "harness_exited",
        message: adapter.error.message,
        exitCode: null,
        signal: null,
      });
    }
    const copied = await copyAttachments(
      message.attachments,
      message.workspaceDir,
      {
        signal: run.stopCopying.signal,
        stagingFolder: await stagingFolderOf({
          // Beside the chat's own folder, also for a run in a linked one.
          runsFolder: path.dirname(message.stepOutputDir),
          workspaceDir: message.workspaceDir,
        }),
      },
    );
    if (run.stop !== RUN_STOP.none) {
      // Stopped during the copy: no harness starts for a run nobody wants now.
      return Result.err({
        type: "harness_exited",
        message: "The run was stopped before it started.",
        exitCode: null,
        signal: null,
      });
    }
    if (Result.isError(copied)) {
      this.options.log(`a run's attachment failed: ${copied.error.message}`);
      return Result.err({
        type: "harness_exited",
        message: "An attached file could not be copied to this computer.",
        exitCode: null,
        signal: null,
      });
    }
    // After the copies and before the harness: the folder as the member left
    // it, attachments included, so the turn's changes can be undone.
    // A folder that keeps running out of time is spared the wait for a while.
    const capturedAt = Temporal.Now.instant().epochMilliseconds;
    run.checkpoint = this.slowFolders.skips(run.workspaceDir, capturedAt)
      ? SKIPPED_CAPTURE
      : await captureCheckpoint({
          workspaceDir: run.workspaceDir,
          runId: message.runId,
          memberFiles: copied.value,
          protectedPaths: [
            message.configDir,
            message.cacheDir,
            message.stepOutputDir,
            ...message.skillFolders.map((folder) => folder.path),
          ],
          signal: run.stopCopying.signal,
          log: this.options.log,
        });
    if (run.checkpoint !== SKIPPED_CAPTURE) {
      this.slowFolders.record(run.workspaceDir, run.checkpoint, capturedAt);
    }
    if (run.checkpoint.status === "unavailable") {
      this.options.log(
        `a run's folder was not saved: ${run.checkpoint.reason}`,
      );
    }
    // The capture can take a while: a stop during it ends the run here.
    if (isStopped(run)) {
      return Result.err({
        type: "harness_exited",
        message: "The run was stopped before it started.",
        exitCode: null,
        signal: null,
      });
    }
    // Read after the copies and before the harness: what is there now was not
    // written by this turn.
    run.outputs = await snapshotOutputs(message.workspaceDir);
    // From the copies just made: a file is never fetched twice.
    const input = await readInputFiles({
      attachments: message.attachments,
      workspaceDir: message.workspaceDir,
      request: transcript.output.at(-1),
      accepts: adapter.value.inputFileTypes,
    });
    for (const reason of input.skipped) {
      this.options.log(`an attached file stays a path only: ${reason}`);
    }
    // A stop during the reads above ends the run here, before any harness
    // turn; a kept process stays on the run for `execute` to end.
    if (isStopped(run)) {
      return Result.err({
        type: "harness_exited",
        message: "The run was stopped before it started.",
        exitCode: null,
        signal: null,
      });
    }
    // From here the adapter owns the kept process: it continues the turn in
    // it, or ends it.
    const taken = run.live;
    run.live = null;
    const browser = this.browserFor(message, run, taken, config);
    const started = await adapter.value.startTurn({
      runId: message.runId,
      threadId: message.threadId,
      workspaceDir: message.workspaceDir,
      cacheDir: message.cacheDir,
      unreadablePaths: message.unreadablePaths,
      skillFolders: message.skillFolders,
      networkHosts: declared.hosts,
      toolPath: message.toolPath,
      model: message.model,
      reasoningEffort: message.reasoningEffort,
      instructions: withLocalBrowserInstructions(
        withDocumentCopiesInstructions(message.instructions),
        {
          hasBrowser: browser !== null,
          readOnlyHost: this.options.browser?.readOnlyHost === true,
        },
      ),
      policy: {
        ...runNetworkOf(message.policy),
        fs: message.policy.fs,
        approvals: message.policy.approvals,
        ...(message.policy.agentPermissions === undefined
          ? {}
          : { agentPermissions: message.policy.agentPermissions }),
      },
      mcp: binding.value,
      stellaTools: async () => await listStellaTools(binding.value),
      browser,
      transcript: transcript.output,
      inputFiles: input.files,
      continuation: continuationOf(message, taken),
    });
    return Result.isOk(started)
      ? Result.ok(started.value)
      : Result.err(START_FAILURE[started.error.reason](started.error.message));
  }

  /**
   * The run's browser tools: the kept process's endpoint when the turn
   * continues in one (the process is configured with it), else a new one.
   */
  private browserFor(
    message: SidecarRunStart,
    run: HeldRun,
    taken: LiveFolder | null,
    /**
     * The account the run started for: its browser stays that account's,
     * and what it downloads is filed with that account's stella.
     */
    { apiOrigin, proxy }: Pick<Config, "apiOrigin" | "proxy">,
  ) {
    const browser = this.options.browser;
    // The member's browser reaches any website, which a network the
    // organization limits does not: such a run has no browser tools.
    if (browser === null || message.policy.network !== "open") {
      return null;
    }
    const { runId } = message;
    const browserRun = {
      accountOrigin: apiOrigin,
      runId,
      threadId: message.threadId,
      approvals: message.policy.approvals,
      siteGrants: run.siteGrants,
      approve: run.approvals.request,
      stopped: run.browserStop.signal,
      workspaceDir: message.workspaceDir,
      // Plan changes nothing outside the run's folder: no download is filed.
      fileDownload:
        message.policy.approvals === "plan"
          ? keepLocalInPlan
          : browserDownloadFiler({
              apiOrigin,
              runId,
              stopped: run.browserStop.signal,
              token: () => proxy.tokenOf(runId),
              workspaceDir: message.workspaceDir,
            }),
    };
    if (taken === null) {
      return browser.register(browserRun);
    }
    return taken.browserEndpoint === null
      ? null
      : browser.adopt(taken.browserEndpoint, browserRun);
  }

  private async execute(
    message: SidecarRunStart,
    config: Config,
    run: HeldRun,
  ) {
    const opened = await this.open(message, config, run);
    // A run that ended before its harness started does not continue in the
    // folder's kept process, so that process ends: a stop ends everything.
    const untaken = run.live;
    if (untaken !== null) {
      run.live = null;
      await this.endLive(untaken);
    }
    const outcome: RunEnd = {
      value: "failed",
      sessionId: null,
      boundary: null,
      lost: null,
    };
    const runId = message.runId;
    /**
     * Set once one of the run's messages could not be written. The desktop
     * would miss part of the run, so the run stops, writes nothing more and
     * finishes `failed`.
     */
    const delivery = { broken: false };
    const send = (runMessage: SidecarHostOutput) => {
      if (!delivery.broken && !this.options.send(runMessage)) {
        delivery.broken = true;
        this.options.log(
          `a run's ${runMessage.type} message could not be written; stopping the run`,
        );
        this.stop(run, RUN_STOP.interrupt);
      }
      return !delivery.broken;
    };
    const relabel = (nativeId: string) => {
      const requestId = crypto.randomUUID();
      run.requests.set(requestId, nativeId);
      return requestId;
    };

    /**
     * Hand the member what the turn wrote to its `outputs/` folder, reported
     * ahead of the finish that ends the chat turn. A failure stays with the
     * files it concerns: the run has done its work whatever happens here.
     */
    const shareRunOutputs = async () => {
      if (run.outputs === null) {
        return;
      }
      const reports = shareOutputs({
        workspaceDir: message.workspaceDir,
        before: run.outputs,
        onIncomplete: (phase, reason) => {
          this.options.log(`output scan incomplete (${phase}): ${reason}`);
        },
        upload: runOutputUploader({
          apiOrigin: config.apiOrigin,
          runId,
          token: () => config.proxy.tokenOf(runId),
        }),
        signal: run.outputSharing.signal,
      });
      const shared = await Result.tryPromise(async () => {
        for await (const report of reports) {
          const timestamp = Temporal.Now.instant().epochMilliseconds;
          send({
            type: "run.event",
            runId,
            chunk: { ...outputReportChunk(report, timestamp) },
          });
        }
      });
      if (Result.isError(shared)) {
        this.options.log("sharing a run's output files stopped early");
      }
    };

    const { options } = this;
    const steps = openRunSteps({
      config,
      message,
      runId,
      log: options.log,
      send,
    });
    /**
     * The adapter's events with harness request ids replaced by runner UUIDs.
     * An approval request is announced after the chunks of its event: the
     * mapper asks for the next event only once those are written.
     *
     * @yields Each adapter event, relabelled where it names a request.
     */
    async function* relayed(
      events: AsyncIterable<HarnessEvent>,
    ): AsyncGenerator<HarnessEvent> {
      for await (const event of events) {
        switch (event.type) {
          case "session.started":
            outcome.sessionId = event.sessionId;
            yield event;
            break;
          case "approval.requested": {
            const requestId = relabel(event.request.requestId);
            yield { ...event, request: { ...event.request, requestId } };
            send({
              type: "run.approval_request",
              runId,
              requestId,
              kind: event.request.kind,
              summary: approvalMessage(event.request),
            });
            break;
          }
          case "question.requested": {
            const requestId = relabel(event.request.requestId);
            yield { ...event, request: { ...event.request, requestId } };
            break;
          }
          case "interaction.resolved":
            yield resolvedInteraction(run, event);
            break;
          case "turn.completed":
            outcome.value = "completed";
            outcome.boundary = event.boundary;
            // A stop ends the wait: a stopped run does not wait to send.
            await steps.end("completed", run.outputSharing.signal);
            await shareRunOutputs();
            yield event;
            break;
          case "turn.interrupted":
            outcome.value =
              run.stop === RUN_STOP.cancel ? "cancelled" : "interrupted";
            await steps.end("stopped");
            yield event;
            break;
          case "turn.failed":
            outcome.value = HARNESS_FAILURE_OUTCOME[event.failure.type];
            await steps.end("stopped");
            yield event;
            break;
          case "tool.completed":
            await steps.keep(event.toolCall.id, event.result.localOutput);
            yield event;
            break;
          case "text.delta":
          case "text.completed":
          case "reasoning.completed":
          case "tool.started":
          case "notice":
          case "input.settled":
          case "model.rerouted":
            yield event;
            break;
          default:
            event satisfies never;
            panic("Unhandled harness event");
        }
      }
    }

    let events: AsyncIterable<HarnessEvent>;
    if (Result.isOk(opened)) {
      run.turn = opened.value;
      if (run.stop !== RUN_STOP.none) {
        this.detached(opened.value.interrupt(), "sidecar.interrupt");
      }
      for (const input of run.heldInputs.splice(0)) {
        this.handInput(opened.value, input);
      }
      events = run.approvals.withEvents(opened.value.events);
    } else if (run.stop !== RUN_STOP.none) {
      events = stoppedBeforeStart();
    } else {
      events = failedBeforeStart(opened.error);
    }
    const chunks = harnessEventsToChunks(relayed(events), {
      harness: message.harness,
      model: message.model,
      runId,
      threadId: message.threadId,
      workspaceDir: message.workspaceDir,
      generateId: () => crypto.randomUUID(),
      now: () => Temporal.Now.instant().epochMilliseconds,
    });
    // Streamed deltas merge before they are sent: each run event is one
    // stored message, and a run may store only so many.
    const coalescer = createChunkCoalescer({
      emit: (chunk) => {
        // A plain copy: TanStack declares chunks as interfaces, which carry
        // no index signature.
        send({ type: "run.event", runId, chunk: { ...chunk } });
      },
      schedule: scheduleTimeout,
    });
    for await (const chunk of chunks) {
      coalescer.push(chunk);
      // Once, right after the run's start: whether its changes can be undone.
      if (chunk.type === EventType.RUN_STARTED && run.checkpoint !== null) {
        coalescer.push(
          checkpointChunk(
            run.checkpoint,
            Temporal.Now.instant().epochMilliseconds,
          ),
        );
        run.checkpoint = null;
      }
    }
    coalescer.flush();
    await steps.close();
    const kept = (await run.turn?.release()) ?? null;
    if (kept !== null && (delivery.broken || isStopped(run))) {
      // The run fails, or was stopped after its turn completed (while its
      // files were shared, say): nothing it started stays behind.
      await kept.end();
    } else if (kept !== null) {
      await this.keepLive({ message, config, run, session: kept });
    }
    // Read once the process is released, or ended when it is not kept: a
    // harness may say it lost the session only as its process exits. A
    // process kept for its background work says so later
    // (`reportLateLoss`).
    outcome.lost = run.turn?.sessionLost() ?? null;
    const finished = runFinishedMessage(runId, outcome, delivery.broken);
    // Every accepted run ends with one `run.finished`: a native session id
    // the contract cannot carry fails the run instead of losing its end.
    if (!this.options.send(finished)) {
      this.options.send({
        ...finished,
        outcome: "failed",
        harnessSessionId: null,
        harnessBoundary: null,
      });
    }
  }
}
