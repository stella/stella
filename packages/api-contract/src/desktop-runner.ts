import { EventType } from "@tanstack/ai";
import type { ModelMessage } from "@tanstack/ai";
import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_HARNESSES } from "./agent-harness";
import { API_STORABLE_INSTANT_CHECK } from "./api-date";
import { STELLA_API_VERSION_PREFIX } from "./api-version";
import { browserSiteGrantOriginsSchema } from "./browser-site-grants";
import {
  CHAT_AGENT_PERMISSION_SUBJECT_TYPES,
  type ChatAgentPermissionSubjectType,
  runAgentPermissionsSchema,
} from "./chat-agent-permission-subject";
import {
  CHAT_LOCAL_RUN_TOOL_LIMITS,
  chatLocalRunShownText,
} from "./chat-local-run-tool";
import type { DesktopFeatureId } from "./desktop-feature-access";
import {
  desktopProtocolSchema,
  desktopVersionSchema,
} from "./desktop-presence";
import {
  DESKTOP_RUNNER_APPROVAL_DECISIONS,
  DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH,
  desktopRunnerQuestionAnswersSchema,
} from "./desktop-runner-answers";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  DESKTOP_RUNNER_FOLDER_DIFF_OUTCOMES,
  DESKTOP_RUNNER_FOLDER_DIFF_REFUSALS,
  DESKTOP_RUNNER_FOLDER_RESTORE_OUTCOMES,
  DESKTOP_RUNNER_FOLDER_RESTORE_REFUSALS,
  DESKTOP_RUNNER_HARNESS_STATE,
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_MAX_FRAME_BYTES,
  DESKTOP_RUNNER_MAX_HARNESS_BOUNDARY_LENGTH,
  DESKTOP_RUNNER_REASONING_EFFORTS,
  DESKTOP_RUNNER_SESSION_LOSS_REASONS,
} from "./desktop-runner-stored";
import type {
  DesktopRunnerApprovalMode,
  DesktopRunnerFolderDiffOutcome,
  DesktopRunnerFolderDiffRefusal,
  DesktopRunnerFolderRestoreOutcome,
  DesktopRunnerFolderRestoreRefusal,
  DesktopRunnerLimits,
  DesktopRunnerReasoningEffort,
  DesktopRunnerSessionLossReason,
} from "./desktop-runner-stored";
import {
  listsLocalRunNetworkHosts,
  LOCAL_RUN_NETWORK_MODES,
  localRunNetworkHostListSchema,
} from "./local-run-network";

/**
 * Wire contract for the outbound WebSocket a desktop runner holds to the API.
 * The desktop runs a coding-agent harness locally and streams what it
 * produces; the API sends run commands.
 *
 * Compatibility rules:
 * - The protocol is one integer. The API accepts `current` and the version
 *   before it, so a change keeps every message of the previous version valid,
 *   and the API sends a desktop only message types of the version it accepted.
 * - Unknown fields are ignored (objects strip them). Unknown message types,
 *   chunk types and closed values are rejected.
 * - `hello` keeps `type` and `protocol` stable across versions, so the API can
 *   read the version of a desktop whose other fields it cannot parse.
 *
 * `desktop-runner.fixtures.json` holds valid examples of every message and
 * closed value plus rejected ones; the desktop's serde types round-trip the
 * same file, so either side drifting fails its tests.
 */
export const DESKTOP_RUNNER_PROTOCOL = { current: 7, minimum: 6 } as const;

/**
 * The first protocol that supports count-only `folder.diff` / `folder.diffed`
 * checks before reverting a chat's folder.
 */
export const DESKTOP_RUNNER_FOLDER_DIFF_PROTOCOL = 7;

/**
 * The first protocol whose chat runs carry the organization's network policy
 * (`policy.network` other than `open`). A desktop on an older one would run
 * such a turn without it, so it is never sent one; a newer one is sent one
 * only for a harness that reports `network_policy`.
 */
export const DESKTOP_RUNNER_NETWORK_POLICY_PROTOCOL = 5;

/**
 * The first protocol whose chat runs may ask before reaching a host
 * (`policy.network` `ask`). An older desktop cannot read such a run, so it is
 * never sent one; a newer one is sent one only for a harness that reports
 * `network_ask`.
 */
export const DESKTOP_RUNNER_NETWORK_ASK_PROTOCOL = 6;

/**
 * How many checkpoints a computer keeps per folder, newest first: the API
 * counts on it to know, before asking, that an older one is gone.
 */
export const DESKTOP_RUNNER_CHECKPOINTS_KEPT = 20;

/**
 * The desktop feature an account needs to hold runner sockets. The API refuses
 * the upgrade without it and closes open sockets once it is turned off.
 */
export const DESKTOP_RUNNER_FEATURE_ID =
  "local-agents" as const satisfies DesktopFeatureId;

/** Where a desktop opens its runner socket (`wss://<api>/v1/desktop/runner`). */
export const DESKTOP_RUNNER_PATH =
  `${STELLA_API_VERSION_PREFIX}/desktop/runner` as const;

/**
 * The installation id the desktop already reports with its presence. The
 * credential binds the device key; this names the installation the key runs
 * in, so runs can be bound to both.
 */
export const DESKTOP_RUNNER_DESKTOP_ID_HEADER = "stella-desktop-id";

/**
 * Why the API closed a runner socket. A desktop reconnects after every code
 * except `upgradeRequired` (until it is updated) and `superseded` (another
 * socket of the same installation took over). Refusals before the upgrade are
 * HTTP answers instead: 400 without a valid installation id, 401 or 403 from
 * account and device-proof authorization, 403 with code `feature_disabled`
 * for an account without the runner feature, 426 without a WebSocket upgrade,
 * 429 above the account's socket cap, 503 while the task drains.
 *
 * - `goingAway`: the API task is draining or the socket reached its maximum
 *   life; a `reconnect` frame with the delay to wait precedes it.
 * - `unsupportedData`: a binary frame; the protocol is JSON text.
 * - 1008, `policyViolation(reason)`: a frame the contract rejects
 *   (`not_json`, `unknown_type`, `invalid`), a run message naming a request by
 *   a UUID that is not in lower case (`invalid`), a message before `hello`
 *   (`hello_required`), a second `hello` (`hello_repeated`), a run message its
 *   run's state does not allow (`run_state`), a chunk that is not a valid
 *   AG-UI event or pauses for a question without a UUID request id
 *   (`unfoldable_chunk`), or a run message past what one run may
 *   store (`run_limit`; the API ends that run as lost).
 * - `tooLarge`: a frame above `DESKTOP_RUNNER_MAX_FRAME_BYTES`.
 * - `overloaded`: the desktop sent frames faster than they could be stored.
 * - `internalError`: the API could not persist or read what it needed; the
 *   desktop resends everything after its last `ack`.
 * - `upgradeRequired`: `hello` named a protocol outside the accepted range;
 *   an `upgrade_required` frame with the range precedes it.
 * - `superseded`: a newer socket of the same installation and device key
 *   was accepted.
 * - `heartbeatTimeout`: pings went unanswered.
 * - `sequenceGap`: a run message skipped a position; `welcome.resume` on the
 *   next socket says where to resume.
 * - `helloTimeout`: no `hello` arrived in time.
 * - `unknownRun`: a run message for a run this socket does not hold.
 * - `tooManyRunners`: the account holds as many installations as it may, and
 *   none can make room.
 * - `credentialRevoked`: the device key's credential was revoked, expired or
 *   unlinked; the desktop must link again.
 * - `featureDisabled`: the account no longer has the runner feature.
 */
