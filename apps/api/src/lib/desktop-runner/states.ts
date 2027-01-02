import type {
  DesktopRunnerDesktopMessage,
  DesktopRunnerServerMessage,
} from "@stll/api-contract/desktop-runner";

// The schema reads these lists, and schema modules enumerate metadata only,
// so they import the wire contract for its types. Each list is held equal to
// the contract's union at compile time.
type Same<TLeft, TRight> = [TLeft] extends [TRight]
  ? [TRight] extends [TLeft]
    ? true
    : false
  : false;

type DesktopMessageOf<TType extends DesktopRunnerDesktopMessage["type"]> =
  Extract<DesktopRunnerDesktopMessage, { type: TType }>;

/**
 * Whether a desktop's latest runner socket is open. `retired` is a device key
 * a newer key of the same account replaced on the installation (a relink):
 * it is never routed to again and can never claim the installation back.
 */
export const DESKTOP_RUNNER_CONNECTIONS = [
  "connected",
  "disconnected",
  "retired",
] as const;

/**
 * Where a run assigned to a desktop stands.
 *
 * - `assigned`: `run.start` is queued; the desktop has not accepted it.
 * - `running`: the desktop accepted it and holds it.
 * - `waiting_for_computer`: its lease expired while the desktop was away. The
 *   run stays bound to that desktop: it resumes when the desktop reconnects
 *   and is never handed to another one.
 * - `finished`, `rejected`, `lost` are final. `lost` means the desktop came
 *   back without a run it had accepted, or the API ended the run
 *   (`DESKTOP_RUNNER_LOST_REASONS`).
 */
export const DESKTOP_RUNNER_RUN_STATES = [
  "assigned",
  "running",
  "waiting_for_computer",
  "finished",
  "rejected",
  "lost",
] as const;
export type DesktopRunnerRunState = (typeof DESKTOP_RUNNER_RUN_STATES)[number];

/**
 * Why a run may no longer work on its computer, whether or not the computer
 * is reachable: `turned_off_by_member`, the member turned agents on their
 * computer off; `access_removed`, the account may no longer use them in the
 * organization, or no longer reaches a matter the run holds;
 * `computer_unlinked`, the credential the computer was linked with ended.
 */
const DESKTOP_RUNNER_ACCESS_LOSSES = [
  "turned_off_by_member",
  "access_removed",
  "computer_unlinked",
] as const;
export type DesktopRunnerAccessLoss =
  (typeof DESKTOP_RUNNER_ACCESS_LOSSES)[number];

/**
 * Why the API ended a run as `lost`, where it knows more than that its
 * computer did not keep it: `not_reached`, no computer picked it up;
 * `computer_relinked`, the computer was linked again under a new device key,
 * which can never continue a run of the old one; or the access it ran on
 * ended.
 */
export const DESKTOP_RUNNER_LOST_REASONS = [
  "not_reached",
  "computer_relinked",
  ...DESKTOP_RUNNER_ACCESS_LOSSES,
] as const;
export type DesktopRunnerLostReason =
  (typeof DESKTOP_RUNNER_LOST_REASONS)[number];

/**
 * What a run is, as its `run.start` says: a chat turn, or a completion that
 * answers the messages it was given with no tools, folder or token.
 */
export const DESKTOP_RUNNER_STORED_RUN_KINDS = ["chat", "completion"] as const;
true satisfies Same<
  (typeof DESKTOP_RUNNER_STORED_RUN_KINDS)[number],
  NonNullable<
    Extract<DesktopRunnerServerMessage, { type: "run.start" }>["kind"]
  >
>;

/** States in which a run is still bound to its desktop and takes commands. */
export const DESKTOP_RUNNER_OPEN_RUN_STATES = [
  "assigned",
  "running",
  "waiting_for_computer",
] as const satisfies readonly DesktopRunnerRunState[];

/** States whose lease the holding socket renews. */
export const DESKTOP_RUNNER_LEASED_RUN_STATES = [
  "assigned",
  "running",
] as const satisfies readonly DesktopRunnerRunState[];

/** How a finished run ended, as its `run.finished` said. */
export const DESKTOP_RUNNER_STORED_OUTCOMES = [
  "completed",
  "interrupted",
  "cancelled",
  "failed",
  "limit_reached",
  "needs_login",
] as const;
true satisfies Same<
  (typeof DESKTOP_RUNNER_STORED_OUTCOMES)[number],
  DesktopMessageOf<"run.finished">["outcome"]
>;

/** Why a desktop refused a run, as its `run.rejected` said. */
export const DESKTOP_RUNNER_STORED_REJECT_REASONS = [
  "harness_not_installed",
  "harness_needs_login",
  "harness_limited",
  "harness_unsupported",
  "harness_unavailable",
  "harness_version_unavailable",
  "model_unavailable",
  "policy_unsupported",
  "network_policy_unsupported",
  "at_capacity",
  "disk_full",
  "run_too_large",
  "unknown_run",
  "folder_busy",
  "folder_unlinked",
  "folder_offline",
  "folder_moved",
  "folder_protected",
  "folder_unreadable",
] as const;
true satisfies Same<
  (typeof DESKTOP_RUNNER_STORED_REJECT_REASONS)[number],
  DesktopMessageOf<"run.rejected">["reason"]
>;

/**
 * Server commands kept until the run ends and replayed on every reconnect.
 * `run.token` is absent: a token is minted when it is sent and never stored.
 * Each `run.site_grants` restates the member's whole set; the computer tells
 * a revoke from the set before it, so every one stays queued, in order.
 */
export const DESKTOP_RUNNER_COMMAND_KINDS = [
  "run.start",
  "run.input",
  "run.approval",
  "run.answer",
  "run.site_grants",
  "run.interrupt",
  "run.cancel",
] as const;
true satisfies Same<
  (typeof DESKTOP_RUNNER_COMMAND_KINDS)[number],
  Exclude<
    DesktopRunnerServerMessage["type"],
    | "welcome"
    | "upgrade_required"
    | "reconnect"
    | "run.token"
    | "ack"
    | "folder.restore"
    | "folder.diff"
    | "run.background_stop"
  >
>;
export type DesktopRunnerCommandKind =
  (typeof DESKTOP_RUNNER_COMMAND_KINDS)[number];

/** Desktop messages that take a position in their run's sequence. */
export const DESKTOP_RUNNER_EVENT_TYPES = [
  "run.event",
  "run.approval_request",
  "run.finished",
] as const;
true satisfies Same<
  (typeof DESKTOP_RUNNER_EVENT_TYPES)[number],
  Extract<DesktopRunnerDesktopMessage, { seq: number }>["type"]
>;
export type DesktopRunnerEventType =
  (typeof DESKTOP_RUNNER_EVENT_TYPES)[number];
