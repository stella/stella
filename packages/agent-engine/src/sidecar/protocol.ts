import { EventType } from "@tanstack/ai";
import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_HARNESSES } from "@stll/api-contract/agent-harness";
import { browserSiteGrantOriginsSchema } from "@stll/api-contract/browser-site-grants";
import { runAgentPermissionsSchema } from "@stll/api-contract/chat-agent-permission-subject";
import { CHAT_LOCAL_RUN_TOOL_LIMITS } from "@stll/api-contract/chat-local-run-tool";
import {
  desktopDictationCleanupRequestSchema,
  desktopDictationCleanupResponseSchema,
} from "@stll/api-contract/desktop-dictation-cleanup";
import { desktopVersionSchema } from "@stll/api-contract/desktop-presence";
import {
  DESKTOP_RUNNER_APPROVAL_DECISIONS,
  DESKTOP_RUNNER_APPROVAL_KINDS,
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_FOLDER_DIFF_OUTCOMES,
  DESKTOP_RUNNER_HARNESS_CAPABILITIES,
  DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH,
  DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH,
  DESKTOP_RUNNER_MODEL_INPUT_LIMITS,
  DESKTOP_RUNNER_REASONING_EFFORTS,
  DESKTOP_RUNNER_RUN_OUTCOMES,
  DESKTOP_RUNNER_RUN_SANDBOX,
  DESKTOP_RUNNER_SESSION_LOSS_REASONS,
  desktopRunnerAttachmentSchema,
  desktopRunnerChatNetworkCheck,
  desktopRunnerChatNetworkEntries,
  desktopRunnerQuestionAnswersSchema,
  harnessBoundarySchema,
  MAX_RUN_ATTACHMENTS,
} from "@stll/api-contract/desktop-runner";

/**
 * Wire contract between the desktop app and its harness sidecar, the holder
 * process that keeps runs going while the app is closed: one JSON object per
 * line in each direction over the holder's local socket (a Unix socket, or a
 * named pipe on Windows). The holder writes its own log to a file, never to
 * the socket.
 *
 * Rules:
 * - The host sends `hello` first, carrying the secret the holder wrote next
 *   to its socket. A first line that is not a `hello` with that secret is
 *   closed without a reply. Both sides name `SIDECAR_PROTOCOL`; a mismatch is
 *   answered with `rejected` and closes the connection. Host and sidecar ship
 *   in one bundle, so there is no range.
 * - One host at a time: an authenticated connection replaces the previous
 *   one, which is closed. Closing a connection never stops a run.
 * - Every per-run message carries `seq`, numbered from 1 per run by the
 *   holder. The holder keeps each until the host acknowledges it (`ack`,
 *   cumulative) and sends the ones after the host's resume point again, in
 *   order, when the host resumes the run (`hello.resume` or `resume`). Only
 *   runs the connection started or resumed stream to it. `seq` is the
 *   holder's own position: the desktop numbers what it relays upstream
 *   itself and acks a holder position once its own journal holds it.
 * - A harness process the desktop must authorize (`launch.processGrant`)
 *   is reported in `harness.process` before it is asked anything, and is
 *   used only after `harness.process_granted`. The report is sent again
 *   whenever a connection resumes a run whose process still runs.
 * - Unknown fields are ignored (objects strip them), except in `run.start`
 *   and `completion.start`:
 *   its fields set what a run may read, write and reach, so one this holder
 *   does not know is refused rather than dropped, and the run never starts
 *   with fewer limits than the desktop sent. Unknown message types and
 *   closed values are rejected; the sidecar answers each rejected line with a
 *   `rejected` message naming why.
 * - Run ids, approval request ids, decisions, outcomes and policies use the
 *   desktop runner protocol's vocabulary, so the host relays them unchanged.
 * - `folder.restore` puts a run's folder back as its checkpoint saved it
 *   (`checkpoints.ts`) and is answered by one `folder.restored`. It is not a
 *   run message: it is not numbered and goes to the current connection only.
 * - `background.tasks` says how many tasks the harness process a finished
 *   run's completed turn kept runs in the background, while the chat waits
 *   for its next turn: on every change, 0 once they end or the next turn
 *   takes the process, and again to each new connection. Not numbered; the
 *   latest count per run is what holds.
 * - `background.stop` ends the harness process a finished run's completed
 *   turn kept, and all the work in it. Its answer is the run's next
 *   `background.tasks` of 0, sent once the process is gone, or at once when
 *   none is kept for the run. Asking again while it ends changes nothing.
 * - `run.session_lost` says that the harness process a finished run's
 *   completed turn kept could not save that run's session, which it said
 *   only as it exited, after the run's `run.finished`. Not numbered; the
 *   desktop keeps it for the runner, which holds the run's session lost.
 *
 * `protocol.fixtures.json` holds valid and rejected examples of every message;
 * the desktop's serde types round-trip the same file.
 */