export const DESKTOP_RUNNER_CLOSE = {
  goingAway: { code: 1001, reason: "going_away" },
  unsupportedData: { code: 1003, reason: "binary_frame" },
  tooLarge: { code: 1009, reason: "too_large" },
  internalError: { code: 1011, reason: "internal_error" },
  overloaded: { code: 1013, reason: "overloaded" },
  upgradeRequired: { code: 4001, reason: "upgrade_required" },
  superseded: { code: 4002, reason: "superseded" },
  heartbeatTimeout: { code: 4003, reason: "heartbeat_timeout" },
  sequenceGap: { code: 4004, reason: "sequence_gap" },
  helloTimeout: { code: 4005, reason: "hello_timeout" },
  unknownRun: { code: 4006, reason: "unknown_run" },
  tooManyRunners: { code: 4007, reason: "too_many_runners" },
  credentialRevoked: { code: 4008, reason: "credential_revoked" },
  featureDisabled: { code: 4009, reason: "feature_disabled" },
} as const;
export const DESKTOP_RUNNER_POLICY_VIOLATION_CODE = 1008;

/** The reason a `policyViolation` close carries. */
export const DESKTOP_RUNNER_POLICY_REASONS = [
  "not_json",
  "unknown_type",
  "invalid",
  "hello_required",
  "hello_repeated",
  "run_state",
  "unfoldable_chunk",
  "run_limit",
] as const;
type DesktopRunnerPolicyReason = (typeof DESKTOP_RUNNER_POLICY_REASONS)[number];

export type DesktopRunnerClose =
  | (typeof DESKTOP_RUNNER_CLOSE)[keyof typeof DESKTOP_RUNNER_CLOSE]
  | {
      code: typeof DESKTOP_RUNNER_POLICY_VIOLATION_CODE;
      reason: DesktopRunnerPolicyReason;
    };

export const policyViolation = (
  reason: DesktopRunnerPolicyReason,
): DesktopRunnerClose => ({
  code: DESKTOP_RUNNER_POLICY_VIOLATION_CODE,
  reason,
});

/** How long the gateway waits for things and how long it holds them. */
export type DesktopRunnerTiming = {
  /** Between pings; two unanswered intervals close the socket. */
  readonly pingIntervalMs: number;
  /** A socket's life before the API asks the desktop to reconnect. */
  readonly maxSocketLifeMs: number;
  /** Before a socket that sent no `hello` is closed. */
  readonly helloTimeoutMs: number;
  /** A run's lease, renewed by every heartbeat of the socket holding it. */
  readonly leaseMs: number;
  /** How recently a runner must have been seen for routing to pick it. */
  readonly runnerFreshnessMs: number;
  /** Between sweeps for expired leases and commands a doorbell missed. */
  readonly sweepIntervalMs: number;
  /** Upper bound of the `reconnect` delay spread over a draining task's sockets. */
  readonly drainSpreadMs: number;
  /** A run's MCP token is refreshed when it has less than this left. */
  readonly tokenRefreshMarginMs: number;
};

export const DESKTOP_RUNNER_TIMING = {
  pingIntervalMs: 20_000,
  maxSocketLifeMs: 60 * 60_000,
  helloTimeoutMs: 10_000,
  leaseMs: 90_000,
  runnerFreshnessMs: 60_000,
  sweepIntervalMs: 15_000,
  drainSpreadMs: 30_000,
  tokenRefreshMarginMs: 5 * 60_000,
} as const satisfies DesktopRunnerTiming;

export const DESKTOP_RUNNER_DESKTOP_MESSAGE = {
  hello: "hello",
  harnessStatus: "harness.status",
  runAccepted: "run.accepted",
  runRejected: "run.rejected",
  runEvent: "run.event",
  runApprovalRequest: "run.approval_request",
  runFinished: "run.finished",
  folderRestored: "folder.restored",
  folderDiffed: "folder.diffed",
  linkedFoldersStatus: "linked_folders.status",
  runBackground: "run.background",
  runSessionLost: "run.session_lost",
} as const;

/** Most background tasks one `run.background` reports. */
export const DESKTOP_RUNNER_MAX_BACKGROUND_TASKS = 1000;

export const DESKTOP_RUNNER_SERVER_MESSAGE = {
  welcome: "welcome",
  upgradeRequired: "upgrade_required",
  reconnect: "reconnect",
  runStart: "run.start",
  runInput: "run.input",
  runApproval: "run.approval",
  runAnswer: "run.answer",
  runSiteGrants: "run.site_grants",
  runInterrupt: "run.interrupt",
  runCancel: "run.cancel",
  runToken: "run.token",
  ack: "ack",
  folderRestore: "folder.restore",
  folderDiff: "folder.diff",
  runBackgroundStop: "run.background_stop",
} as const;

/**
 * What a desktop says in `hello` that it can do beside running harnesses. The
 * API sends a message that needs one only to a desktop that lists it.
 *
 * - `background_stop`: it takes `run.background_stop`.
 * - `web_search_permission`: a run's `policy.agentPermissions` may let the
 *   agent search the web without asking.
 */
export const DESKTOP_RUNNER_CAPABILITIES = [
  "background_stop",
  "web_search_permission",
] as const;
export type DesktopRunnerCapability =
  (typeof DESKTOP_RUNNER_CAPABILITIES)[number];

/** What a desktop lists to be sent standing permissions of each kind. */
const AGENT_PERMISSION_CAPABILITY = {
  web_search: "web_search_permission",
} as const satisfies Record<
  ChatAgentPermissionSubjectType,
  DesktopRunnerCapability
>;

/** The standing permissions a desktop listing `capabilities` understands. */
export const understoodAgentPermissions = (
  capabilities: readonly DesktopRunnerCapability[],
): readonly ChatAgentPermissionSubjectType[] =>
  CHAT_AGENT_PERMISSION_SUBJECT_TYPES.filter((type) =>
    capabilities.includes(AGENT_PERMISSION_CAPABILITY[type]),
  );

export const isDesktopRunnerCapability = (
  name: string,
): name is DesktopRunnerCapability =>
  DESKTOP_RUNNER_CAPABILITIES.some((known) => known === name);

/** Most capabilities one `hello` lists, those this API does not know included. */
const MAX_LISTED_CAPABILITIES = 64;

/**
 * Why an installed harness could not be checked, so it is neither offered nor
 * called unsupported: the desktop only knows that it cannot run it right now.
 *
 * - `harness_failed`: the harness did not start, exited or stopped answering.
 * - `unexpected_answer`: the harness answered in a way the desktop cannot read.
 * - `probe_failed`: the desktop's own harness host could not ask it.
 */
export const DESKTOP_RUNNER_HARNESS_UNAVAILABLE_REASONS = [
  "harness_failed",
  "unexpected_answer",
  "probe_failed",
] as const;

/**
 * What a ready harness reports it can do; the API never assumes more.
 * `steer`: a running turn takes a user message (`run.input`) and goes on with
 * it, instead of being stopped and started again.
 * `fork`: a run continues a session from a boundary an earlier run reported
 * (`run.start.harnessForkBoundary`) as a new session, leaving that one as it
 * was.
 * `completion`: the harness answers a completion run: one non-interactive
 * turn with its tools off and no network beyond its model.
 * `completion_attachments`: a completion run may carry images and PDFs,
 * which the harness hands its model as input
 * (`DESKTOP_RUNNER_MODEL_INPUT_LIMITS`).
 * `network_policy`: a chat run's network may be limited (`closed`,
 * `allowlist`): the harness keeps every command and tool of the turn to it,
 * and the turn checks it is in effect before its prompt is sent.
 * `network_ask`: a chat run's network may be `ask`: every command and tool of
 * the turn reaches a host the organization does not list only once the
 * member allows it through an approval request, which the turn checks is in
 * effect before its prompt is sent.
 * `partial_answers`: an answer may leave some of a blocking question's
 * questions unanswered (an empty list); a harness without it refuses one,
 * which would leave its run waiting, so none is sent there.
 */
