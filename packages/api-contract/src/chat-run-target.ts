import * as v from "valibot";

import type { AgentHarness } from "./agent-harness";
import { apiDateTimeSchema } from "./api-date";
import type { ChatAgentPermissionSubject } from "./chat-agent-permission-subject";
import { CHAT_LOCAL_RUN_STEER_ROUTE_REFUSALS } from "./chat-run-target-codes";
import type {
  DesktopRunnerHarnessReport,
  DesktopRunnerLinkedFolder,
} from "./desktop-runner";
import { DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH } from "./desktop-runner-answers";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  DESKTOP_RUNNER_HARNESS_STATE,
  DESKTOP_RUNNER_REASONING_EFFORTS,
  type DesktopRunnerApprovalMode,
} from "./desktop-runner-stored";
import { displayNameSchema } from "./display-name";
import { UNSCANNED_CONTENT_REASONS } from "./file-scan-warnings";
import type { LocalRunNetworkMode } from "./local-run-network";
import { USER_FILE_URL_PREFIX } from "./user-file-url";

export {
  CHAT_LOCAL_RUN_STEER_REFUSALS,
  type ChatLocalRunSteerRefusal,
  CHAT_FILE_ANONYMIZATION_REFUSAL_CODE,
  CHAT_LOCAL_RUN_ANONYMIZED_REFUSAL_CODE,
} from "./chat-run-target-codes";

/**
 * Where a chat turn runs. `cloud` is stella's own model path and the default;
 * `local` hands the turn to a coding-agent harness on one of the member's
 * connected computers, which streams it back through the same turn pipeline.
 */
export const CHAT_RUN_TARGET_KIND = {
  cloud: "cloud",
  local: "local",
} as const;

/**
 * Harnesses a chat turn can run on a computer: the ones the desktop has an
 * adapter for. A harness id outside this list is refused at the boundary.
 */
export const CHAT_LOCAL_RUN_HARNESSES = [
  "codex",
  "claude-code",
  "antigravity",
] as const satisfies readonly AgentHarness[];
export type ChatLocalRunHarness = (typeof CHAT_LOCAL_RUN_HARNESSES)[number];

/**
 * Harnesses stella desktop installs and signs in to, each at its own card in
 * the app's Settings; any other the member sets up in the agent itself.
 */
export const DESKTOP_SET_UP_HARNESSES = [
  "codex",
  "claude-code",
] as const satisfies readonly ChatLocalRunHarness[];
export type DesktopSetUpHarness = (typeof DESKTOP_SET_UP_HARNESSES)[number];

export const isDesktopSetUpHarness = (
  harness: ChatLocalRunHarness,
): harness is DesktopSetUpHarness =>
  DESKTOP_SET_UP_HARNESSES.some((candidate) => candidate === harness);

export const isChatLocalRunHarness = (
  harness: AgentHarness,
): harness is ChatLocalRunHarness =>
  CHAT_LOCAL_RUN_HARNESSES.some((candidate) => candidate === harness);

/** Matches the runner protocol's model id bound. */
const localModelSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));

/**
 * A folder the member linked on one of their computers, which the chat's
 * turns work in instead of the chat's own folder: the computer, the link's id
 * there and the folder's name. Its path never leaves the computer.
 */
export const chatLocalRunFolderSchema = v.strictObject({
  desktopId: v.pipe(v.string(), v.uuid()),
  linkId: v.pipe(v.string(), v.uuid()),
  name: displayNameSchema({ maxLength: 255 }),
});
export type ChatLocalRunFolder = v.InferOutput<typeof chatLocalRunFolderSchema>;

export const chatLocalRunTargetSchema = v.strictObject({
  kind: v.literal("local"),
  harness: v.picklist(CHAT_LOCAL_RUN_HARNESSES),
  model: localModelSchema,
  /**
   * How much the run asks before it acts; `ask` when omitted. Only a mode
   * the computer reports for the harness is accepted.
   */
  approvals: v.optional(
    v.picklist(DESKTOP_RUNNER_APPROVAL_MODES),
    DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  ),
  /**
   * The linked folder the turns work in; absent for the chat's own folder.
   * Turns then run only on that computer.
   */
  folder: v.optional(chatLocalRunFolderSchema),
  /**
   * The reasoning effort each turn asks the model for; `null`, or omitted,
   * leaves it to the harness. Only an effort the computer reports for the
   * model is accepted.
   */
  reasoningEffort: v.optional(
    v.nullable(v.picklist(DESKTOP_RUNNER_REASONING_EFFORTS)),
    null,
  ),
});
export type ChatLocalRunTarget = v.InferOutput<typeof chatLocalRunTargetSchema>;

/**
 * The modes an organization can set as the most a local run may do without
 * asking. Plan is not one: an approved plan continues as Ask, so every
 * ceiling allows it.
 */