export const SIDECAR_PROTOCOL = 13;

/** How a run's turn continues the chat's native session (`run.start`). */
export const SIDECAR_RUN_SESSION = {
  fresh: "fresh",
  resume: "resume",
  fork: "fork",
  lost: "lost",
} as const;

const sessionLossReasonSchema = v.picklist(DESKTOP_RUNNER_SESSION_LOSS_REASONS);

const harnessSessionIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(256),
);

/** Most background tasks one count reports; a larger count is capped. */
export const SIDECAR_MAX_BACKGROUND_TASKS = 1000;

/**
 * Largest line either side writes or accepts, in UTF-8 bytes. A `run.start`
 * carries a whole runner frame's transcript plus local paths.
 */
export const SIDECAR_MAX_LINE_BYTES = 8 * 1024 * 1024;

export const SIDECAR_HOST_MESSAGE = {
  hello: "hello",
  harnessProbe: "harness.probe",
  runStart: "run.start",
  completionStart: "completion.start",
  runInput: "run.input",
  runApproval: "run.approval",
  runAnswer: "run.answer",
  runSiteGrants: "run.site_grants",
  runInterrupt: "run.interrupt",
  runCancel: "run.cancel",
  runToken: "run.token",
  ack: "ack",
  resume: "resume",
  harnessProcessGranted: "harness.process_granted",
  folderRestore: "folder.restore",
  folderDiff: "folder.diff",
  backgroundStop: "background.stop",
  dictationWarm: "dictation.warm",
  dictationCool: "dictation.cool",
  dictationCleanUp: "dictation.clean_up",
  dictationCancel: "dictation.cancel",
  drain: "drain",
  shutdown: "shutdown",
} as const;

export const SIDECAR_MESSAGE = {
  hello: "hello",
  harnessProbed: "harness.probed",
  harnessProcess: "harness.process",
  runEvent: "run.event",
  runApprovalRequest: "run.approval_request",
  runFinished: "run.finished",
  folderRestored: "folder.restored",
  folderDiffed: "folder.diffed",
  backgroundTasks: "background.tasks",
  runSessionLost: "run.session_lost",
  dictationCooled: "dictation.cooled",
  dictationCleaned: "dictation.cleaned",
  rejected: "rejected",
} as const;

/** Longest a warm Claude Code may wait for a dictation. */
const SIDECAR_MAX_DICTATION_IDLE_MS = 60 * 60_000;

/**
 * Why a dictation was not cleaned up on this computer. `not_ready`: no Claude
 * Code process waits warm. `answer_refused`: the answer failed the check every
 * cleanup passes.
 */
export const SIDECAR_DICTATION_FAILURES = [
  "not_ready",
  "needs_login",
  "usage_limit",
  "answer_refused",
  "failed",
] as const;
export type SidecarDictationFailure =
  (typeof SIDECAR_DICTATION_FAILURES)[number];

/** Why the sidecar refused a line from the host. */
export const SIDECAR_REJECTIONS = [
  "too_large",
  "not_json",
  "unknown_type",
  "invalid",
  "hello_repeated",
  "protocol_mismatch",
  "unknown_run",
  "duplicate_run",
  "draining",
  "at_capacity",
  "origin_mismatch",
] as const;
export type SidecarRejection = (typeof SIDECAR_REJECTIONS)[number];

/** Why a probe could not report the harness. */
export const SIDECAR_PROBE_FAILURES = [
  "harness_unavailable",
  "protocol_violation",
  "unsupported",
] as const;

/**
 * How a folder restore ended: done, no checkpoint for the run, a run using
 * the folder, or a failure that left the folder as it was before the
 * restore. `not_newest` (a newer checkpoint not undone yet) comes only from a
 * sidecar from before any kept checkpoint could be restored.
 */
export const SIDECAR_RESTORE_OUTCOMES = [
  "restored",
  "no_checkpoint",
  "not_newest",
  "folder_busy",
  "failed",
] as const;
export type SidecarRestoreOutcome = (typeof SIDECAR_RESTORE_OUTCOMES)[number];

/**
 * How a count-only folder diff ended: `ok` with the changed file count (count
 * only: no file names, paths, or sizes), no checkpoint for the run, a run
 * using the folder, or a failure comparing the folder.
 */
export const SIDECAR_DIFF_OUTCOMES = DESKTOP_RUNNER_FOLDER_DIFF_OUTCOMES;

/** Whether a holder takes new runs or only finishes the ones it holds. */
export const SIDECAR_HOLDER_MODES = ["serving", "draining"] as const;
export type SidecarHolderMode = (typeof SIDECAR_HOLDER_MODES)[number];