export const DESKTOP_RUNNER_HARNESS_CAPABILITIES = [
  "approvals",
  "interrupt",
  "resume",
  "image_input",
  "steer",
  "fork",
  "completion",
  "completion_attachments",
  "network_policy",
  "network_ask",
  "partial_answers",
] as const;
export type DesktopRunnerHarnessCapability =
  (typeof DESKTOP_RUNNER_HARNESS_CAPABILITIES)[number];

/**
 * Server capabilities advertised in `welcome` so a desktop can tell whether
 * the API understands newer closed values (and fall back to an older value
 * when talking to an older server). Unknown entries are ignored by both sides.
 */
export const DESKTOP_RUNNER_SERVER_CAPABILITIES = [
  "disk_full_rejection",
] as const;

/**
 * Why a desktop refused a run command. `harness_unavailable` matches a harness
 * reported `unavailable`; `run_too_large` is a `run.start` the desktop cannot
 * hand to its harness host whole, which no retry on that computer fixes. The
 * `folder_*` reasons refuse a run in a linked folder: the link is gone from
 * the computer, its volume is not mounted, the folder moved, it holds what
 * runs rely on (stella's data or a skill folder), or it cannot be read.
 * `network_policy_unsupported`: the run's network is limited and the
 * harness does not report `network_policy` (or, for an `ask` network,
 * `network_ask`).
 */