export const CHAT_LOCAL_RUN_APPROVAL_CEILINGS = [
  "ask",
  "auto",
  "full_auto",
] as const satisfies readonly DesktopRunnerApprovalMode[];
export type ChatLocalRunApprovalCeiling =
  (typeof CHAT_LOCAL_RUN_APPROVAL_CEILINGS)[number];

/** The lowest ceiling: every organization allows this level and below. */
export const CHAT_LOWEST_APPROVAL_CEILING =
  "ask" satisfies ChatLocalRunApprovalCeiling;

/**
 * How a harness's own web search runs at a permission level: without
 * asking, after the member approves the search, or not at all.
 */
export const CHAT_LOCAL_RUN_WEB_SEARCH = {
  unasked: "unasked",
  /** Unasked, and it opens only pages its search index knows. */
  indexed: "indexed",
  asks: "asks",
  off: "off",
} as const;
export type ChatLocalRunWebSearch =
  (typeof CHAT_LOCAL_RUN_WEB_SEARCH)[keyof typeof CHAT_LOCAL_RUN_WEB_SEARCH];

/**
 * Web search follows the permission level. At Ask the member approves each
 * search, with its query in the request. Claude Code asks like it does for any
 * other tool; Codex searches at the model provider and cannot pause a search
 * for approval, so its search is off at Ask. Read through
 * `localRunWebSearch`, which adds what the member allows for good.
 */
const WEB_SEARCH_BY_LEVEL = {
  codex: {
    // Codex never runs in plan.
    plan: CHAT_LOCAL_RUN_WEB_SEARCH.off,
    ask: CHAT_LOCAL_RUN_WEB_SEARCH.off,
    auto: CHAT_LOCAL_RUN_WEB_SEARCH.unasked,
    full_auto: CHAT_LOCAL_RUN_WEB_SEARCH.unasked,
  },
  "claude-code": {
    // Plan allows nothing ahead, a search included.
    plan: CHAT_LOCAL_RUN_WEB_SEARCH.asks,
    ask: CHAT_LOCAL_RUN_WEB_SEARCH.asks,
    auto: CHAT_LOCAL_RUN_WEB_SEARCH.unasked,
    full_auto: CHAT_LOCAL_RUN_WEB_SEARCH.unasked,
  },
  // stella answers Antigravity's permission requests: a web fetch asks at
  // Ask and runs at Auto. It runs in neither plan nor full auto.
  antigravity: {
    plan: CHAT_LOCAL_RUN_WEB_SEARCH.off,
    ask: CHAT_LOCAL_RUN_WEB_SEARCH.asks,
    auto: CHAT_LOCAL_RUN_WEB_SEARCH.unasked,
    full_auto: CHAT_LOCAL_RUN_WEB_SEARCH.off,
  },
} as const satisfies Record<
  ChatLocalRunHarness,
  Record<DesktopRunnerApprovalMode, ChatLocalRunWebSearch>
>;

/**
 * What Ask gives once the member lets the harness search the web without
 * asking. Codex's search also opens pages, so there it keeps to those its
 * index knows and cannot reach an address of its own making.
 */
const WEB_SEARCH_ALLOWED_AT_ASK = {
  codex: CHAT_LOCAL_RUN_WEB_SEARCH.indexed,
  "claude-code": CHAT_LOCAL_RUN_WEB_SEARCH.unasked,
  antigravity: CHAT_LOCAL_RUN_WEB_SEARCH.unasked,
} as const satisfies Record<ChatLocalRunHarness, ChatLocalRunWebSearch>;

/** How each harness's web search can run at all. */
export type ChatLocalRunWebSearchOf<THarness extends ChatLocalRunHarness> =
  | (typeof WEB_SEARCH_BY_LEVEL)[THarness][DesktopRunnerApprovalMode]
  | (typeof WEB_SEARCH_ALLOWED_AT_ASK)[THarness];

/** The same table, keyed so that a harness's answer keeps its own type. */
const WEB_SEARCH_OF: {
  readonly [THarness in ChatLocalRunHarness]: Readonly<
    Record<DesktopRunnerApprovalMode, ChatLocalRunWebSearchOf<THarness>>
  >;
} = WEB_SEARCH_BY_LEVEL;
const WEB_SEARCH_ALLOWED_OF: {
  readonly [THarness in ChatLocalRunHarness]: ChatLocalRunWebSearchOf<THarness>;
} = WEB_SEARCH_ALLOWED_AT_ASK;

/**
 * How a run's own web search runs: by its harness and permission level, and
 * by what the member lets the harness do without asking. A standing
 * permission lets Ask search unasked (`WEB_SEARCH_ALLOWED_AT_ASK`), and
 * changes no other level: Plan allows nothing ahead, and Auto already
 * searches. It never applies where the
 * organization limits the network. The adapters configure each harness from
 * this and the turn's prompt tells the agent the same.
 */