/**
 * Beside a run's folder, the sidecar keeps its checkpoints under the folder's
 * name with this suffix (`checkpoints.ts`); the desktop removes them with the
 * folder.
 */
export const SIDECAR_CHECKPOINT_STORE_SUFFIX = ".checkpoints";

/**
 * A file still arriving is written beside the run's folder under this prefix
 * and a UUID, and moved in once whole. The app removes one left by a sidecar
 * that ended meanwhile.
 */
export const SIDECAR_STAGED_FILE_PREFIX = ".incoming-";

/** Runs one `hello` may resume or list. */
export const SIDECAR_MAX_HELD_RUNS = 1000;

/** Hex characters of the secret a host presents in `hello`. */
const SIDECAR_SECRET_HEX_LENGTH = 64;

const MAX_MESSAGE_TYPE_LENGTH = 64;
const MAX_MODELS = 100;
const MAX_RUN_MESSAGES = 1000;
const MAX_RUN_SKILL_FOLDERS = 32;
const MAX_RUN_TOOL_DIRECTORIES = 8;
const MAX_RUN_UNREADABLE_PATHS = 64;
const MAX_LAUNCH_ENTRIES = 32;
/** Process ids are unsigned 32-bit on every platform the desktop runs on. */
const MAX_PID = 4_294_967_295;

const runIdSchema = v.pipe(v.string(), v.uuid());
const requestIdSchema = v.pipe(v.string(), v.uuid());
/** The account and organization a dictation belongs to, opaque here: a
 *  process started for one never cleans up for another. */
const dictationOwnerSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
);
const seqSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
/** A position in a run's messages; 0 is before the first. */
const positionSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const protocolSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const secretSchema = v.pipe(
  v.string(),
  v.regex(new RegExp(`^[0-9a-f]{${SIDECAR_SECRET_HEX_LENGTH}}$`, "u")),
);
const harnessSchema = v.picklist(AGENT_HARNESSES);
const absolutePathSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(4096),
  v.check(
    (value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value),
    "An absolute path",
  ),
);
const tokenSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(8192));
const instantSchema = v.pipe(v.string(), v.maxLength(32), v.isoTimestamp());
const modelIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const originSchema = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.url(),
  v.check((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === value
    );
  }, "An http(s) origin without a path"),
);

/** A TanStack `ModelMessage`; only its role is checked, as on the socket. */
const modelMessageSchema = v.looseObject({
  role: v.picklist(["user", "assistant", "tool"]),
});

/** A TanStack `StreamChunk`; only its type is checked, as on the socket. */
const EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(EventType));
const chunkSchema = v.looseObject({
  type: v.pipe(
    v.string(),
    v.check((type) => EVENT_TYPES.has(type), "A TanStack event type"),
  ),
});

const environmentNameSchema = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u),
);

/**
 * What the desktop adds to a harness process's launch beyond its managed
 * home, such as Codex on the user's ChatGPT plan. Values may name a private
 * channel and are never logged.
 */
const harnessLaunchSettingsSchema = v.pipe(
  v.object({
    /** Passed to Codex as `-c <override>`, in order; no other harness takes any. */
    configOverrides: v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(8192))),
      v.maxLength(MAX_LAUNCH_ENTRIES),
    ),
    /** Set in the harness's environment, over what the holder inherited. */
    environment: v.pipe(
      v.record(environmentNameSchema, v.pipe(v.string(), v.maxLength(8192))),
      v.check(
        (environment) => Object.keys(environment).length <= MAX_LAUNCH_ENTRIES,
        "At most 32 variables",
      ),
    ),
    /** Removed from the environment the harness inherits. */
    removedEnvironment: v.pipe(
      v.array(environmentNameSchema),
      v.maxLength(MAX_LAUNCH_ENTRIES),
    ),
    /**
     * The client name the harness introduces itself with, when a credential
     * was registered under one; `null` keeps the adapter's own.
     */
    clientName: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
    /**
     * The desktop authorizes the harness process before it is asked
     * anything: see `harness.process`.
     */
    processGrant: v.boolean(),
  }),
  v.check(
    (settings) =>
      !settings.removedEnvironment.some((name) =>
        Object.hasOwn(settings.environment, name),
      ),
    "A variable is either set or removed",
  ),
);
export type SidecarHarnessLaunchSettings = v.InferOutput<
  typeof harnessLaunchSettingsSchema
>;

const harnessLaunchEntries = {
  harness: harnessSchema,
  /** The managed CLI the installer leased; never resolved from `PATH`. */
  executable: absolutePathSchema,
  /** The stella-owned home the CLI runs with (`CODEX_HOME`, ...). */
  configDir: absolutePathSchema,
  launch: harnessLaunchSettingsSchema,
};

