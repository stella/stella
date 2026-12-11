// The desktop run values the database schema and its stored payloads read,
// in their own module so that the schema does not load the desktop run
// protocol, and through it the AI SDK.

/**
 * How much a local run asks before it acts, chosen per thread, listed from
 * the mode that does least on its own.
 * - `plan`: nothing that changes files runs without asking. The agent reads
 *   and researches, then proposes a plan and waits; once the member approves
 *   the plan the run continues as in `ask`, and a declined plan leaves it
 *   planning. Only a harness that can pause on a plan offers it.
 * - `ask`: edits inside the run workspace go ahead; commands and anything
 *   else are asked about.
 * - `auto`: the harness decides what is safe to do on its own and asks
 *   about the rest.
 * - `full_auto`: everything inside the harness's OS sandbox (writes confined
 *   to the run workspace and its caches) runs without asking; leaving the
 *   sandbox is always asked about. A desktop that cannot sandbox the
 *   harness does not offer it.
 */
export const DESKTOP_RUNNER_APPROVAL_MODES = [
  "plan",
  "ask",
  "auto",
  "full_auto",
] as const;
export type DesktopRunnerApprovalMode =
  (typeof DESKTOP_RUNNER_APPROVAL_MODES)[number];
/** The mode every harness supports, and a thread's mode until one is chosen. */
export const DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE =
  "ask" satisfies DesktopRunnerApprovalMode;

/**
 * Why a run's harness session cannot be resumed, as its harness said while
 * the run's process ran or as it exited. `session_not_saved`: the harness
 * could not save the session's latest turns, so a resume would lose them.
 */
export const DESKTOP_RUNNER_SESSION_LOSS_REASONS = [
  "session_not_saved",
] as const;
export type DesktopRunnerSessionLossReason =
  (typeof DESKTOP_RUNNER_SESSION_LOSS_REASONS)[number];

/** Longest harness boundary either side carries. */
export const DESKTOP_RUNNER_MAX_HARNESS_BOUNDARY_LENGTH = 256;

/** Largest frame either side sends or accepts, in UTF-8 bytes. */
export const DESKTOP_RUNNER_MAX_FRAME_BYTES = 4 * 1024 * 1024;

/**
 * What one account may hold through runner sockets and what one run may
 * store. The API enforces each; a desktop speaks the protocol without them.
 */
export type DesktopRunnerLimits = {
  /** Installations (installation id and device key) per account and organization. */
  readonly maxRunnersPerAccount: number;
  /**
   * How long a run written to its computer's socket may wait to be accepted,
   * or for its computer to return, before the API ends it as lost.
   */
  readonly abandonedRunMs: number;
  /**
   * How long a run never written to a socket may wait before the API ends it
   * as lost: its computer is not connected, and the turn says so rather than
   * waiting on. A run once written keeps `abandonedRunMs`, since the desktop
   * starts a run before its acceptance reaches the API.
   */
  readonly unacceptedRunMs: number;
  /** Sequenced messages (events, approval requests, the final one) one run may store. */
  readonly maxMessagesPerRun: number;
  /** UTF-8 bytes of sequenced messages one run may store. */
  readonly maxMessageBytesPerRun: number;
  /** Commands one run may queue, its `run.start` included. */
  readonly maxCommandsPerRun: number;
  /** How long an ended run, with its messages and commands, is kept. */
  readonly endedRunRetentionMs: number;
  /**
   * How long a completion run may wait to be accepted, written to a socket
   * or not, before the API ends it as lost: its caller answers from the
   * cloud instead, so a computer that is slow to pick it up only loses it.
   */
  readonly completionAcceptMs: number;
  /**
   * How long a completion run may stay open before the API cancels it: no
   * caller still waits for its answer by then.
   */
  readonly completionRunMs: number;
  /**
   * How long an ended completion run, with the messages it was given and its
   * answer, is kept: long enough for its caller to read the answer.
   */
  readonly completionRetentionMs: number;
  /** UTF-8 bytes of frames one socket may have waiting to be stored. */
  readonly maxQueuedBytesPerSocket: number;
  /** Runner sockets one account may hold open on one API task. */
  readonly maxSocketsPerAccount: number;
};