export const DESKTOP_RUNNER_REJECT_REASONS = [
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

/**
 * How a folder the member linked on a computer stands, as the computer last
 * looked: `offline` when its volume is not mounted, `moved` when it is gone
 * from its volume or its path leads elsewhere, `protected` when it holds or
 * sits in what runs rely on, `unreadable` when it cannot be read.
 */
export const DESKTOP_RUNNER_LINKED_FOLDER_STATES = [
  "available",
  "offline",
  "moved",
  "protected",
  "unreadable",
] as const;
export type DesktopRunnerLinkedFolderState =
  (typeof DESKTOP_RUNNER_LINKED_FOLDER_STATES)[number];
export const DESKTOP_RUNNER_LINKED_FOLDER_STATE = {
  available: "available",
  offline: "offline",
  moved: "moved",
  protected: "protected",
  unreadable: "unreadable",
} as const satisfies Record<
  DesktopRunnerLinkedFolderState,
  DesktopRunnerLinkedFolderState
>;
/** Linked folders one computer reports at most. */
export const DESKTOP_RUNNER_MAX_LINKED_FOLDERS = 64;

export const DESKTOP_RUNNER_APPROVAL_KINDS = [
  "command",
  "file_change",
  "mcp_tool",
  "tool",
] as const;

export { DESKTOP_RUNNER_APPROVAL_DECISIONS };

export const DESKTOP_RUNNER_RUN_OUTCOMES = [
  "completed",
  "interrupted",
  "cancelled",
  "failed",
  "limit_reached",
  "needs_login",
] as const;
type DesktopRunnerRunOutcome = (typeof DESKTOP_RUNNER_RUN_OUTCOMES)[number];
const DESKTOP_RUNNER_RUN_OUTCOME = {
  completed: "completed",
  interrupted: "interrupted",
  cancelled: "cancelled",
  failed: "failed",
  limit_reached: "limit_reached",
  needs_login: "needs_login",
} as const satisfies Record<DesktopRunnerRunOutcome, DesktopRunnerRunOutcome>;

/** The outcomes of a run whose turn did not complete. */
const DESKTOP_RUNNER_UNCOMPLETED_RUN_OUTCOMES =
  DESKTOP_RUNNER_RUN_OUTCOMES.filter(
    (outcome): outcome is Exclude<DesktopRunnerRunOutcome, "completed"> =>
      outcome !== DESKTOP_RUNNER_RUN_OUTCOME.completed,
  );

/**
 * A local run's sandbox. A chat run's file writes stay inside the run
 * workspace (`workspace`) and workspace data is reachable only through the
 * run's MCP token; its network is the organization's policy
 * (`LOCAL_RUN_NETWORK_MODES`): `open`, `closed` (nothing beyond its model and
 * stella), `allowlist` (those and the listed hosts) or `ask` (those, the
 * listed hosts and each host the member allows when asked). A completion run
 * reaches nothing beyond its model (`closed`) and no files at all (`none`).
 */
export const DESKTOP_RUNNER_NETWORK_POLICIES = LOCAL_RUN_NETWORK_MODES;
export const DESKTOP_RUNNER_FS_POLICIES = ["workspace", "none"] as const;
export type DesktopRunnerNetworkPolicy =
  (typeof DESKTOP_RUNNER_NETWORK_POLICIES)[number];
type DesktopRunnerFsPolicy = (typeof DESKTOP_RUNNER_FS_POLICIES)[number];

/**
 * What a chat run's network needs: the oldest protocol that carries it and
 * the capabilities its harness reports. `open` needs nothing.
 */
export const DESKTOP_RUNNER_NETWORK_REQUIREMENTS = {
  open: null,
  closed: {
    protocol: DESKTOP_RUNNER_NETWORK_POLICY_PROTOCOL,
    capabilities: ["network_policy"],
  },
  allowlist: {
    protocol: DESKTOP_RUNNER_NETWORK_POLICY_PROTOCOL,
    capabilities: ["network_policy"],
  },
  ask: {
    protocol: DESKTOP_RUNNER_NETWORK_ASK_PROTOCOL,
    capabilities: ["network_policy", "network_ask"],
  },
} as const satisfies Record<
  DesktopRunnerNetworkPolicy,
  {
    protocol: number;
    capabilities: readonly DesktopRunnerHarnessCapability[];
  } | null
>;

/** Whether a harness that reports `capabilities` keeps a run on `network`. */
export const harnessKeepsNetwork = (
  network: DesktopRunnerNetworkPolicy,
  capabilities: readonly DesktopRunnerHarnessCapability[],
) =>
  (DESKTOP_RUNNER_NETWORK_REQUIREMENTS[network]?.capabilities ?? []).every(
    (needed) => capabilities.includes(needed),
  );

/**
 * Whether a desktop on `protocol` whose harness reports `capabilities` can
 * take a run on `network`.
 */
export const takesDesktopRunnerNetwork = (
  network: DesktopRunnerNetworkPolicy,
  protocol: number,
  capabilities: readonly DesktopRunnerHarnessCapability[],
) =>
  protocol >= (DESKTOP_RUNNER_NETWORK_REQUIREMENTS[network]?.protocol ?? 0) &&
  harnessKeepsNetwork(network, capabilities);

/**
 * Approval levels an `ask` network never runs at: at `auto`, the harness's
 * own review may approve a command together with the hosts it names, so a
 * host could be reached without the member being asked.
 */
const DESKTOP_RUNNER_NETWORK_ASK_REFUSED_APPROVALS: ReadonlySet<DesktopRunnerApprovalMode> =
  new Set(["auto"]);

/** Whether a chat run on `network` may run at `approvals`. */
export const networkAllowsApprovals = (
  network: DesktopRunnerNetworkPolicy,
  approvals: DesktopRunnerApprovalMode,
) =>
  network !== "ask" ||
  !DESKTOP_RUNNER_NETWORK_ASK_REFUSED_APPROVALS.has(approvals);

/**
 * The fixed part of each run kind's sandbox; a run of one kind never gets
 * another's. A chat run's network is not fixed: its `run.start` names it.
 */
export const DESKTOP_RUNNER_RUN_SANDBOX = {
  chat: { fs: "workspace" },
  completion: { network: "closed", fs: "none" },
} as const satisfies {
  chat: { fs: DesktopRunnerFsPolicy };
  completion: {
    network: DesktopRunnerNetworkPolicy;
    fs: DesktopRunnerFsPolicy;
  };
};

/** A chat run's network fields, in its policy beside the rest. */
export const desktopRunnerChatNetworkEntries = {
  network: v.picklist(DESKTOP_RUNNER_NETWORK_POLICIES),
  /**
   * The hosts an `allowlist` network reaches (at least one) and an `ask`
   * network reaches without asking (maybe none); absent with any other.
   */
  allowedDomains: v.optional(localRunNetworkHostListSchema),
};

/**
 * `allowedDomains` comes with an `allowlist` or `ask` network and only with
 * them, and an allowlist lists at least one host.
 */
export const desktopRunnerChatNetworkCheck = <
  T extends {
    network: DesktopRunnerNetworkPolicy;
    allowedDomains?: readonly string[] | undefined;
  },
>() =>
  v.check<T, string>(
    ({ network, allowedDomains }) =>
      listsLocalRunNetworkHosts(network) === (allowedDomains !== undefined) &&
      (network !== "allowlist" || (allowedDomains?.length ?? 0) > 0),
    "allowedDomains comes with an allowlist (at least one host) or ask network and only with them.",
  );

/**
 * What a run is. `chat`: a chat turn, with its tools, its folder and the
 * run's MCP token. `completion`: one non-interactive turn that answers the
 * messages it is given, with no tools, folder, token or approvals; its final
 * message is the answer, which the API validates against `outputSchema`.
 */
export const DESKTOP_RUNNER_RUN_KINDS = ["chat", "completion"] as const;

/**
 * What a run's files may hold to be handed to the model as input: as many
 * files as a harness takes, each image and PDF within its size, a PDF's page
 * count read, and the turn's files together within one bound. A chat run's
 * other files stay paths; a completion run's files are all model input, and
 * a computer refuses to answer without one it was given rather than answer
 * from less, so a caller sends only what fits.
 */
export const DESKTOP_RUNNER_MODEL_INPUT_LIMITS = {
  maxFiles: 20,
  maxImageBytes: (5 * 1024 * 1024 * 3) / 4,
  maxPdfBytes: 8 * 1024 * 1024,
  maxPdfPages: 100,
  maxTotalBytes: 8 * 1024 * 1024,
} as const;

/** UTF-16 code units of a completion run's serialized `outputSchema`. */
export const DESKTOP_RUNNER_MAX_OUTPUT_SCHEMA_LENGTH = 65_536;

/** UTF-16 code units of a run's `instructions`, chat and completion alike. */
export const DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH = 65_536;

export {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  DESKTOP_RUNNER_FOLDER_DIFF_OUTCOMES,
  DESKTOP_RUNNER_FOLDER_DIFF_REFUSALS,
  DESKTOP_RUNNER_FOLDER_RESTORE_OUTCOMES,
  DESKTOP_RUNNER_FOLDER_RESTORE_REFUSALS,
  DESKTOP_RUNNER_HARNESS_STATE,
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_MAX_FRAME_BYTES,
  DESKTOP_RUNNER_MAX_HARNESS_BOUNDARY_LENGTH,
  DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH,
  DESKTOP_RUNNER_REASONING_EFFORTS,
  DESKTOP_RUNNER_SESSION_LOSS_REASONS,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerFolderDiffOutcome,
  type DesktopRunnerFolderDiffRefusal,
  type DesktopRunnerFolderRestoreOutcome,
  type DesktopRunnerFolderRestoreRefusal,
  type DesktopRunnerLimits,
  type DesktopRunnerReasoningEffort,
  type DesktopRunnerSessionLossReason,
};

/**
 * The efforts of `reported` this contract carries, each once and in ladder
 * order, so a harness naming an effort stella does not know yet still
 * reports the model. A model that reports none (`undefined`) offers none.
 */
export const knownReasoningEfforts = (
  reported: readonly string[] | undefined,
): DesktopRunnerReasoningEffort[] =>
  DESKTOP_RUNNER_REASONING_EFFORTS.filter(
    (effort) => reported?.includes(effort) === true,
  );

const MAX_SEQ = 4_294_967_295;
const MAX_ACTIVE_RUNS = 64;
const MAX_MODELS = 100;
/** Maximum messages one `run.start` frame may carry. */
export const MAX_RUN_MESSAGES = 1000;
const MAX_RECONNECT_DELAY_MS = 600_000;
/** Files one `run.start` may copy; a chat's earlier files are already there. */
export const MAX_RUN_ATTACHMENTS = 32;
const MAX_MESSAGE_TYPE_LENGTH = 64;

const listsOnce = (keys: readonly string[]) =>
  new Set(keys).size === keys.length;

// The answer limits and schemas live in a leaf module, so a client that only
// answers a question (the phone) does not load the runner protocol.
export {
  DESKTOP_RUNNER_ANSWER_LIMITS,
  desktopRunnerQuestionAnswersSchema,
  desktopRunnerQuestionIdSchema,
} from "./desktop-runner-answers";
export type { DesktopRunnerQuestionAnswers } from "./desktop-runner-answers";

const runIdSchema = v.pipe(v.string(), v.uuid());
const requestIdSchema = v.pipe(v.string(), v.uuid());
/** Position of a desktop message in its run's stream, starting at 1. */
const seqSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(MAX_SEQ),
);
/** The last position a side holds; 0 before the first. */
const heldSeqSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(MAX_SEQ),
);
const instantSchema = v.pipe(
  v.string(),
  v.maxLength(32),
  v.isoTimestamp(),
  API_STORABLE_INSTANT_CHECK,
);
const harnessSchema = v.picklist(AGENT_HARNESSES);
const harnessSessionIdSchema = v.nullable(
  v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
);

const harnessSessionLostSchema = v.optional(
  v.nullable(v.picklist(DESKTOP_RUNNER_SESSION_LOSS_REASONS)),
  null,
);

/**
 * Where a completed turn ended in its harness session, as the harness names
 * it: a Codex turn id, or the uuid of a Claude Code session's last assistant
 * message. A later run may continue the session from there as a new one.
 * Never starts with `-`, so a harness never reads it as a flag.
 */
export const harnessBoundarySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DESKTOP_RUNNER_MAX_HARNESS_BOUNDARY_LENGTH),
  v.regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
);
const modelIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
/** Longest MCP token a run message carries. */
export const DESKTOP_RUNNER_MAX_TOKEN_LENGTH = 8192;
const tokenSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DESKTOP_RUNNER_MAX_TOKEN_LENGTH),
);

const reasoningEffortSchema = v.picklist(DESKTOP_RUNNER_REASONING_EFFORTS);
const instructionsSchema = v.pipe(
  v.string(),
  v.maxLength(DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH),
);