const resumePointEntries = {
  runId: runIdSchema,
  /** The last `seq` the host holds; the holder sends the ones after it. */
  afterSeq: positionSchema,
};

/**
 * The fields every `hello` keeps across protocol versions, so a holder can
 * check the secret and answer a mismatch without reading the rest.
 */
const sidecarHelloPreambleSchema = v.object({
  type: v.literal(SIDECAR_HOST_MESSAGE.hello),
  protocol: protocolSchema,
  secret: secretSchema,
});

export const sidecarHostMessageSchema = v.variant("type", [
  v.object({
    ...sidecarHelloPreambleSchema.entries,
    appVersion: desktopVersionSchema,
    /** The only upstream the MCP proxy forwards to. */
    apiOrigin: originSchema,
    /** Runs whose messages after each point the holder sends again. */
    resume: v.pipe(
      v.array(v.object(resumePointEntries)),
      v.maxLength(SIDECAR_MAX_HELD_RUNS),
    ),
  }),
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.harnessProbe),
    requestId: requestIdSchema,
    ...harnessLaunchEntries,
  }),
  v.strictObject({
    type: v.literal(SIDECAR_HOST_MESSAGE.runStart),
    runId: runIdSchema,
    /** The stella thread the run's chunks are stamped with. */
    threadId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    ...harnessLaunchEntries,
    /** The directory the harness runs in and may write to. */
    workspaceDir: absolutePathSchema,
    /** The chat's own cache folder, writable in every sandbox. */
    cacheDir: absolutePathSchema,
    /**
     * What the run's sandboxed commands may not read, apart from the paths
     * the run itself is handed: every chat's folder, the app's own data and
     * the member's credential stores. Never empty: a run without them could
     * read every chat.
     */
    unreadablePaths: v.pipe(
      v.array(absolutePathSchema),
      v.minLength(1),
      v.maxLength(MAX_RUN_UNREADABLE_PATHS),
    ),
    /**
     * Where the run's steps leave what they produced (`step-outputs.ts`):
     * beside the chat's own folder in the desktop's runs folder, whatever
     * folder `workspaceDir` names. Never in or beside a folder the member
     * linked; outside the harness's reach.
     */
    stepOutputDir: absolutePathSchema,
    model: modelIdSchema,
    /** The effort the turn asks the model for; `null` leaves it to the harness. */
    reasoningEffort: v.nullable(v.picklist(DESKTOP_RUNNER_REASONING_EFFORTS)),
    instructions: v.pipe(
      v.string(),
      v.maxLength(DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH),
    ),
    messages: v.pipe(
      v.array(modelMessageSchema),
      v.minLength(1),
      v.maxLength(MAX_RUN_MESSAGES),
    ),
    /** Files to copy into `workspaceDir` before the harness starts. */
    attachments: v.pipe(
      v.array(desktopRunnerAttachmentSchema),
      v.maxLength(MAX_RUN_ATTACHMENTS),
    ),
    /**
     * The skill folders the member listed on this computer. The desktop adds
     * them to a run the API started, and never tells the API about them.
     */
    skillFolders: v.pipe(
      v.array(
        v.object({
          name: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
          path: absolutePathSchema,
        }),
      ),
      v.maxLength(MAX_RUN_SKILL_FOLDERS),
    ),
    /** Directories of managed tools, put first on the harness's `PATH`. */
    toolPath: v.pipe(
      v.array(absolutePathSchema),
      v.maxLength(MAX_RUN_TOOL_DIRECTORIES),
    ),
    /**
     * The native session the run's turn continues: none, the session whole,
     * a new session holding what it held through `boundary`, or none because
     * the chat's last session cannot be resumed (`reason`), which the turn
     * reports.
     */
    session: v.variant("type", [
      v.object({ type: v.literal(SIDECAR_RUN_SESSION.fresh) }),
      v.object({
        type: v.literal(SIDECAR_RUN_SESSION.resume),
        sessionId: harnessSessionIdSchema,
      }),
      v.object({
        type: v.literal(SIDECAR_RUN_SESSION.fork),
        sessionId: harnessSessionIdSchema,
        boundary: harnessBoundarySchema,
      }),
      v.object({
        type: v.literal(SIDECAR_RUN_SESSION.lost),
        reason: sessionLossReasonSchema,
      }),
    ]),
    policy: v.pipe(
      v.object({
        /** The organization's network limit, as the API sent it. */
        ...desktopRunnerChatNetworkEntries,
        fs: v.literal(DESKTOP_RUNNER_RUN_SANDBOX.chat.fs),
        approvals: v.picklist(DESKTOP_RUNNER_APPROVAL_MODES),
        /** The websites the member always allows browser steps on; none when absent. */
        browserSiteGrants: v.optional(browserSiteGrantOriginsSchema),
        /** What the member lets the agent do without asking; none when absent. */
        agentPermissions: v.optional(runAgentPermissionsSchema),
      }),
      desktopRunnerChatNetworkCheck(),
    ),
    mcp: v.object({
      serverName: v.pipe(v.string(), v.regex(/^[a-z][a-z\d_]{0,63}$/u)),
      url: v.pipe(v.string(), v.maxLength(2048), v.url()),
      token: tokenSchema,
      expiresAt: instantSchema,
    }),
  }),
  /**
   * A completion run (the runner protocol's `run.start` of kind
   * `completion`): one tool-free turn over `messages` in an empty folder the
   * holder makes and removes, with no MCP server, files or approvals. Its
   * events and finish travel like a run's, and `run.cancel` stops it.
   */
  v.strictObject({
    type: v.literal(SIDECAR_HOST_MESSAGE.completionStart),
    runId: runIdSchema,
    ...harnessLaunchEntries,
    model: modelIdSchema,
    reasoningEffort: v.nullable(v.picklist(DESKTOP_RUNNER_REASONING_EFFORTS)),
    instructions: v.pipe(
      v.string(),
      v.maxLength(DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH),
    ),
    messages: v.pipe(
      v.array(modelMessageSchema),
      v.minLength(1),
      v.maxLength(MAX_RUN_MESSAGES),
    ),
    /** Images and PDFs to copy into the folder and hand the model. */
    attachments: v.optional(
      v.pipe(
        v.array(desktopRunnerAttachmentSchema),
        v.maxLength(DESKTOP_RUNNER_MODEL_INPUT_LIMITS.maxFiles),
      ),
    ),
    outputSchema: v.optional(v.record(v.string(), v.unknown())),
  }),
  /**
   * A user message for the run's running turn, as the runner protocol's
   * `run.input` carries it. The holder answers with one
   * `DESKTOP_RUNNER_INPUT_EVENT` chunk on the run's stream.
   */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.runInput),
    runId: runIdSchema,
    inputId: v.pipe(v.string(), v.uuid()),
    message: v.object({
      role: v.literal("user"),
      content: v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH),
      ),
    }),
  }),
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.runApproval),
    runId: runIdSchema,
    requestId: requestIdSchema,
    decision: v.picklist(DESKTOP_RUNNER_APPROVAL_DECISIONS),
  }),
  /**
   * Answers to a blocking question the run asked; the request id is the one
   * its chunk's interrupt carries. Answers name an option by its label or
   * hold free text, keyed by question id.
   */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.runAnswer),
    runId: runIdSchema,
    requestId: requestIdSchema,
    answers: desktopRunnerQuestionAnswersSchema,
  }),
  /**
   * The member's website approvals as they stand now, relayed from the
   * runner's `run.site_grants`: the whole set, the newest of which holds.
   */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.runSiteGrants),
    runId: runIdSchema,
    revision: v.pipe(v.string(), v.uuid()),
    origins: browserSiteGrantOriginsSchema,
  }),
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.runInterrupt),
    runId: runIdSchema,
  }),
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.runCancel),
    runId: runIdSchema,
  }),
  /** A newer MCP token; the proxy uses it from the next request on. */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.runToken),
    runId: runIdSchema,
    token: tokenSchema,
    expiresAt: instantSchema,
  }),
  /** The host's upstream stored every message of the run up to `seq`. */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.ack),
    runId: runIdSchema,
    seq: seqSchema,
  }),
  /** Send the run's messages after `afterSeq` again, then its new ones. */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.resume),
    ...resumePointEntries,
  }),
  /**
   * The desktop authorized the process `harness.process` reported for this
   * run id or probe request id; the harness may go on.
   */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.harnessProcessGranted),
    id: requestIdSchema,
  }),
  /**
   * Put the run's folder back as it was before the run, from the checkpoint
   * the run took. Refused while any run uses the folder.
   */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.folderRestore),
    requestId: requestIdSchema,
    workspaceDir: absolutePathSchema,
    runId: runIdSchema,
  }),
  /**
   * Count how many files in the run's folder changed since its checkpoint.
   * Count only: no file names, paths, or sizes leave the sidecar.
   */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.folderDiff),
    requestId: requestIdSchema,
    workspaceDir: absolutePathSchema,
    runId: runIdSchema,
  }),
  /** End what the run's completed turn left running in the background. */
  v.object({
    type: v.literal(SIDECAR_HOST_MESSAGE.backgroundStop),
    runId: runIdSchema,
  }),
  /**
   * Start Claude Code and give it one throwaway turn, so the next dictation's
   * cleanup finds it warm. One process waits at most: a warm one that fits is
   * kept. Nothing answers it; `dictation.clean_up` says what it found, and
   * finds only a process started for its own `owner`.
   */
  v.strictObject({
    type: v.literal(SIDECAR_HOST_MESSAGE.dictationWarm),
    ...harnessLaunchEntries,
    harness: v.literal("claude-code"),
    owner: dictationOwnerSchema,
    /** How long the process waits, warm, for a dictation; asked again, it
     *  waits that long anew. */
    idleMs: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(SIDECAR_MAX_DICTATION_IDLE_MS),
    ),
  }),
  /** End the waiting process; `dictation.cooled` answers once it exited. */
  v.strictObject({
    type: v.literal(SIDECAR_HOST_MESSAGE.dictationCool),
    requestId: requestIdSchema,
  }),
  /**
   * Clean up one dictation in the waiting process, which ends with it. One
   * `dictation.cleaned` answers, at once when no process is warm.
   */
  v.strictObject({
    type: v.literal(SIDECAR_HOST_MESSAGE.dictationCleanUp),
    requestId: requestIdSchema,
    owner: dictationOwnerSchema,
    request: v.omit(desktopDictationCleanupRequestSchema, ["model"]),
  }),
  /** The cleanup is not needed any more: end its process, answer nothing. */
  v.strictObject({
    type: v.literal(SIDECAR_HOST_MESSAGE.dictationCancel),
    requestId: requestIdSchema,
  }),
  /** Take no new runs; exit once every held run is finished and acked. */
  v.object({ type: v.literal(SIDECAR_HOST_MESSAGE.drain) }),
  /** Stop every run and exit. */
  v.object({ type: v.literal(SIDECAR_HOST_MESSAGE.shutdown) }),
]);
export type SidecarHostMessage = v.InferOutput<typeof sidecarHostMessageSchema>;
export type SidecarHostHello = Extract<SidecarHostMessage, { type: "hello" }>;
export type SidecarRunStart = Extract<
  SidecarHostMessage,
  { type: "run.start" }