export const DESKTOP_RUNNER_LIMITS = {
  maxRunnersPerAccount: 10,
  abandonedRunMs: 24 * 60 * 60_000,
  unacceptedRunMs: 2 * 60_000,
  maxMessagesPerRun: 20_000,
  maxMessageBytesPerRun: 64 * 1024 * 1024,
  maxCommandsPerRun: 2000,
  endedRunRetentionMs: 30 * 24 * 60 * 60_000,
  completionAcceptMs: 15_000,
  completionRunMs: 10 * 60_000,
  completionRetentionMs: 60 * 60_000,
  maxQueuedBytesPerSocket: 4 * DESKTOP_RUNNER_MAX_FRAME_BYTES,
  maxSocketsPerAccount: 4,
} as const satisfies DesktopRunnerLimits;

/**
 * How a folder restore ended on the computer: done, no checkpoint for the
 * run, a run using the folder, or a failure that left the folder as it was
 * before the restore. A restore asked again after it was done, or of a
 * checkpoint an earlier one's restore undid, answers `restored` without
 * touching the folder. `not_newest` (a newer checkpoint not undone yet) comes
 * only from a desktop from before any kept checkpoint could be restored.
 */
export const DESKTOP_RUNNER_FOLDER_RESTORE_REFUSALS = [
  "no_checkpoint",
  "not_newest",
  "folder_busy",
  "failed",
] as const;
export type DesktopRunnerFolderRestoreRefusal =
  (typeof DESKTOP_RUNNER_FOLDER_RESTORE_REFUSALS)[number];
export const DESKTOP_RUNNER_FOLDER_RESTORE_OUTCOMES = [
  "restored",
  ...DESKTOP_RUNNER_FOLDER_RESTORE_REFUSALS,
] as const;
export type DesktopRunnerFolderRestoreOutcome =
  (typeof DESKTOP_RUNNER_FOLDER_RESTORE_OUTCOMES)[number];

/**
 * How a count-only folder diff ended on the computer: `ok` with the count of
 * changed files (count only: no file names, paths, or sizes), no checkpoint for
 * the run, a run using the folder, or a failure comparing the folder.
 */
export const DESKTOP_RUNNER_FOLDER_DIFF_REFUSALS = [
  "no_checkpoint",
  "folder_busy",
  "failed",
] as const;
export type DesktopRunnerFolderDiffRefusal =
  (typeof DESKTOP_RUNNER_FOLDER_DIFF_REFUSALS)[number];
export const DESKTOP_RUNNER_FOLDER_DIFF_OUTCOMES = [
  "ok",
  ...DESKTOP_RUNNER_FOLDER_DIFF_REFUSALS,
] as const;
export type DesktopRunnerFolderDiffOutcome =
  (typeof DESKTOP_RUNNER_FOLDER_DIFF_OUTCOMES)[number];

export const DESKTOP_RUNNER_HARNESS_STATE = {
  ready: "ready",
  needsLogin: "needs_login",
  limitUntil: "limit_until",
  notInstalled: "not_installed",
  unsupported: "unsupported",
  unavailable: "unavailable",
} as const;

/**
 * The reasoning efforts a harness may report for a model and a run may ask
 * for, ordered weakest to strongest. Codex and Claude Code each list the ones
 * a model accepts; an effort outside this list is left out of the report.
 */
export const DESKTOP_RUNNER_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type DesktopRunnerReasoningEffort =
  (typeof DESKTOP_RUNNER_REASONING_EFFORTS)[number];

/** Longest message one `run.input` steers a running turn with. */
export const DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH = 65_536;