const harnessModelSchema = v.object({
  id: modelIdSchema,
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  /**
   * The model the harness runs when none is named, which the chat offers
   * first as its recommended one. A report from before desktops sent it
   * marks none.
   */
  isDefault: v.optional(v.boolean()),
  /**
   * The efforts a run of this model may ask for; empty when the harness
   * offers no choice. A desktop from before efforts existed lists none.
   */
  reasoningEfforts: v.optional(
    v.pipe(
      v.array(reasoningEffortSchema),
      v.check(
        (efforts) => listsOnce(efforts),
        "Reasoning efforts are listed once",
      ),
    ),
    [],
  ),
});

const harnessReportSchema = v.variant("state", [
  v.object({
    id: harnessSchema,
    state: v.literal(DESKTOP_RUNNER_HARNESS_STATE.ready),
    version: desktopVersionSchema,
    capabilities: v.pipe(
      v.array(v.picklist(DESKTOP_RUNNER_HARNESS_CAPABILITIES)),
      v.check(
        (capabilities) => listsOnce(capabilities),
        "Capabilities are listed once",
      ),
    ),
    /**
     * The approval modes this desktop can run the harness in. A desktop or a
     * stored report from before modes existed offers the default alone.
     */
    approvalModes: v.optional(
      v.pipe(
        v.array(v.picklist(DESKTOP_RUNNER_APPROVAL_MODES)),
        v.check((modes) => listsOnce(modes), "Approval modes are listed once"),
        v.check(
          (modes) => modes.includes(DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE),
          "Every harness supports the default approval mode",
        ),
      ),
      [DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE],
    ),
    models: v.pipe(
      v.array(harnessModelSchema),
      v.minLength(1),
      v.maxLength(MAX_MODELS),
      v.check(
        (items) => listsOnce(items.map(({ id }) => id)),
        "Model ids are listed once",
      ),
    ),
  }),
  v.object({
    id: harnessSchema,
    state: v.literal(DESKTOP_RUNNER_HARNESS_STATE.needsLogin),
    version: desktopVersionSchema,
  }),
  v.object({
    id: harnessSchema,
    state: v.literal(DESKTOP_RUNNER_HARNESS_STATE.limitUntil),
    version: desktopVersionSchema,
    resetsAt: instantSchema,
  }),
  v.object({
    id: harnessSchema,
    state: v.literal(DESKTOP_RUNNER_HARNESS_STATE.notInstalled),
  }),
  v.object({
    id: harnessSchema,
    state: v.literal(DESKTOP_RUNNER_HARNESS_STATE.unsupported),
    /** `null` when this desktop cannot run the harness at any version. */
    version: v.nullable(desktopVersionSchema),
  }),
  v.object({
    id: harnessSchema,
    state: v.literal(DESKTOP_RUNNER_HARNESS_STATE.unavailable),
    reason: v.picklist(DESKTOP_RUNNER_HARNESS_UNAVAILABLE_REASONS),
  }),
]);
export type DesktopRunnerHarnessReport = v.InferOutput<
  typeof harnessReportSchema
>;
/** The model a ready harness runs when none is named: the marked one, else its first. */
export const defaultModelOf = <
  TModel extends { isDefault?: boolean | undefined },
>(
  models: readonly TModel[],
): TModel | undefined =>
  models.find(({ isDefault }) => isDefault === true) ?? models.at(0);

/** One harness report, for a consumer reading back reports it stored. */
export const desktopRunnerHarnessReportSchema = harnessReportSchema;

/**
 * A TanStack `StreamChunk` as it crosses the socket. Only its type is checked
 * against the TanStack event vocabulary; a consumer narrows the remaining
 * fields to `StreamChunk` before folding them into a message.
 */
const streamChunkSchema = v.looseObject({ type: v.enum(EventType) });
export type DesktopRunnerChunk = v.InferOutput<typeof streamChunkSchema>;

/** The roles of a TanStack `ModelMessage`, checked both ways in the tests. */
export const DESKTOP_RUNNER_MESSAGE_ROLES = [
  "user",
  "assistant",
  "tool",
] as const satisfies readonly ModelMessage["role"][];

/** A TanStack `ModelMessage` sent to the harness; only its role is checked. */
const modelMessageSchema = v.looseObject({
  role: v.picklist(DESKTOP_RUNNER_MESSAGE_ROLES),
});

export const DESKTOP_RUNNER_ATTACHMENT_LINK_MAX_LENGTH = 8192;

const ATTACHMENT_PATH = /^attachments\/[\da-f-]{36}\/[^/\\\0]{1,255}$/u;

/**
 * Where a chat's attached file lands in the run's folder, relative to it. The
 * file's id keeps two files of one name apart and a name out of the path's
 * structure; the name stays readable for the agent and the member.
 */
export const desktopRunnerAttachmentPathSchema = v.pipe(
  v.string(),
  v.regex(ATTACHMENT_PATH),
  v.check(
    (path) => !path.split("/").some((part) => part === ".." || part === "."),
    "An attachment stays inside its folder",
  ),
);

/** Short of every filesystem's limit, with room for a long extension. */
const ATTACHMENT_NAME_MAX_CHARS = 120;
const ATTACHMENT_EXTENSION = /\.[^.]{1,16}$/u;

const boundedAttachmentName = (name: string) => {
  const characters = Array.from(name);
  if (characters.length <= ATTACHMENT_NAME_MAX_CHARS) {
    return name;
  }
  const suffix = ATTACHMENT_EXTENSION.exec(name)?.[0] ?? "";
  return `${characters
    .slice(0, ATTACHMENT_NAME_MAX_CHARS - Array.from(suffix).length)
    .join("")}${suffix}`;
};

/** Names Windows keeps for devices, whatever extension follows. */
const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?=\.|$)/iu;
const CONTROL_CHARACTERS = /\p{Cc}/gu;
/** Windows drops these from a name's end, so the file would not be found. */
const FINAL_DOT_OR_SPACE = /[. ]$/u;

/** The name as both macOS and Windows can create it. */
const portableAttachmentName = (name: string) => {
  const kept = boundedAttachmentName(
    name
      .replaceAll(CONTROL_CHARACTERS, "_")
      .replace(WINDOWS_DEVICE_NAME, (device) => `_${device}`),
  );
  return kept.replace(FINAL_DOT_OR_SPACE, "_");
};

export const desktopRunnerAttachmentPath = (
  fileId: string,
  sanitizedFileName: string,
): string =>
  `attachments/${fileId}/${portableAttachmentName(sanitizedFileName)}`;

/**
 * A file to copy before the run starts. The link is signed when the command is
 * sent and expires soon after, so a stored `run.start` never holds one.
 */
export const desktopRunnerAttachmentSchema = v.object({
  path: desktopRunnerAttachmentPathSchema,
  url: v.pipe(
    v.string(),
    v.maxLength(DESKTOP_RUNNER_ATTACHMENT_LINK_MAX_LENGTH),
    v.url(),
    v.startsWith("https://"),
  ),
});
export type DesktopRunnerAttachment = v.InferOutput<
  typeof desktopRunnerAttachmentSchema
>;

/**
 * Where a run's output file is posted, over HTTP and with the run's agent
 * token: a file does not fit a socket frame or what one run may store.
 */
export const desktopRunnerOutputPath = (runId: string) =>
  `${STELLA_API_VERSION_PREFIX}/chat/local-runs/${encodeURIComponent(runId)}/outputs` as const;

/** The largest file a run hands back; both ends hold it to this. */
export const DESKTOP_RUNNER_OUTPUT_MAX_BYTES = 50 * 1024 * 1024;

/** What the API answers once it stored a run's output file. */
export const desktopRunnerOutputUploadedSchema = v.strictObject({
  fileId: v.pipe(v.string(), v.uuid()),
});