>;
export type SidecarCompletionStart = Extract<
  SidecarHostMessage,
  { type: "completion.start" }
>;
export type SidecarRunInput = Extract<
  SidecarHostMessage,
  { type: "run.input" }
>;

export type SidecarDictationOutcome = Extract<
  SidecarMessage,
  { type: "dictation.cleaned" }
>["outcome"];
export type SidecarDictationWarm = Extract<
  SidecarHostMessage,
  { type: "dictation.warm" }
>;
export type SidecarDictationCleanUp = Extract<
  SidecarHostMessage,
  { type: "dictation.clean_up" }
>;

export type SidecarFolderRestore = Extract<
  SidecarHostMessage,
  { type: "folder.restore" }
>;
export type SidecarFolderDiff = Extract<
  SidecarHostMessage,
  { type: "folder.diff" }
>;

const probeOutcomeSchema = v.variant("type", [
  v.object({
    type: v.literal("ready"),
    version: desktopVersionSchema,
    capabilities: v.array(v.picklist(DESKTOP_RUNNER_HARNESS_CAPABILITIES)),
    /** The approval modes this computer can run the harness in. */
    approvalModes: v.array(v.picklist(DESKTOP_RUNNER_APPROVAL_MODES)),
    models: v.pipe(
      v.array(
        v.object({
          id: modelIdSchema,
          label: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
          isDefault: v.boolean(),
          reasoningEfforts: v.pipe(
            v.array(v.picklist(DESKTOP_RUNNER_REASONING_EFFORTS)),
            v.maxLength(DESKTOP_RUNNER_REASONING_EFFORTS.length),
          ),
        }),
      ),
      v.maxLength(MAX_MODELS),
    ),
  }),
  v.object({ type: v.literal("needs_login"), version: desktopVersionSchema }),
  /** Signed in, with the plan's usage limit exhausted until `resetsAt`. */
  v.object({
    type: v.literal("limit_until"),
    version: desktopVersionSchema,
    resetsAt: instantSchema,
  }),
  /** A version the compatibility policy refuses for this desktop release. */
  v.object({
    type: v.literal("unsupported"),
    version: desktopVersionSchema,
    /** `null` when no policy covers this desktop release. */
    recommendedVersion: v.nullable(desktopVersionSchema),
  }),
  v.object({
    type: v.literal("failed"),
    reason: v.picklist(SIDECAR_PROBE_FAILURES),
    message: v.pipe(v.string(), v.maxLength(4000)),
  }),
]);
export type SidecarProbeOutcome = v.InferOutput<typeof probeOutcomeSchema>;