export const localRunWebSearch = <THarness extends ChatLocalRunHarness>({
  approvals,
  granted,
  harness,
  network,
}: {
  approvals: DesktopRunnerApprovalMode;
  /** The standing permissions the run carries (`runAgentPermissionsOf`). */
  granted: readonly ChatAgentPermissionSubject[];
  harness: THarness;
  network: LocalRunNetworkMode;
}): ChatLocalRunWebSearchOf<THarness> => {
  const allowed =
    approvals === "ask" &&
    network === "open" &&
    granted.map(({ type }) => type).includes("web_search");
  return allowed
    ? WEB_SEARCH_ALLOWED_OF[harness]
    : WEB_SEARCH_OF[harness][approvals];
};

/** How a write to stella data runs at a permission level. */
export const CHAT_LOCAL_RUN_STELLA_WRITES = {
  asks: "asks",
  unasked: "unasked",
} as const;
export type ChatLocalRunStellaWrites =
  (typeof CHAT_LOCAL_RUN_STELLA_WRITES)[keyof typeof CHAT_LOCAL_RUN_STELLA_WRITES];

/**
 * stella's write tools follow the permission level: the member approves each
 * one except in full auto. Which tools write is each tool's own MCP
 * `readOnlyHint`; the adapters configure each harness from this table and the
 * turn's prompt tells the agent the same.
 */
export const CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS = {
  codex: {
    // Codex never runs in plan.
    plan: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    ask: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    auto: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    full_auto: CHAT_LOCAL_RUN_STELLA_WRITES.unasked,
  },
  "claude-code": {
    plan: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    ask: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    auto: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    full_auto: CHAT_LOCAL_RUN_STELLA_WRITES.unasked,
  },
  // Antigravity runs in neither plan nor full auto.
  antigravity: {
    plan: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    ask: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    auto: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
    full_auto: CHAT_LOCAL_RUN_STELLA_WRITES.asks,
  },
} as const satisfies Record<
  ChatLocalRunHarness,
  Record<DesktopRunnerApprovalMode, ChatLocalRunStellaWrites>
>;

/**
 * The most an organization lets a local run do without asking. Until an
 * administrator lowers it every mode is allowed, so a new setting changes
 * nothing for an organization that never chose one.
 */
export const CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS =
  "full_auto" satisfies ChatLocalRunApprovalCeiling;

/**
 * Whether `mode` asks at least as much as `ceiling` allows. The modes are
 * ordered by how much a run does on its own,
 * `plan < ask < auto < full_auto`, which is the order
 * `DESKTOP_RUNNER_APPROVAL_MODES` lists them in.
 */
export const isApprovalModeWithin = (
  mode: DesktopRunnerApprovalMode,
  ceiling: DesktopRunnerApprovalMode,
): boolean =>
  DESKTOP_RUNNER_APPROVAL_MODES.indexOf(mode) <=
  DESKTOP_RUNNER_APPROVAL_MODES.indexOf(ceiling);

/**
 * The mode a turn runs in under `ceiling`: its own when the ceiling allows
 * it, otherwise the highest mode the ceiling allows among `offered` (the
 * modes the computer can run the harness in, when known), and Ask, which
 * every harness supports, when none is.
 */
export const approvalModeWithin = ({
  mode,
  ceiling,
  offered,
}: {
  mode: DesktopRunnerApprovalMode;
  ceiling: DesktopRunnerApprovalMode;
  offered?: readonly DesktopRunnerApprovalMode[] | undefined;
}): DesktopRunnerApprovalMode =>
  isApprovalModeWithin(mode, ceiling)
    ? mode
    : (DESKTOP_RUNNER_APPROVAL_MODES.findLast(
        (candidate) =>
          isApprovalModeWithin(candidate, ceiling) &&
          (offered === undefined || offered.includes(candidate)),
      ) ?? DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE);

/**
 * A turn on stella's own models. `approvals` is the same permission level a
 * computer's run has, held to the same organization ceiling; on stella's
 * models it decides the steps chat takes in the member's browser
 * (`browser-step-gate.ts`). Other tools keep their own approvals.
 */
export const chatCloudRunTargetSchema = v.strictObject({
  kind: v.literal(CHAT_RUN_TARGET_KIND.cloud),
  approvals: v.optional(
    v.picklist(DESKTOP_RUNNER_APPROVAL_MODES),
    DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  ),
});
export type ChatCloudRunTarget = v.InferOutput<typeof chatCloudRunTargetSchema>;

export const chatRunTargetSchema = v.variant("kind", [
  chatCloudRunTargetSchema,
  chatLocalRunTargetSchema,
]);
export type ChatRunTarget = v.InferOutput<typeof chatRunTargetSchema>;

/**
 * The place a chat runs in, as a client that offers no choice of it shows it:
 * stella's models, or one agent on the member's computer.
 */
export const chatRunPlaceSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal(CHAT_RUN_TARGET_KIND.cloud) }),
  v.strictObject({
    kind: v.literal(CHAT_RUN_TARGET_KIND.local),
    harness: v.picklist(CHAT_LOCAL_RUN_HARNESSES),
  }),
]);
export type ChatRunPlace = v.InferOutput<typeof chatRunPlaceSchema>;