/**
 * The CUSTOM chunk a desktop reports one output file with, before the run's
 * finish. It names a file; it never makes one: the API checks an uploaded id
 * against the run's thread and owner and mints the message part itself.
 */
export const DESKTOP_RUNNER_OUTPUT_EVENT = "stella.run-output";

const outputFileNameSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(255),
);

/**
 * The CUSTOM chunk a desktop reports what became of one `run.input` with, at
 * the point in the run where it happened: `accepted` once the harness took
 * the message into the running turn, `rejected` when it did not (no turn
 * running, the turn already ending, a harness that takes none). Every input a
 * desktop forwards gets exactly one, before the run's finish. It names the
 * input only; the text stays the API's own, in its `run.input`.
 */
export const DESKTOP_RUNNER_INPUT_EVENT = "stella.run-input";

export const DESKTOP_RUNNER_INPUT_STATUSES = ["accepted", "rejected"] as const;

export const desktopRunnerInputEventSchema = v.strictObject({
  inputId: v.pipe(v.string(), v.uuid()),
  status: v.picklist(DESKTOP_RUNNER_INPUT_STATUSES),
});
export type DesktopRunnerInputEvent = v.InferOutput<
  typeof desktopRunnerInputEventSchema
>;

export const desktopRunnerOutputEventSchema = v.variant("status", [
  v.strictObject({
    status: v.literal("uploaded"),
    fileId: v.pipe(v.string(), v.uuid()),
    fileName: outputFileNameSchema,
  }),
  v.strictObject({
    status: v.literal("failed"),
    fileName: outputFileNameSchema,
  }),
]);
export type DesktopRunnerOutputEvent = v.InferOutput<
  typeof desktopRunnerOutputEventSchema
>;

/**
 * The CUSTOM chunk a desktop reports once per run, before its harness starts:
 * whether the run's folder was saved as it stood, so the turn's file changes
 * can be undone. It carries no file names, counts or sizes.
 */
export const DESKTOP_RUNNER_CHECKPOINT_EVENT = "stella.checkpoint";

/**
 * Why a run's folder was not saved: past a size or time bound, holding
 * something that cannot be saved (a pipe, a name the platform reserves), or a
 * failure reading or writing it. The run goes on either way.
 */
export const DESKTOP_RUNNER_CHECKPOINT_UNAVAILABLE_REASONS = [
  "too_large",
  "too_slow",
  "unsupported",
  "failed",
] as const;

export const desktopRunnerCheckpointEventSchema = v.variant("status", [
  v.strictObject({ status: v.literal("taken") }),
  v.strictObject({
    status: v.literal("unavailable"),
    reason: v.picklist(DESKTOP_RUNNER_CHECKPOINT_UNAVAILABLE_REASONS),
  }),
]);
export type DesktopRunnerCheckpointEvent = v.InferOutput<
  typeof desktopRunnerCheckpointEventSchema
>;

/**
 * A folder linked on the computer, by its id and name: its path never leaves
 * the computer.
 */
export const desktopRunnerLinkedFolderSchema = v.object({
  id: v.pipe(v.string(), v.uuid()),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  state: v.picklist(DESKTOP_RUNNER_LINKED_FOLDER_STATES),
});
export type DesktopRunnerLinkedFolder = v.InferOutput<
  typeof desktopRunnerLinkedFolderSchema
>;

const linkedFoldersSchema = v.pipe(
  v.array(desktopRunnerLinkedFolderSchema),
  v.maxLength(DESKTOP_RUNNER_MAX_LINKED_FOLDERS),
  v.check(
    (folders) => listsOnce(folders.map(({ id }) => id)),
    "Each linked folder is listed once",
  ),
);

export const desktopRunnerDesktopMessageSchema = v.variant("type", [
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.hello),
    protocol: desktopProtocolSchema,
    appVersion: desktopVersionSchema,
    sidecarVersion: desktopVersionSchema,
    harnesses: v.pipe(
      v.array(harnessReportSchema),
      v.maxLength(AGENT_HARNESSES.length),
      v.check(
        (items) => listsOnce(items.map(({ id }) => id)),
        "Each harness reports once",
      ),
    ),
    /** Runs the desktop still holds, with the last position it produced. */
    activeRuns: v.pipe(
      v.array(v.object({ runId: runIdSchema, lastSeq: heldSeqSchema })),
      v.maxLength(MAX_ACTIVE_RUNS),
      v.check(
        (runs) => listsOnce(runs.map(({ runId }) => runId)),
        "Each run is listed once",
      ),
    ),
    /** The folders linked on the computer; none from a desktop before them. */
    linkedFolders: v.optional(linkedFoldersSchema, []),
    /**
     * What the desktop can do; none from one that does not say. One this API
     * does not know is dropped, so a newer desktop still connects.
     */
    capabilities: v.optional(
      v.pipe(
        v.array(v.pipe(v.string(), v.maxLength(64))),
        v.maxLength(MAX_LISTED_CAPABILITIES),
        v.check(
          (capabilities) => listsOnce(capabilities),
          "Capabilities are listed once",
        ),
        v.transform((capabilities) =>
          capabilities.filter(isDesktopRunnerCapability),
        ),
      ),
      [],
    ),
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.harnessStatus),
    harness: harnessReportSchema,
  }),
  /** Every linked folder, sent when the list or a folder's state changed. */
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.linkedFoldersStatus),
    folders: linkedFoldersSchema,
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.runAccepted),
    runId: runIdSchema,
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.runRejected),
    runId: runIdSchema,
    reason: v.picklist(DESKTOP_RUNNER_REJECT_REASONS),
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent),
    runId: runIdSchema,
    seq: seqSchema,
    chunk: streamChunkSchema,
  }),
  /**
   * Approval requests and the final message share the run's sequence with its
   * events, so one cumulative `ack` covers everything the desktop must resend.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest),
    runId: runIdSchema,
    seq: seqSchema,
    requestId: requestIdSchema,
    kind: v.picklist(DESKTOP_RUNNER_APPROVAL_KINDS),
    /**
     * What the approval asks, kept as one bounded line however a desktop
     * wrote it (`chatLocalRunApprovalMessage` already is one), so a longer
     * summary is stored shown and the run still resumes.
     */
    summary: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(4000),
      v.transform((summary) =>
        chatLocalRunShownText(summary, CHAT_LOCAL_RUN_TOOL_LIMITS.approval),
      ),
    ),
  }),
  /**
   * Only a completed run names where its turn ended in the session
   * (`harnessBoundary`); `null` when the harness named none, and absent from
   * a desktop from before boundaries existed.
   */
  v.variant("outcome", [
    v.object({
      type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished),
      runId: runIdSchema,
      seq: seqSchema,
      outcome: v.literal(DESKTOP_RUNNER_RUN_OUTCOME.completed),
      /**
       * The harness session a later run resumes; `null` when the run names
       * none, and the API keeps the one the run reported opening.
       */
      harnessSessionId: harnessSessionIdSchema,
      harnessBoundary: v.optional(v.nullable(harnessBoundarySchema), null),
      /**
       * Set when the run's session cannot be resumed: the API drops the
       * session the run opened, whatever else the message names, and the
       * chat's next turn starts from its messages, told why.
       */
      harnessSessionLost: harnessSessionLostSchema,
    }),
    v.object({
      type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished),
      runId: runIdSchema,
      seq: seqSchema,
      outcome: v.picklist(DESKTOP_RUNNER_UNCOMPLETED_RUN_OUTCOMES),
      harnessSessionId: harnessSessionIdSchema,
      harnessBoundary: v.optional(v.null(), null),
      harnessSessionLost: harnessSessionLostSchema,
    }),
  ]),
  /** How a `folder.restore` ended; it names no file. */
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.folderRestored),
    restoreId: v.pipe(v.string(), v.uuid()),
    outcome: v.picklist(DESKTOP_RUNNER_FOLDER_RESTORE_OUTCOMES),
  }),
  /**
   * How a `folder.diff` ended: count only, no file names, paths, or sizes.
   */
  v.variant("outcome", [
    v.object({
      type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.folderDiffed),
      requestId: requestIdSchema,
      outcome: v.literal("ok"),
      changedFileCount: v.pipe(
        v.number(),
        v.integer(),
        v.minValue(0),
        v.maxValue(MAX_SEQ),
      ),
    }),
    v.object({
      type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.folderDiffed),
      requestId: requestIdSchema,
      outcome: v.picklist(DESKTOP_RUNNER_FOLDER_DIFF_REFUSALS),
    }),
  ]),
  /**
   * How many tasks the harness process a finished run left behind keeps
   * running in the background, while its chat waits for the next turn: on
   * every change, 0 once they end or the next turn takes the process, and
   * again after each `welcome`. Not sequenced: the latest count holds.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.runBackground),
    runId: runIdSchema,
    count: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(DESKTOP_RUNNER_MAX_BACKGROUND_TASKS),
    ),
  }),
  /**
   * The harness process a finished run's completed turn kept could not save
   * the run's session, as it said only when it exited, after the run's
   * `run.finished`: the run's session is lost, as if its finish had said
   * so. Not sequenced: the desktop sends it again after each `welcome`, and
   * the API applies it once the run has finished.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.runSessionLost),
    runId: runIdSchema,
    reason: v.picklist(DESKTOP_RUNNER_SESSION_LOSS_REASONS),
  }),
]);
export type DesktopRunnerDesktopMessage = v.InferOutput<
  typeof desktopRunnerDesktopMessageSchema
>;

const runMessagesSchema = v.pipe(
  v.array(modelMessageSchema),
  v.minLength(1),
  v.maxLength(MAX_RUN_MESSAGES),
);

/** A JSON Schema object the answer of a completion run must match. */
const outputSchemaSchema = v.pipe(
  v.custom<Record<string, unknown>>(
    (input) =>
      typeof input === "object" && input !== null && !Array.isArray(input),
    "The output schema is an object",
  ),
  v.check(
    (schema) =>
      JSON.stringify(schema).length <= DESKTOP_RUNNER_MAX_OUTPUT_SCHEMA_LENGTH,
    "The output schema fits its bound",
  ),
);