export const sidecarMessageSchema = v.variant("type", [
  v.object({
    type: v.literal(SIDECAR_MESSAGE.hello),
    protocol: protocolSchema,
    sidecarVersion: desktopVersionSchema,
    mode: v.picklist(SIDECAR_HOLDER_MODES),
    /** Every run the holder holds: running, or finished and not yet acked. */
    runs: v.pipe(
      v.array(
        v.object({
          runId: runIdSchema,
          harness: harnessSchema,
          /** The run's latest `seq`; 0 before its first message. */
          lastSeq: positionSchema,
        }),
      ),
      v.maxLength(SIDECAR_MAX_HELD_RUNS),
    ),
  }),
  v.object({
    type: v.literal(SIDECAR_MESSAGE.harnessProbed),
    requestId: requestIdSchema,
    harness: harnessSchema,
    outcome: probeOutcomeSchema,
  }),
  /**
   * A harness process started for a run (`id` is its run id) or a probe
   * (its request id) whose launch asked for a process grant. Not numbered:
   * the holder sends it again when a connection resumes the run.
   */
  v.object({
    type: v.literal(SIDECAR_MESSAGE.harnessProcess),
    id: requestIdSchema,
    pid: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_PID)),
  }),
  v.object({
    type: v.literal(SIDECAR_MESSAGE.runEvent),
    runId: runIdSchema,
    seq: seqSchema,
    chunk: chunkSchema,
  }),
  /** The same request id rides the chunk's interrupt and `run.approval`. */
  v.object({
    type: v.literal(SIDECAR_MESSAGE.runApprovalRequest),
    runId: runIdSchema,
    seq: seqSchema,
    requestId: requestIdSchema,
    kind: v.picklist(DESKTOP_RUNNER_APPROVAL_KINDS),
    /** `chatLocalRunApprovalMessage`, as the runner protocol bounds it. */
    summary: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(CHAT_LOCAL_RUN_TOOL_LIMITS.approval),
    ),
  }),
  /** The run's last message; every accepted `run.start` ends with one. */
  v.object({
    type: v.literal(SIDECAR_MESSAGE.runFinished),
    runId: runIdSchema,
    seq: seqSchema,
    outcome: v.picklist(DESKTOP_RUNNER_RUN_OUTCOMES),
    harnessSessionId: v.nullable(harnessSessionIdSchema),
    /** Where a completed turn ended in that session; `null` otherwise. */
    harnessBoundary: v.nullable(harnessBoundarySchema),
    /**
     * Set when the harness said the run's session cannot be resumed; the
     * message then names no session.
     */
    harnessSessionLost: v.nullable(sessionLossReasonSchema),
  }),
  /** The answer to `folder.restore`; it names no file. */
  v.object({
    type: v.literal(SIDECAR_MESSAGE.folderRestored),
    requestId: requestIdSchema,
    outcome: v.picklist(SIDECAR_RESTORE_OUTCOMES),
  }),
  /** The answer to `folder.diff`: count only, no file names, paths, or sizes. */
  v.pipe(
    v.object({
      type: v.literal(SIDECAR_MESSAGE.folderDiffed),
      requestId: requestIdSchema,
      outcome: v.picklist(SIDECAR_DIFF_OUTCOMES),
      changedFileCount: v.optional(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(0),
          v.maxValue(4_294_967_295),
        ),
      ),
    }),
    v.check(
      ({ outcome, changedFileCount }) =>
        (outcome === "ok") === (changedFileCount !== undefined),
      "changedFileCount is present if and only if outcome is ok",
    ),
  ),
  /**
   * The background tasks of the harness process `runId`'s completed turn
   * kept for the chat's next turn; 0 once there are none.
   */
  v.object({
    type: v.literal(SIDECAR_MESSAGE.backgroundTasks),
    runId: runIdSchema,
    count: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(SIDECAR_MAX_BACKGROUND_TASKS),
    ),
  }),
  /**
   * The harness process `runId`'s completed turn kept could not save the
   * run's session, as it said only when it exited after the run finished: a
   * later turn must not resume that session.
   */
  v.object({
    type: v.literal(SIDECAR_MESSAGE.runSessionLost),
    runId: runIdSchema,
    reason: sessionLossReasonSchema,
  }),
  /**
   * The answer to `dictation.cool`: every Claude Code that ran for dictations
   * when it arrived has exited, so its files can go.
   */
  v.strictObject({
    type: v.literal(SIDECAR_MESSAGE.dictationCooled),
    requestId: requestIdSchema,
  }),
  /** The answer to `dictation.clean_up`, checked as every cleanup is. */
  v.strictObject({
    type: v.literal(SIDECAR_MESSAGE.dictationCleaned),
    requestId: requestIdSchema,
    outcome: v.variant("type", [
      v.strictObject({
        type: v.literal("cleaned"),
        ...desktopDictationCleanupResponseSchema.entries,
      }),
      v.strictObject({
        type: v.literal("failed"),
        reason: v.picklist(SIDECAR_DICTATION_FAILURES),
        /** Whether a warm process took the dictation and failed at it. */
        warm: v.boolean(),
      }),
    ]),
  }),
  v.object({
    type: v.literal(SIDECAR_MESSAGE.rejected),
    reason: v.picklist(SIDECAR_REJECTIONS),
    /** The refused line's `type`, bounded, when it had one. */
    messageType: v.nullable(
      v.pipe(v.string(), v.maxLength(MAX_MESSAGE_TYPE_LENGTH)),
    ),
    runId: v.nullable(runIdSchema),
  }),
]);
export type SidecarMessage = v.InferOutput<typeof sidecarMessageSchema>;
export type SidecarRunMessage = Extract<
  SidecarMessage,
  { type: "run.event" | "run.approval_request" | "run.finished" }