export const chatRunPlaceOf = (target: ChatRunTarget): ChatRunPlace =>
  target.kind === CHAT_RUN_TARGET_KIND.cloud
    ? { kind: target.kind }
    : { kind: target.kind, harness: target.harness };

/** Whether a turn on `target` runs in `place`. */
export const runsInPlace = (
  target: ChatRunTarget,
  place: ChatRunPlace,
): boolean =>
  target.kind === CHAT_RUN_TARGET_KIND.local
    ? place.kind === target.kind && place.harness === target.harness
    : place.kind === target.kind;

/**
 * Where the member last chose to run turns in an organization: stella's
 * models, or an agent, model and reasoning effort on their computer. Never a
 * permission or a folder; those belong to one chat.
 */
export const chatLastRunOnSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal(CHAT_RUN_TARGET_KIND.cloud) }),
  v.omit(chatLocalRunTargetSchema, ["approvals", "folder"]),
]);
export type ChatLastRunOn = v.InferOutput<typeof chatLastRunOnSchema>;

/** What of a target is remembered as the member's last Run on choice. */
export const chatLastRunOnOf = (target: ChatRunTarget): ChatLastRunOn =>
  target.kind === CHAT_RUN_TARGET_KIND.cloud
    ? { kind: target.kind }
    : {
        kind: target.kind,
        harness: target.harness,
        model: target.model,
        reasoningEffort: target.reasoningEffort,
      };

/**
 * Where a stored last choice comes from. `picked`: the member changed the
 * place itself now, and it replaces the one before. `adjusted`: they changed
 * the model or its effort where a chat runs, which updates the stored choice
 * of that same agent and is no choice of the place. `browser`: a browser
 * remembered it from before the server did; it never replaces a stored one.
 */
export const CHAT_LAST_RUN_ON_ORIGIN = {
  picked: "picked",
  adjusted: "adjusted",
  browser: "browser",
} as const;
export const chatLastRunOnUpdateSchema = v.strictObject({
  lastRunOn: chatLastRunOnSchema,
  origin: v.picklist(Object.values(CHAT_LAST_RUN_ON_ORIGIN)),
});
export type ChatLastRunOnUpdate = v.InferOutput<
  typeof chatLastRunOnUpdateSchema
>;

/**
 * Whether the client that reads a chat lets its member change where it runs.
 * One that does not (`none`) starts a new chat on their computer only when
 * they chose that before, or when no cloud model can answer.
 */
export const CHAT_PLACE_CHOICE = { offered: "offered", none: "none" } as const;
export type ChatPlaceChoice =
  (typeof CHAT_PLACE_CHOICE)[keyof typeof CHAT_PLACE_CHOICE];

/**
 * Why a chat's run target is what it is. `chat`: the chat's own, because it
 * holds a message or its member chose a place for it. The other two are where
 * a chat without either would start now, which nothing stores before its first
 * send: at the member's last choice, or where they can get an answer.
 */
export const CHAT_RUN_TARGET_SOURCE = {
  chat: "chat",
  lastChoice: "last_choice",
  available: "available",
} as const;
export type ChatRunTargetSource =
  (typeof CHAT_RUN_TARGET_SOURCE)[keyof typeof CHAT_RUN_TARGET_SOURCE];

/** A turn on stella's own models at the default permission level. */
export const CHAT_CLOUD_RUN_TARGET = {
  kind: CHAT_RUN_TARGET_KIND.cloud,
  approvals: DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
} as const satisfies ChatRunTarget;

/**
 * Where a new chat starts whose member's other chats would start at `start`.
 * Only stella's own models run an anonymized turn, so an anonymized chat never
 * starts on a computer, which would refuse its first message.
 */
export const newChatStartTarget = ({
  anonymized,
  start,
}: {
  anonymized: boolean;
  start: ChatRunTarget;
}): ChatRunTarget =>
  anonymized && start.kind === CHAT_RUN_TARGET_KIND.local
    ? CHAT_CLOUD_RUN_TARGET
    : start;

/** A turn on stella's own models at the permission level `approvals`. */
export const chatCloudRunTarget = (
  approvals: DesktopRunnerApprovalMode,
): ChatCloudRunTarget => ({
  kind: CHAT_RUN_TARGET_KIND.cloud,
  approvals,
});

/** Whether two run targets send turns to the same place in the same way. */
export const sameChatRunTarget = (
  left: ChatRunTarget,
  right: ChatRunTarget,
): boolean =>
  left.kind === "local"
    ? right.kind === "local" &&
      left.harness === right.harness &&
      left.model === right.model &&
      left.approvals === right.approvals &&
      left.folder?.desktopId === right.folder?.desktopId &&
      left.folder?.linkId === right.folder?.linkId &&
      left.reasoningEffort === right.reasoningEffort
    : right.kind === left.kind && right.approvals === left.approvals;