export const desktopRunnerServerMessageSchema = v.variant("type", [
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.welcome),
    protocol: desktopProtocolSchema,
    /** For each held run the API knows, the last position it persisted. */
    resume: v.pipe(
      v.array(v.object({ runId: runIdSchema, ackSeq: heldSeqSchema })),
      v.maxLength(MAX_ACTIVE_RUNS),
      v.check(
        (runs) => listsOnce(runs.map(({ runId }) => runId)),
        "Each run is listed once",
      ),
    ),
    /**
     * Capabilities this API understands; absent in older servers, so a desktop
     * falls back to older closed values when a capability is missing.
     */
    capabilities: v.optional(
      v.pipe(
        v.array(v.pipe(v.string(), v.nonEmpty(), v.maxLength(64))),
        v.maxLength(32),
      ),
    ),
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.upgradeRequired),
    minimumProtocol: desktopProtocolSchema,
    currentProtocol: desktopProtocolSchema,
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.reconnect),
    afterMs: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(MAX_RECONNECT_DELAY_MS),
    ),
  }),
  v.variant("kind", [
    v.object({
      type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runStart),
      /** Absent in every chat run: a desktop before completion runs reads none. */
      kind: v.optional(v.literal("chat")),
      runId: runIdSchema,
      /** The folder the run works in; a chat's runs share one, so files stay between turns. */
      folderId: v.pipe(v.string(), v.uuid()),
      /**
       * A folder the member linked on the computer, which the run works in
       * instead; the computer alone knows its path. `null` for the chat's own,
       * which a command queued before the field existed reads as.
       */
      linkedFolderId: v.optional(
        v.nullable(v.pipe(v.string(), v.uuid())),
        null,
      ),
      harness: harnessSchema,
      harnessVersion: desktopVersionSchema,
      model: modelIdSchema,
      /**
       * The effort the run asks the model for, one the desktop reported for
       * it; `null` leaves it to the harness.
       */
      // Absent only in a command queued before this field existed; make it
      // required once no queued row can predate it (a day after deploy).
      reasoningEffort: v.optional(v.nullable(reasoningEffortSchema), null),
      /** The session to resume, from an earlier run's `run.finished`. */
      harnessSessionId: harnessSessionIdSchema,
      /**
       * Set only with `harnessSessionId`, and only for a harness that reports
       * `fork`: the run continues that session as a new one holding what it
       * held through this boundary (an earlier run's `harnessBoundary`), and
       * the session itself stays as it was. `null` resumes it whole; a
       * command queued before the field existed reads as that.
       */
      harnessForkBoundary: v.optional(v.nullable(harnessBoundarySchema), null),
      /**
       * Set only without `harnessSessionId`: the session the chat's last turn
       * ran in cannot be resumed (an earlier run's `harnessSessionLost`), so
       * the run starts a new one and its turn says why.
       */
      harnessSessionLost: harnessSessionLostSchema,
      instructions: instructionsSchema,
      messages: runMessagesSchema,
      attachments: v.pipe(
        v.array(desktopRunnerAttachmentSchema),
        v.maxLength(MAX_RUN_ATTACHMENTS),
      ),
      policy: v.pipe(
        v.object({
          /**
           * The organization's network policy as stored when the turn
           * started; anything but `open` is sent only on
           * `DESKTOP_RUNNER_NETWORK_POLICY_PROTOCOL` and only to a harness
           * that reports `network_policy`; `ask` only from
           * `DESKTOP_RUNNER_NETWORK_ASK_PROTOCOL` to one that also reports
           * `network_ask`.
           */
          ...desktopRunnerChatNetworkEntries,
          fs: v.literal(DESKTOP_RUNNER_RUN_SANDBOX.chat.fs),
          approvals: v.picklist(DESKTOP_RUNNER_APPROVAL_MODES),
          /**
           * The websites the member always allows browser steps on, as
           * stored when the run started: a step the level would ask about
           * runs there without asking (`decideBrowserStep`). Absent means
           * none, as in a command queued before the field existed.
           */
          browserSiteGrants: v.optional(browserSiteGrantOriginsSchema),
          /**
           * What the member lets this run's agent do without asking, as
           * stored when the run started. Sent only to a desktop that lists
           * the capability of every kind in it; absent for any other.
           */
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
     * A completion run, sent only for a harness that reports `completion`:
     * one turn over `messages`,
     * with no session, folder, files, MCP token or approvals. Its final
     * message is the answer: JSON matching `outputSchema` when one is given.
     */
    v.object({
      type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runStart),
      kind: v.literal("completion"),
      runId: runIdSchema,
      harness: harnessSchema,
      harnessVersion: desktopVersionSchema,
      model: modelIdSchema,
      reasoningEffort: v.nullable(reasoningEffortSchema),
      instructions: instructionsSchema,
      messages: runMessagesSchema,
      /**
       * Images and PDFs the model reads with the messages, sent only to a
       * harness that reports `completion_attachments`; absent means none.
       * Each link is signed when the command is sent, as a chat run's are.
       */
      attachments: v.optional(
        v.pipe(
          v.array(desktopRunnerAttachmentSchema),
          v.maxLength(DESKTOP_RUNNER_MODEL_INPUT_LIMITS.maxFiles),
        ),
      ),
      outputSchema: v.optional(outputSchemaSchema),
      policy: v.object({
        network: v.literal("closed"),
        fs: v.literal("none"),
      }),
    }),
  ]),
  /**
   * A user message for the run's running turn, sent only to a harness that
   * reports `steer`; its content is the message's text. The desktop answers
   * with a `DESKTOP_RUNNER_INPUT_EVENT` chunk on the run's stream.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runInput),
    runId: runIdSchema,
    inputId: v.pipe(v.string(), v.uuid()),
    message: v.looseObject({
      role: v.literal("user"),
      content: v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH),
      ),
    }),
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runApproval),
    runId: runIdSchema,
    requestId: requestIdSchema,
    decision: v.picklist(DESKTOP_RUNNER_APPROVAL_DECISIONS),
  }),
  /**
   * Answers to a blocking question the run asked; `requestId` is the id of
   * the question's interrupt in the run's chunks.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runAnswer),
    runId: runIdSchema,
    requestId: requestIdSchema,
    answers: desktopRunnerQuestionAnswersSchema,
  }),
  /**
   * The member's website approvals as they stand now, for a run that is
   * going: the whole set, never a change to it, so the newest `revision`
   * the run receives is what holds. A website no longer in it is no longer
   * allowed in the run, even where the member allowed it in the run itself.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runSiteGrants),
    runId: runIdSchema,
    revision: v.pipe(v.string(), v.uuid()),
    origins: browserSiteGrantOriginsSchema,
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runInterrupt),
    runId: runIdSchema,
  }),
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runCancel),
    runId: runIdSchema,
  }),
  /** A refreshed MCP token for the run, replacing the one it holds. */
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runToken),
    runId: runIdSchema,
    token: tokenSchema,
    expiresAt: instantSchema,
  }),
  /** Every desktop message of the run up to `seq` is persisted. */
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.ack),
    runId: runIdSchema,
    seq: seqSchema,
  }),
  /**
   * Put a chat's folder back as it was before the run, from the checkpoint the
   * run took. Not a run command: it is sent to the run's computer whether or
   * not a run is open, again on a new socket until it is answered, and the
   * answer is `folder.restored` with the same `restoreId`.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.folderRestore),
    restoreId: v.pipe(v.string(), v.uuid()),
    folderId: v.pipe(v.string(), v.uuid()),
    /** The linked folder the run worked in; `null` for the chat's own. */
    linkedFolderId: v.optional(v.nullable(v.pipe(v.string(), v.uuid())), null),
    runId: runIdSchema,
  }),
  /**
   * Count how many files in a chat's folder changed since the checkpoint the
   * run took. Count only: no file names, paths, or sizes ever leave the
   * computer. Answered by `folder.diffed` with the same `requestId`.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.folderDiff),
    requestId: requestIdSchema,
    folderId: v.pipe(v.string(), v.uuid()),
    /** The linked folder the run worked in; `null` for the chat's own. */
    linkedFolderId: v.optional(v.nullable(v.pipe(v.string(), v.uuid())), null),
    runId: runIdSchema,
  }),
  /**
   * End everything a finished run left running in the background on the
   * computer. Sent only to a desktop that lists `background_stop`. Answered
   * by the run's next `run.background` of 0, once the work is gone, or at
   * once when none is left; sending it again changes nothing.
   */
  v.object({
    type: v.literal(DESKTOP_RUNNER_SERVER_MESSAGE.runBackgroundStop),
    runId: runIdSchema,
  }),
]);
export type DesktopRunnerServerMessage = v.InferOutput<
  typeof desktopRunnerServerMessageSchema