>;

type WithoutSeq<T> = T extends unknown ? Omit<T, "seq"> : never;
/** A per-run message before the holder numbers it. */
export type SidecarRunOutput = WithoutSeq<SidecarRunMessage>;
/** What the command loop writes; the holder numbers the run messages. */
export type SidecarHostOutput =
  Exclude<SidecarMessage, SidecarRunMessage> | SidecarRunOutput;

export type SidecarHostLine =
  | { type: "message"; message: SidecarHostMessage }
  | {
      type: "rejected";
      reason: Extract<
        SidecarRejection,
        "too_large" | "not_json" | "unknown_type" | "invalid"
      >;
      messageType: string | null;
      /** The run a known message was for, when it named one validly. */
      runId?: string | null;
    };

const HOST_MESSAGE_TYPES: ReadonlySet<string> = new Set(
  Object.values(SIDECAR_HOST_MESSAGE),
);
const lineTypeSchema = v.object({ type: v.string() });

const utf8Length = (line: string) => Buffer.byteLength(line);

/** Parse a line already checked against `SIDECAR_MAX_LINE_BYTES`. */
const parseCheckedJsonLine = (line: string): { value: unknown } | null => {
  const json = Result.try((): unknown => JSON.parse(line));
  return Result.isOk(json) ? { value: json.value } : null;
};

