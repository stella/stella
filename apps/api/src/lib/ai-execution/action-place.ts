import { panic, Result } from "better-result";

import type { ModelTask } from "@stll/ai-catalog";
import {
  defaultModelOf,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";
import { Temporal } from "@stll/time";

import type { OrgAIConfig } from "@/api/lib/ai-config";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import type { AIDataClass } from "@/api/lib/chat/ai-data-policy";
import {
  chatOnComputerRefusal,
  type ReadableStoredChat,
  THREAD_STORED_CONTENT_SEND_MODE,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import {
  MAX_OPEN_COMPLETIONS_PER_MEMBER,
  type MemberRunner,
  type RunOwner,
} from "@/api/lib/desktop-runner/store";
import {
  type ActionUnavailableError,
  refusedByCloud,
  refusedByComputer,
} from "@/api/lib/errors/action-unavailable-error";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  ACTION_DESKTOP_PATHS,
  type AIExecutionRecord,
} from "@/api/lib/rate-limit/action-desktop-paths";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";
import { requireTanStackAIAvailableForTask } from "@/api/lib/tanstack-ai-models";

/**
 * What can run an AI action for this member now: their own computer, a cloud
 * model, or nothing, with the reason. The one place that decides it: the
 * member's computer goes first, and a cloud model stands behind it when the
 * organization has a usable one.
 */

type FallbackReason = Extract<
  AIExecutionRecord,
  { target: "cloud" }
>["fallbackReason"];

type ReadyHarness = Extract<DesktopRunnerHarnessReport, { state: "ready" }>;

/** The member's computer an action goes to, with the harness and model there. */
export type MemberComputer = {
  desktopId: string;
  harness: ReadyHarness;
  model: string;
};

/** Why the member's computer does not give an action its answer. */
export type ComputerGap =
  // The action is not one a computer runs, or not for this organization.
  | { type: "no_desktop_path" }
  | { type: "no_acting_member" }
  | { type: "not_text" }
  | { type: "organization_off" }
  // The member keeps agents off: nothing was asked of a computer.
  | { type: "feature_off" }
  | { type: "policy_unreadable" }
  // What the member's computers report now.
  | { type: "computers_unreadable" }
  | { type: "not_connected" }
  | { type: "busy" }
  | { type: "needs_login" }
  | { type: "limited"; resetsAt: string | null }
  | { type: "harness_unavailable" }
  // How a run asked of the computer ended. What it reported may be old by
  // then: a closed laptop reads as connected until its lease ends.
  | { type: "went_away" }
  | { type: "not_reached" }
  | { type: "lost" }
  // The member turned agents off after the computer was asked.
  | { type: "stopped_by_member" }
  | { type: "failed" }
  | { type: "too_large" }
  | { type: "disk_full" }
  | { type: "timed_out" }
  | { type: "invalid_answer" };

/** The reason a cloud answer's record keeps for each gap. */
const RECORDED_REASON = {
  no_desktop_path: "no_desktop_path",
  no_acting_member: "no_acting_member",
  not_text: "harness_unavailable",
  organization_off: "organization_disallows",
  feature_off: "member_disallows",
  policy_unreadable: "organization_disallows",
  computers_unreadable: "desktop_not_connected",
  not_connected: "desktop_not_connected",
  busy: "desktop_busy",
  needs_login: "harness_unavailable",
  limited: "harness_limited",
  harness_unavailable: "harness_unavailable",
  went_away: "desktop_not_connected",
  not_reached: "desktop_refused",
  lost: "desktop_refused",
  stopped_by_member: "member_disallows",
  failed: "desktop_refused",
  too_large: "desktop_refused",
  disk_full: "desktop_refused",
  timed_out: "desktop_refused",
  invalid_answer: "invalid_result",
} as const satisfies Record<ComputerGap["type"], FallbackReason>;

export const recordedReason = (gap: ComputerGap): FallbackReason =>
  RECORDED_REASON[gap.type];

/** Whether the member's computer takes an action, before any cloud is asked. */
export type ComputerSide =
  | { type: "computer"; computer: MemberComputer }
  | { type: "gap"; gap: ComputerGap };

/** The gaps a computer's own report leaves. */
type ReportedGap = Extract<
  ComputerGap,
  {
    type:
      | "not_connected"
      | "busy"
      | "needs_login"
      | "limited"
      | "harness_unavailable";
  }
>;

/** Whether a cloud model can answer the action. */
export type CloudSide =
  | { type: "usable" }
  /** No cloud model is usable; the member's computer may still answer. */
  | { type: "no_model"; refusal: HandlerError }
  /**
   * The organization's settings cannot be read: no cloud model is usable, and
   * whether the member may start AI work is still to be read.
   */
  | { type: "unreadable"; refusal: HandlerError }
  /** The member may start no AI work: nothing runs. */
  | { type: "barred"; refusal: HandlerError };

/** The cloud side once the member's own admission to AI work is known. */
export type SettledCloudSide = Exclude<CloudSide, { type: "unreadable" }>;

type ActionPlace =
  | { type: "computer"; computer: MemberComputer }
  | { type: "cloud"; gap: ComputerGap }
  /** Nothing runs it now; the refusal carries the reason and what to do next. */
  | { type: "none"; refusal: ActionUnavailableError };

export type PlaceWithoutComputer = Exclude<ActionPlace, { type: "computer" }>;

const barred = (refusal: HandlerError): PlaceWithoutComputer => ({
  type: "none",
  refusal: refusedByCloud({ type: "barred" }, refusal),
});

/** Where an action goes that the member's computer does not answer. */
export const placeWithoutComputer = (
  gap: ComputerGap,
  cloud: SettledCloudSide,
): PlaceWithoutComputer => {
  switch (cloud.type) {
    case "usable":
      return { type: "cloud", gap };
    case "no_model":
      return { type: "none", refusal: refusedByComputer(gap, cloud.refusal) };
    case "barred":
      return barred(cloud.refusal);
    default:
      cloud satisfies never;
      return panic("Unknown cloud side");
  }
};

type DecideActionPlaceOptions = {
  cloud: SettledCloudSide;
  /** Read only for a member who may start AI work. */
  readComputer: () => Promise<ComputerSide>;
};

/** The decision: the computer when it takes the action, else the cloud, else nothing. */
export const decideActionPlace = async ({
  cloud,
  readComputer,
}: DecideActionPlaceOptions): Promise<ActionPlace> => {
  if (cloud.type === "barred") {
    return barred(cloud.refusal);
  }
  const computer = await readComputer();
  return computer.type === "computer"
    ? computer
    : placeWithoutComputer(computer.gap, cloud);
};

export type CloudSideOptions = {
  /** Beside `orgAIConfig`: whether the organization's cloud models may answer. */
  orgAIConfigStatus: OrgAIConfigStatus;
  orgAIConfig: OrgAIConfig | null;
  dataClass: AIDataClass;
  task: ModelTask;
  /** The model the member picked, which runs whatever the task's role is set to. */
  modelId?: string | undefined;
};

/** The cloud side, from the one check of a usable model. */
export const readCloudSide = ({
  orgAIConfigStatus,
  orgAIConfig,
  dataClass,
  task,
  modelId,
}: CloudSideOptions): CloudSide => {
  const checked = requireTanStackAIAvailableForTask({
    configStatus: orgAIConfigStatus,
    orgConfig: orgAIConfig,
    dataClass,
    task,
  });
  if (Result.isOk(checked)) {
    return { type: "usable" };
  }
  const refusal = checked.error;
  switch (orgAIConfigStatus) {
    case ORG_AI_CONFIG_STATUS.ok:
      return orgAIConfig !== null && modelId !== undefined
        ? { type: "usable" }
        : { type: "no_model", refusal };
    case ORG_AI_CONFIG_STATUS.ownKeyRequired:
      return { type: "no_model", refusal };
    case ORG_AI_CONFIG_STATUS.unreadable:
      return { type: "unreadable", refusal };
    case ORG_AI_CONFIG_STATUS.memberAssignmentRequired:
      return { type: "barred", refusal };
    default:
      orgAIConfigStatus satisfies never;
      return panic("Unknown organization AI config status");
  }
};

/**
 * The cloud side under a caller's own reason to ask no cloud model, such as a
 * spent budget. It takes away a model that would answer; what the settings say
 * about the member stands, so it admits nobody they keep out.
 */
const withoutCloudModel = (
  cloud: CloudSide,
  refusal: HandlerError,
): CloudSide => {
  switch (cloud.type) {
    case "usable":
    case "no_model":
      return { type: "no_model", refusal };
    case "unreadable":
    case "barred":
      return cloud;
    default:
      cloud satisfies never;
      return panic("Unknown cloud side");
  }
};

/**
 * What the cloud side of one call is read from: always the settings' status,
 * which also says whether the member may start AI work, and the stored chat
 * the call reads. A caller that knows another reason why no cloud model may
 * answer adds it; none can say that one may.
 */
export type CallCloudOptions = CloudSideOptions & {
  /**
   * Which models may read the stored chat this call's input was built from,
   * as read together with that input; null for a call that reads none.
   */
  storedChat: ReadableStoredChat | null;
  cloudRefusal?: HandlerError | undefined;
};

/** The cloud side of one call: what the settings allow, less what the call rules out. */
export const cloudSideOfCall = (
  readCloud: typeof readCloudSide,
  { cloudRefusal, storedChat, ...options }: CallCloudOptions,
): CloudSide => {
  const cloud = readCloud(options);
  const refusal =
    storedChat === THREAD_STORED_CONTENT_SEND_MODE.memberComputer
      ? chatOnComputerRefusal()
      : cloudRefusal;
  return refusal === undefined ? cloud : withoutCloudModel(cloud, refusal);
};

const gapSide = <TGap extends ComputerGap>(gap: TGap) =>
  ({ type: "gap", gap }) as const;

/**
 * Automatic background completions stay locked to harnesses with native
 * structured-output enforcement.
 */
const COMPLETION_HARNESSES = ["codex", "claude-code"] as const;

const earlier = (left: string | null, right: string) =>
  left !== null &&
  Temporal.Instant.compare(
    Temporal.Instant.from(left),
    Temporal.Instant.from(right),
  ) <= 0
    ? left
    : right;

/** Why no computer of any member takes this action, or null when one may. */
export const standingGap = ({
  actionKind,
  userId,
}: {
  actionKind: ActionKind;
  userId: RunOwner["userId"] | null;
}): ComputerGap | null => {
  if (ACTION_DESKTOP_PATHS[actionKind].mode !== "completion") {
    return { type: "no_desktop_path" };
  }
  return userId === null ? { type: "no_acting_member" } : null;
};

/** One action of these asks for many completions, some of them at once. */
const KINDS_OF_MANY_COMPLETIONS: ReadonlySet<ActionKind> = new Set([
  "documents.describe",
  "report-export.background",
  "report-export.start",
  "templates.fill",
]);

/**
 * How many completions the member may have open on their computers for one more
 * of this kind to start. An action of many completions leaves one place free
 * for what the member asks for meanwhile.
 */
export const openCompletionCeiling = (actionKind: ActionKind): number =>
  KINDS_OF_MANY_COMPLETIONS.has(actionKind)
    ? MAX_OPEN_COMPLETIONS_PER_MEMBER - 1
    : MAX_OPEN_COMPLETIONS_PER_MEMBER;

/**
 * Whether the member's computers take a completion, from what they report
 * now. The newest connected computer goes first, and on it the harnesses in
 * the contract's order; a harness must be ready, take completions and offer a
 * model (its default one is asked for).
 */
export const chooseComputer = ({
  runners,
  openCompletions,
  maxOpenCompletions,
}: {
  runners: readonly MemberRunner[];
  openCompletions: number;
  maxOpenCompletions: number;
}):
  | Extract<ComputerSide, { type: "computer" }>
  | { type: "gap"; gap: ReportedGap } => {
  const connected = runners.filter((runner) => runner.connected);
  if (connected.length === 0) {
    return gapSide({ type: "not_connected" });
  }
  if (openCompletions >= maxOpenCompletions) {
    return gapSide({ type: "busy" });
  }
  let resetsAt: string | null = null;
  let needsLogin = false;
  for (const runner of connected) {
    for (const id of COMPLETION_HARNESSES) {
      const report = runner.harnesses.find((harness) => harness.id === id);
      if (report?.state === "limit_until") {
        resetsAt = earlier(resetsAt, report.resetsAt);
      }
      if (report?.state === "needs_login") {
        needsLogin = true;
      }
      if (
        report?.state !== "ready" ||
        !report.capabilities.includes("completion")
      ) {
        continue;
      }
      const model = defaultModelOf(report.models);
      if (model !== undefined) {
        return {
          type: "computer",
          computer: {
            desktopId: runner.desktopId,
            harness: report,
            model: model.id,
          },
        };
      }
    }
  }
  if (resetsAt !== null) {
    return gapSide({ type: "limited", resetsAt });
  }
  return gapSide({
    type: needsLogin ? "needs_login" : "harness_unavailable",
  });
};

/**
 * Whether AI actions may use a member's computers, as the organization and
 * the member set it now, or that it could not be read.
 */
export type ComputerAccess =
  "allowed" | "organization_off" | "feature_off" | "unreadable";

export type ComputerSideDeps = {
  control: Pick<
    DesktopRunnerControl,
    "readMemberRunners" | "countOpenCompletionRuns"
  >;
  readAccess: (owner: RunOwner) => Promise<ComputerAccess>;
};

/**
 * What keeps AI actions off the member's computers, whatever these report; a
 * computer stays connected for a while after its member turned agents off.
 */
type AccessGap = Extract<
  ComputerGap,
  { type: "organization_off" | "feature_off" | "policy_unreadable" }
>;

/**
 * The one answer to whether the member's computers may be used, for an action
 * and for what clients are told; null when they may.
 */
export const accessGapOf = (access: ComputerAccess): AccessGap | null => {
  switch (access) {
    case "allowed":
      return null;
    case "organization_off":
    case "feature_off":
      return { type: access };
    case "unreadable":
      return { type: "policy_unreadable" };
    default:
      access satisfies never;
      return panic("Unknown access to a member's computers");
  }
};

/** The computer side of one action of one member, read now. */
export const readComputerSide = async (
  deps: ComputerSideDeps,
  { actionKind, ...owner }: RunOwner & { actionKind: ActionKind },
): Promise<ComputerSide> => {
  const accessGap = accessGapOf(await deps.readAccess(owner));
  if (accessGap !== null) {
    return gapSide(accessGap);
  }
  const [runners, open] = await Promise.all([
    deps.control.readMemberRunners({ owner }),
    deps.control.countOpenCompletionRuns({ owner }),
  ]);
  // The computers or their load cannot be read: no computer is relied on.
  if (runners.isErr() || open.isErr()) {
    return gapSide({ type: "computers_unreadable" });
  }
  return chooseComputer({
    runners: runners.value,
    openCompletions: open.value,
    maxOpenCompletions: openCompletionCeiling(actionKind),
  });
};

export type ActionPlaceDeps = ComputerSideDeps & {
  readCloud: typeof readCloudSide;
  /** Whether the organization admits the member to AI work, read by itself. */
  readSeat: (owner: RunOwner) => Promise<Result<void, HandlerError>>;
};

type ActingMember = {
  userId: RunOwner["userId"] | null;
  organizationId: RunOwner["organizationId"];
};

/**
 * The cloud side with the member's admission known. Only settings that cannot
 * be read leave it open; every other status already says it.
 */
export const settleCloudSide = async (
  { readSeat }: Pick<ActionPlaceDeps, "readSeat">,
  cloud: CloudSide,
  { userId, organizationId }: ActingMember,
): Promise<SettledCloudSide> => {
  if (cloud.type !== "unreadable") {
    return cloud;
  }
  const { refusal } = cloud;
  // Work that acts for no member runs on no computer either.
  if (userId === null) {
    return { type: "no_model", refusal };
  }
  const seat = await readSeat({ userId, organizationId });
  return Result.isError(seat)
    ? { type: "barred", refusal: seat.error }
    : { type: "no_model", refusal };
};

/** One choice of the member's computer that a whole request keeps. */
export type KeptComputer = {
  /** Whether a computer takes the request, chosen once by `choose`. */
  computer: (choose: () => Promise<ComputerSide>) => Promise<ComputerSide>;
};

type ActionComputerDeps = ComputerSideDeps & {
  session?: KeptComputer | null | undefined;
};

/**
 * Whether the member's computer takes this action; with a session, the choice
 * its request already made, or makes here and keeps.
 */
export const actionComputerSide = async (
  deps: ActionComputerDeps,
  {
    actionKind,
    userId,
    organizationId,
  }: ActingMember & { actionKind: ActionKind },
): Promise<ComputerSide> => {
  const standing = standingGap({ actionKind, userId });
  if (standing !== null || userId === null) {
    return gapSide(standing ?? { type: "no_acting_member" });
  }
  const read = async () =>
    await readComputerSide(deps, { actionKind, userId, organizationId });
  return deps.session === undefined || deps.session === null
    ? await read()
    : await deps.session.computer(read);
};

type RefusalBeforeStartDeps = ActionPlaceDeps & {
  /**
   * The request's session, when the action runs in this request: its run keeps
   * the computer chosen here. Null for a run that starts later, which reads
   * the member's computers again.
   */
  session: KeptComputer | null;
};

type RefusalBeforeStartOptions = CallCloudOptions &
  ActingMember & { actionKind: ActionKind };

/**
 * Why nothing can run this action now, for a caller that must know before it
 * starts work of its own; null when something may. With a usable cloud model
 * no computer is read.
 */
export const refusalBeforeStart = async (
  deps: RefusalBeforeStartDeps,
  {
    actionKind,
    userId,
    organizationId,
    ...cloudOptions
  }: RefusalBeforeStartOptions,
): Promise<ActionUnavailableError | null> => {
  const cloud = await settleCloudSide(
    deps,
    cloudSideOfCall(deps.readCloud, cloudOptions),
    { userId, organizationId },
  );
  if (cloud.type === "usable") {
    return null;
  }
  const place = await decideActionPlace({
    cloud,
    readComputer: async () =>
      await actionComputerSide(deps, { actionKind, userId, organizationId }),
  });
  return place.type === "none" ? place.refusal : null;
};