/**
 * The target a send stores on its thread, or null for one that leaves the
 * thread's own as it is. A send that names no target chose nothing for later
 * turns, wherever and at whatever level its own turn runs. One that names a
 * computer moves the thread there; one that names stella's models changes the
 * level of a thread that runs on them and never moves one off its computer.
 * The server writes the thread by this, and an open page keeps up with it.
 */
export const threadRunTargetToStore = ({
  requested,
  resumed,
  thread,
}: {
  /** The target the send names, if any. */
  requested: ChatRunTarget | undefined;
  /**
   * Whether the request resumes a paused run, which keeps the policy it
   * started with: its target was stored then, and storing this request's
   * would misstate it.
   */
  resumed: boolean;
  /** The thread's stored target. */
  thread: ChatRunTarget;
}): ChatRunTarget | null => {
  if (requested === undefined || resumed) {
    return null;
  }
  const applies =
    requested.kind === CHAT_RUN_TARGET_KIND.local ||
    thread.kind === CHAT_RUN_TARGET_KIND.cloud;
  return applies && !sameChatRunTarget(thread, requested) ? requested : null;
};

/**
 * Where a turn on stella's own models runs on a thread that runs at `thread`,
 * when nothing says more: never above the thread's level. A level picked for
 * a computer allows stella's models the default one at most. The server runs
 * a consult or an agent sandbox turn that names no target by this, and a client
 * holds the turn's answers and browser steps to it.
 */
export const cloudRunTargetWithinThread = (
  thread: ChatRunTarget,
): ChatCloudRunTarget =>
  thread.kind === CHAT_RUN_TARGET_KIND.cloud
    ? thread
    : chatCloudRunTarget(
        approvalModeWithin({
          mode: DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
          ceiling: thread.approvals,
        }),
      );

/**
 * Where an answer to a turn that waits goes. Only a turn on stella's own
 * models waits to be resumed (a computer's run takes its answers beside the
 * running turn), so that is always stella, whatever was picked since.
 *
 * The turn goes on at the level it ran at, or lower: never above the level it
 * was last sent with, the level picked now for stella's models, or the
 * organization's ceiling. A computer picked since says nothing about stella's
 * level.
 */
export const answerRunTarget = ({
  turn = CHAT_CLOUD_RUN_TARGET,
  lastSent,
  picked,
  ceiling = CHAT_LOWEST_APPROVAL_CEILING,
}: {
  /** Where the turn that asked ran, as far as the client knows: its thread's
   *  target for a turn another client sent. */
  turn: ChatRunTarget | undefined;
  /** The level the client last sent the turn with, when it did. */
  lastSent?: DesktopRunnerApprovalMode | undefined;
  picked?: ChatRunTarget | undefined;
  /** The organization's ceiling. Until the client has read it, the answer
   *  stays within what every organization allows. */
  ceiling?: DesktopRunnerApprovalMode | undefined;
}): ChatCloudRunTarget => {
  let approvals = approvalModeWithin({
    mode: cloudRunTargetWithinThread(turn).approvals,
    ceiling,
  });
  if (lastSent !== undefined) {
    approvals = approvalModeWithin({ mode: approvals, ceiling: lastSent });
  }
  if (picked?.kind === CHAT_RUN_TARGET_KIND.cloud) {
    approvals = approvalModeWithin({
      mode: approvals,
      ceiling: picked.approvals,
    });
  }
  return chatCloudRunTarget(approvals);
};

/**
 * Why a send bound for a computer was refused before anything of it was
 * stored. The send answers with one of these as its error `code`; nothing
 * falls back to cloud. Each depends on the request and the member alone. What
 * depends on a computer's state (none connected, a harness not ready, a model
 * it no longer offers) is found once the turn is stored and fails it with a
 * `local_runner_*` kind (`ai-errors.ts`), which every client reads from the
 * stored thread.
 */
export {
  CHAT_LOCAL_RUN_REFUSAL,
  type ChatLocalRunRefusal,
} from "./refusal-constants";

/** One harness on one computer, as its runner last reported it. */
export type ChatLocalHarnessReadiness = DesktopRunnerHarnessReport & {
  id: ChatLocalRunHarness;
};

/**
 * Whether the member let runs work in a linked folder: `pending` until the
 * first turn there is allowed, which the composer asks for.
 */
export const CHAT_LOCAL_FOLDER_APPROVALS = ["approved", "pending"] as const;
export type ChatLocalFolderApproval =
  (typeof CHAT_LOCAL_FOLDER_APPROVALS)[number];

/** A folder linked on one of the member's computers, as it last reported it. */
export type ChatLocalLinkedFolderReadiness = DesktopRunnerLinkedFolder & {
  approval: ChatLocalFolderApproval;
};

/** One of the member's computers that has held a runner socket. */
export type ChatLocalRunnerReadiness = {
  desktopId: string;
  /**
   * The stella desktop release the computer last named. A feature that needs
   * a newer one (`DESKTOP_FEATURE_MINIMUM_VERSIONS`) offers an update there.
   */
  appVersion: string;
  /** Whether its runner socket is open and was seen recently. */
  connected: boolean;
  lastSeenAt: string;
  harnesses: ChatLocalHarnessReadiness[];
  linkedFolders: ChatLocalLinkedFolderReadiness[];
};