/** A line as JSON; `null` when it is over the limit or not JSON. */
const parseJsonLine = (line: string): { value: unknown } | null => {
  if (utf8Length(line) > SIDECAR_MAX_LINE_BYTES) {
    return null;
  }
  return parseCheckedJsonLine(line);
};

/**
 * Read one line the host wrote. An unknown type is its own rejection,
 * distinct from a known type with invalid fields.
 */
export const parseSidecarHostLine = (line: string): SidecarHostLine => {
  if (utf8Length(line) > SIDECAR_MAX_LINE_BYTES) {
    return { type: "rejected", reason: "too_large", messageType: null };
  }
  const json = parseCheckedJsonLine(line);
  if (json === null) {
    return { type: "rejected", reason: "not_json", messageType: null };
  }
  const typed = v.safeParse(lineTypeSchema, json.value);
  if (!typed.success) {
    return { type: "rejected", reason: "invalid", messageType: null };
  }
  const messageType = typed.output.type.slice(0, MAX_MESSAGE_TYPE_LENGTH);
  if (!HOST_MESSAGE_TYPES.has(typed.output.type)) {
    return { type: "rejected", reason: "unknown_type", messageType };
  }
  const parsed = v.safeParse(sidecarHostMessageSchema, json.value);
  if (parsed.success) {
    return { type: "message", message: parsed.output };
  }
  // The run the line was for, so the host can end it instead of waiting.
  const run = v.safeParse(v.object({ runId: runIdSchema }), json.value);
  return {
    type: "rejected",
    reason: "invalid",
    messageType,
    runId: run.success ? run.output.runId : null,
  };
};

/**
 * The stable part of a connection's first line, or `null` when the line is
 * not a `hello` at all; the holder then closes without a reply.
 */
export const parseSidecarHelloPreamble = (line: string) => {
  const json = parseJsonLine(line);
  if (json === null) {
    return null;
  }
  const parsed = v.safeParse(sidecarHelloPreambleSchema, json.value);
  return parsed.success ? parsed.output : null;
};

export type SidecarEncoded =
  | { type: "line"; line: string }
  | { type: "refused"; reason: "invalid" | "too_large" };

/**
 * One socket line, or why the message cannot be written: it breaks the
 * contract (a field over its bound) or exceeds the line limit. Never throws,
 * so each caller decides what an unwritable message means for its run.
 */
export const encodeSidecarMessage = (
  message: SidecarMessage,
): SidecarEncoded => {
  const parsed = v.safeParse(sidecarMessageSchema, message);
  if (!parsed.success) {
    return { type: "refused", reason: "invalid" };
  }
  const line = JSON.stringify(parsed.output);
  return utf8Length(line) > SIDECAR_MAX_LINE_BYTES
    ? { type: "refused", reason: "too_large" }
    : { type: "line", line: `${line}\n` };
};