>;

export const DESKTOP_RUNNER_FRAME_REJECTION = {
  tooLarge: "too_large",
  notJson: "not_json",
  unknownType: "unknown_type",
  invalid: "invalid",
} as const;
type DesktopRunnerFrameRejection =
  (typeof DESKTOP_RUNNER_FRAME_REJECTION)[keyof typeof DESKTOP_RUNNER_FRAME_REJECTION];

/** What one frame from a desktop turned out to be. */
export type DesktopRunnerFrame =
  | { type: "message"; message: DesktopRunnerDesktopMessage }
  | { type: "unsupported_protocol"; protocol: number }
  | {
      type: "rejected";
      reason: DesktopRunnerFrameRejection;
      /** The frame's `type`, bounded, when it had one. */
      messageType: string | null;
    };

const DESKTOP_MESSAGE_TYPES: ReadonlySet<string> = new Set(
  Object.values(DESKTOP_RUNNER_DESKTOP_MESSAGE),
);
const frameTypeSchema = v.object({ type: v.string() });
const helloProtocolSchema = v.object({
  type: v.literal(DESKTOP_RUNNER_DESKTOP_MESSAGE.hello),
  protocol: desktopProtocolSchema,
});

/** A UTF-16 code unit encodes to at most three UTF-8 bytes. */
const MAX_UTF8_BYTES_PER_CODE_UNIT = 3;

const exceedsFrameLimit = (frame: string) => {
  if (frame.length > DESKTOP_RUNNER_MAX_FRAME_BYTES) {
    return true;
  }
  if (
    frame.length * MAX_UTF8_BYTES_PER_CODE_UNIT <=
    DESKTOP_RUNNER_MAX_FRAME_BYTES
  ) {
    return false;
  }
  return (
    new TextEncoder().encode(frame).byteLength > DESKTOP_RUNNER_MAX_FRAME_BYTES
  );
};

const rejectFrame = (
  reason: DesktopRunnerFrameRejection,
  messageType: string | null,
): DesktopRunnerFrame => ({ type: "rejected", reason, messageType });

/**
 * Read one text frame a desktop sent. An unknown message type is its own
 * rejection, distinct from a known type with invalid fields, and a `hello`
 * outside the accepted protocol range is reported before its other fields are
 * read.
 */
export const parseDesktopRunnerFrame = (frame: string): DesktopRunnerFrame => {
  if (exceedsFrameLimit(frame)) {
    return rejectFrame(DESKTOP_RUNNER_FRAME_REJECTION.tooLarge, null);
  }
  const json = Result.try((): unknown => JSON.parse(frame));
  if (Result.isError(json)) {
    return rejectFrame(DESKTOP_RUNNER_FRAME_REJECTION.notJson, null);
  }
  const framed = v.safeParse(frameTypeSchema, json.value);
  if (!framed.success) {
    return rejectFrame(DESKTOP_RUNNER_FRAME_REJECTION.invalid, null);
  }
  const messageType = framed.output.type.slice(0, MAX_MESSAGE_TYPE_LENGTH);
  if (!DESKTOP_MESSAGE_TYPES.has(framed.output.type)) {
    return rejectFrame(DESKTOP_RUNNER_FRAME_REJECTION.unknownType, messageType);
  }
  const hello = v.safeParse(helloProtocolSchema, json.value);
  if (
    hello.success &&
    (hello.output.protocol < DESKTOP_RUNNER_PROTOCOL.minimum ||
      hello.output.protocol > DESKTOP_RUNNER_PROTOCOL.current)
  ) {
    return { type: "unsupported_protocol", protocol: hello.output.protocol };
  }
  const message = v.safeParse(desktopRunnerDesktopMessageSchema, json.value);
  if (!message.success) {
    return rejectFrame(DESKTOP_RUNNER_FRAME_REJECTION.invalid, messageType);
  }
  return { type: "message", message: message.output };
};