/**
 * What the composer may offer for local runs. `hidden` when the member cannot
 * run chat turns on a computer at all; the composer then shows no option.
 * `organization_off` when they could, but the organization keeps AI off
 * members' computers; the composer shows the computer as turned off.
 * `maxApprovals` is the most the organization lets a turn do without asking,
 * on a computer or on stella's models.
 */
export type ChatLocalRunReadiness =
  | { status: "hidden"; maxApprovals: ChatLocalRunApprovalCeiling }
  | { status: "organization_off"; maxApprovals: ChatLocalRunApprovalCeiling }
  | {
      status: "enabled";
      runners: ChatLocalRunnerReadiness[];
      maxApprovals: ChatLocalRunApprovalCeiling;
    };

export const CHAT_LOCAL_HARNESS_STATE = DESKTOP_RUNNER_HARNESS_STATE;

// A local run's blocking question, its answers and the rule they are held to
// live in a leaf module, so a client that only answers a question does not
// load the runner protocol.
export {
  CHAT_LOCAL_RUN_QUESTION_TOOL,
  chatLocalRunAnswersRefusal,
  chatLocalRunQuestionReplySchema,
  chatLocalRunQuestionSchema,
  chatLocalRunQuestionsSchema,
} from "./chat-local-run-question";
export type {
  ChatLocalRunQuestion,
  ChatLocalRunQuestionReply,
} from "./chat-local-run-question";

/**
 * The tool call a message the member steered a running local turn with is
 * persisted as, in that turn's answer where the harness took it: a call the
 * harness ran, whose input is the member's text and whose result says it was
 * delivered. The API mints it from its own record of what was sent; a
 * desktop only reports that the harness took it.
 */
export const CHAT_LOCAL_RUN_STEER_TOOL = "user_message";

export const chatLocalRunSteerInputSchema = v.strictObject({
  text: v.pipe(v.string(), v.minLength(1)),
});
export type ChatLocalRunSteerInput = v.InferOutput<
  typeof chatLocalRunSteerInputSchema
>;

/** The call id of the steer `inputId` delivered; one input, one call. */
export const chatLocalRunSteerCallId = (inputId: string) => `steer_${inputId}`;

/**
 * The CUSTOM stream event that tells the chat what became of a message it
 * steered a running local turn with: `steered` once the harness took it
 * (the answer holds it from there on), `refused` when it did not. A turn
 * that ends without either did not take it. A rejoined stream replays these
 * from the run log, so a reload settles the same way.
 */
export const CHAT_LOCAL_RUN_STEER_EVENT = "stella.local-run.steer";

export const CHAT_LOCAL_RUN_STEER_STATUSES = ["steered", "refused"] as const;

export const chatLocalRunSteerEventSchema = v.strictObject({
  inputId: v.pipe(v.string(), v.uuid()),
  status: v.picklist(CHAT_LOCAL_RUN_STEER_STATUSES),
});
export type ChatLocalRunSteerEvent = v.InferOutput<
  typeof chatLocalRunSteerEventSchema
>;

/**
 * Where a steered message comes from: `composer`, a message the member just
 * wrote, or `queued`, the queued message `inputId` at the `revision` the
 * client read. A queued message the turn takes leaves the queue on the
 * server, in the transaction that handles the run's report, so the queue
 * never sends it again; one it does not take stays queued.
 */
export const CHAT_LOCAL_RUN_STEER_SOURCE = {
  composer: "composer",
  queued: "queued",
} as const;

const chatLocalRunSteerSourceSchema = v.variant("type", [
  v.strictObject({ type: v.literal(CHAT_LOCAL_RUN_STEER_SOURCE.composer) }),
  v.strictObject({
    type: v.literal(CHAT_LOCAL_RUN_STEER_SOURCE.queued),
    revision: v.pipe(v.number(), v.integer(), v.minValue(0)),
  }),
]);
export type ChatLocalRunSteerSource = v.InferOutput<
  typeof chatLocalRunSteerSourceSchema
>;

/** What the chat asks to steer a running local turn with. */
export const chatLocalRunSteerRequestSchema = v.strictObject({
  /** The message's id (a queued one's own), so a repeat steers once. */
  inputId: v.pipe(v.string(), v.uuid()),
  /**
   * The message as a send carries its text (a web composer's HTML): the API
   * reads it as it reads a sent message, and the turn is handed what it
   * reads as.
   */
  text: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH),
  ),
  source: chatLocalRunSteerSourceSchema,
});
export type ChatLocalRunSteerRequest = v.InferOutput<
  typeof chatLocalRunSteerRequestSchema
>;

/**
 * Whether the running turn will be steered: `queued` once the computer was
 * handed the message (the turn's stream then says whether it took it), or
 * `refused` with why, before anything reached the computer.
 */
export const chatLocalRunSteerOutcomeSchema = v.variant("type", [
  v.strictObject({ type: v.literal("queued") }),
  v.strictObject({
    type: v.literal("refused"),
    reason: v.picklist(CHAT_LOCAL_RUN_STEER_ROUTE_REFUSALS),
  }),
]);
export type ChatLocalRunSteerOutcome = v.InferOutput<
  typeof chatLocalRunSteerOutcomeSchema
>;

/**
 * The CUSTOM stream event a turn running on a computer sends while its run
 * waits for the computer to pick it up, once it did, and when that computer
 * goes away mid-turn and is back. The turn stays open while the computer is
 * away and continues once it reconnects, so the chat shows the wait instead
 * of a stalled answer; a run no computer picks up in time ends the turn as
 * `local_runner_not_reached`. A rejoined stream replays these events from the
 * run log, so a reload shows the same state.
 */
export const CHAT_LOCAL_RUN_COMPUTER_EVENT = "stella.local-run.computer";

/**
 * Where a turn on the member's computer stands: `delivering` until the
 * computer picks the run up (`since` is when the turn was sent), `waiting`
 * while a computer that took it is away, `connected` otherwise.
 */
export const CHAT_LOCAL_RUN_COMPUTER_STATUSES = [
  "delivering",
  "waiting",
  "connected",
] as const;
export type ChatLocalRunComputerStatus =
  (typeof CHAT_LOCAL_RUN_COMPUTER_STATUSES)[number];

export const chatLocalRunComputerEventSchema = v.variant("status", [
  v.strictObject({
    status: v.literal("delivering"),
    since: apiDateTimeSchema,
  }),
  v.strictObject({ status: v.literal("waiting") }),
  v.strictObject({ status: v.literal("connected") }),
]);
export type ChatLocalRunComputerEvent = v.InferOutput<
  typeof chatLocalRunComputerEventSchema
>;
/** What the chat shows while a turn waits on the member's computer. */
export type ChatLocalRunComputerWait = Exclude<
  ChatLocalRunComputerEvent,
  { status: "connected" }
>;

/**
 * The run-finished metadata key under which a turn that ran on the member's
 * computer reports how full the harness's context was after its last model
 * request, against the model's context window, as the harness reported both.
 * The chat's context meter shows it for a thread whose turns run there.
 */
export const CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY = "localRunContext";

/** No model context window is anywhere near this. */
const MAX_CONTEXT_TOKENS = 100_000_000;

export const chatLocalRunContextSchema = v.strictObject({
  usedTokens: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(MAX_CONTEXT_TOKENS),
  ),
  windowTokens: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(MAX_CONTEXT_TOKENS),
  ),
});
export type ChatLocalRunContext = v.InferOutput<
  typeof chatLocalRunContextSchema
>;

/**
 * The context meter of a thread whose turns run on the member's computer.
 * The harness builds and compacts that context itself, so only its own
 * report measures it: `reported` is what it said after the thread's latest
 * answer, or `null` while that answer carries no report (its first turn is
 * still running, or the turn ended before the harness reported). Stella's
 * own estimate measures a different context, its cloud prompt and tools
 * against a cloud model's window, so it never stands in for this.
 */
const chatHarnessContextUsageSchema = v.object({
  source: v.literal("harness"),
  reported: v.nullable(v.object(chatLocalRunContextSchema.entries)),
});
export type ChatHarnessContextUsage = v.InferOutput<
  typeof chatHarnessContextUsageSchema
>;

const contextCount = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

/** The five parts sum to the next-send estimate. The cache-stable prefix
 * contains the prompt and tools. Extra response fields may arrive first on
 * a newer server, so the reader picks only the fields it understands. */
const chatContextEstimateSchema = v.object({
  source: v.literal("estimate"),
  estimatedTokens: contextCount,
  triggerTokens: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  cacheStableTokens: contextCount,
  summarizedMessageCount: contextCount,
  breakdown: v.object({
    promptTokens: contextCount,
    toolTokens: contextCount,
    summaryTokens: contextCount,
    attachmentTokens: contextCount,
    conversationTokens: contextCount,
  }),
});
export type ChatContextEstimate = v.InferOutput<
  typeof chatContextEstimateSchema
>;

export const chatContextUsageSchema = v.variant("source", [
  chatContextEstimateSchema,
  chatHarnessContextUsageSchema,
]);
export type ChatContextUsage = v.InferOutput<typeof chatContextUsageSchema>;

/**
 * The run-finished metadata key under which a turn that ran on the member's
 * computer reports the model it asked for and the one the harness ran it on,
 * which differ when the provider rerouted the turn (Codex `model/rerouted`,
 * Claude Code's refusal fallback). The answer keeps both, so it can say it ran
 * on another model than the one asked for.
 */
export const CHAT_LOCAL_RUN_MODEL_METADATA_KEY = "localRunModel";

export const chatLocalRunModelSchema = v.strictObject({
  requested: localModelSchema,
  ran: localModelSchema,
});
export type ChatLocalRunModel = v.InferOutput<typeof chatLocalRunModelSchema>;

/**
 * The model an answer ran on when the harness rerouted it away from the one
 * asked for; `null` when it ran on that one or the answer says nothing valid.
 */
export const chatLocalRunReroutedModel = (metadata: unknown): string | null => {
  if (typeof metadata !== "object" || metadata === null) {
    return null;
  }
  const reported = v.safeParse(
    chatLocalRunModelSchema,
    Reflect.get(metadata, CHAT_LOCAL_RUN_MODEL_METADATA_KEY),
  );
  return reported.success && reported.output.ran !== reported.output.requested
    ? reported.output.ran
    : null;
};

/**
 * What a turn on a computer tells the chat about the files it handed back, as
 * metadata on the answer: every stream processor merges it and a rejoin's
 * snapshot keeps it, so a live answer and a rejoined one read the same. The
 * server alone writes these keys; a desktop's metadata never reaches a message.
 *
 * - `localRunFiles`: the shared files, each already checked against the
 *   thread and its owner. Live only: the stored answer holds them as parts.
 * - `localRunFilesNotShared`: the names of files left on the computer. Stored.
 */
export const CHAT_LOCAL_RUN_FILES_METADATA_KEY = "localRunFiles";
export const CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY =
  "localRunFilesNotShared";

export const chatLocalRunFileSchema = v.strictObject({
  url: v.pipe(v.string(), v.startsWith(USER_FILE_URL_PREFIX)),
  filename: v.string(),
  mimeType: v.string(),
  sizeBytes: v.optional(v.number()),
  placeholder: v.optional(v.string()),
  /** Why some of the file's content was not scanned when it was stored. */
  unscannedContent: v.optional(v.array(v.picklist(UNSCANNED_CONTENT_REASONS))),
});
export type ChatLocalRunFile = v.InferOutput<typeof chatLocalRunFileSchema>;

export const chatLocalRunFilesNotSharedSchema = v.array(v.string());

/** The message part a shared file reads as, live and once stored. */
export const chatLocalRunFilePart = ({
  url,
  filename,
  mimeType,
  sizeBytes,
  placeholder,
  unscannedContent,
}: ChatLocalRunFile) =>
  ({
    type: mimeType.startsWith("image/") ? "image" : "document",
    source: { type: "url", value: url, mimeType },
    metadata: {
      filename,
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(placeholder === undefined ? {} : { placeholder }),
      ...(unscannedContent === undefined || unscannedContent.length === 0
        ? {}
        : { unscannedContent }),
    },
  }) as const;

/**
 * The file parts `metadata` adds to a message's `parts`. A file already among
 * them adds none, so a stored answer that also carries the live metadata (a
 * rejoin, a page's own message handed back to the client) shows it once.
 */
export const chatLocalRunFilePartsOf = (
  metadata: unknown,
  parts: readonly { type: string; source?: { value?: unknown } }[],
) => {
  if (typeof metadata !== "object" || metadata === null) {
    return [];
  }
  const listed = v.safeParse(
    v.array(chatLocalRunFileSchema),
    Reflect.get(metadata, CHAT_LOCAL_RUN_FILES_METADATA_KEY),
  );
  if (!listed.success) {
    return [];
  }
  const present = new Set(parts.map((part) => part.source?.value));
  return listed.output
    .filter(({ url }) => !present.has(url))
    .map(chatLocalRunFilePart);
};

/**
 * The run-error metadata key under which a turn that ended on the harness's
 * usage limit says when the limit resets, as the harness reported it. The
 * chat shows the time; a limit without a known reset carries none.
 */
export const CHAT_LOCAL_RUN_LIMIT_METADATA_KEY = "localRunLimit";

export const chatLocalRunLimitSchema = v.strictObject({
  resetsAt: v.pipe(apiDateTimeSchema, v.maxLength(32)),
});
export type ChatLocalRunLimit = v.InferOutput<typeof chatLocalRunLimitSchema>;

/**
 * The run-error metadata key under which a turn that could not start with its
 * permissions says which harness it was for, as the server knows it: the chat
 * names the harness to update.
 */
export const CHAT_LOCAL_RUN_FAILED_HARNESS_METADATA_KEY =
  "localRunFailedHarness";

const chatLocalRunFailedHarnessSchema = v.object({
  [CHAT_LOCAL_RUN_FAILED_HARNESS_METADATA_KEY]: v.picklist(
    CHAT_LOCAL_RUN_HARNESSES,
  ),
});

/** The harness a run error's metadata names, or null when it names none. */
export const chatLocalRunFailedHarnessOf = (
  metadata: unknown,
): ChatLocalRunHarness | null => {
  const parsed = v.safeParse(chatLocalRunFailedHarnessSchema, metadata);
  return parsed.success
    ? parsed.output[CHAT_LOCAL_RUN_FAILED_HARNESS_METADATA_KEY]
    : null;
};
