import { panic } from "better-result";

import {
  type ChatLocalHarnessOption,
  chatLocalHarnessOptionsFor,
} from "@stll/api-contract/chat-local-run-state";
import {
  approvalModeWithin,
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS,
  CHAT_LOWEST_APPROVAL_CEILING,
  CHAT_RUN_TARGET_KIND,
  type ChatCloudRunTarget,
  chatCloudRunTarget,
  type ChatLocalRunFolder,
  type ChatLocalRunHarness,
  type ChatLocalRunReadiness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
  isApprovalModeWithin,
} from "@stll/api-contract/chat-run-target";
import {
  defaultModelOf,
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";

import { AUTOMATIC_APPROVALS } from "@/features/chat/new-chat-target.logic";
import type { TranslationKey } from "@/i18n/types";
import { CHAT_PERMISSION_LEVEL_LABEL_KEYS } from "@/lib/ai-execution/chat-permission-levels";

/** Each permission mode's name and what it lets a run do on its own. */
export const LOCAL_RUN_PERMISSION_KEYS = {
  plan: {
    label: CHAT_PERMISSION_LEVEL_LABEL_KEYS.plan,
    description: "chat.localRun.permissionPlanDescription",
  },
  ask: {
    label: CHAT_PERMISSION_LEVEL_LABEL_KEYS.ask,
    description: "chat.localRun.permissionAskDescription",
  },
  auto: {
    label: CHAT_PERMISSION_LEVEL_LABEL_KEYS.auto,
    description: "chat.localRun.permissionAutoDescription",
  },
  full_auto: {
    label: CHAT_PERMISSION_LEVEL_LABEL_KEYS.full_auto,
    description: "chat.localRun.permissionFullAutoDescription",
  },
} as const satisfies Record<
  DesktopRunnerApprovalMode,
  { label: TranslationKey; description: TranslationKey }
>;

/**
 * What each permission level lets chat do in the member's browser on
 * stella's models, with the same names as a computer's levels.
 */
export const CLOUD_PERMISSION_KEYS = {
  plan: {
    label: CHAT_PERMISSION_LEVEL_LABEL_KEYS.plan,
    description: "chat.runOn.cloudPermissionPlanDescription",
  },
  ask: {
    label: CHAT_PERMISSION_LEVEL_LABEL_KEYS.ask,
    description: "chat.runOn.cloudPermissionAskDescription",
  },
  auto: {
    label: CHAT_PERMISSION_LEVEL_LABEL_KEYS.auto,
    description: "chat.runOn.cloudPermissionAutoDescription",
  },
  full_auto: {
    label: CHAT_PERMISSION_LEVEL_LABEL_KEYS.auto,
    description: "chat.runOn.cloudPermissionFullAutoDescription",
  },
} as const satisfies Record<
  DesktopRunnerApprovalMode,
  { label: TranslationKey; description: TranslationKey }
>;

/** Product names of the harnesses, shown as they are in every locale. */
export const CHAT_LOCAL_HARNESS_NAMES = {
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity",
} as const satisfies Record<ChatLocalRunHarness, string>;

/**
 * The name a harness reports for the thread's model, from any computer whose
 * last report offers it. A disconnected computer's report still names the
 * model correctly, so the composer keeps the name while the computer is away;
 * `null` while no computer reports it, so the composer shows the model id.
 */
export const localRunModelLabel = (
  readiness: ChatLocalRunReadiness | undefined,
  target: ChatLocalRunTarget,
): string | null => {
  if (readiness?.status !== "enabled") {
    return null;
  }
  for (const runner of readiness.runners) {
    for (const report of runner.harnesses) {
      if (report.id !== target.harness || report.state !== "ready") {
        continue;
      }
      const model = report.models.find(({ id }) => id === target.model);
      if (model !== undefined) {
        return model.label;
      }
    }
  }
  return null;
};

/**
 * The most the organization lets a turn do without asking, on a computer or
 * on stella's models, as last read; every mode until it is, since the API
 * holds each turn to the stored ceiling either way.
 */
export const localRunMaxApprovals = (
  readiness: ChatLocalRunReadiness | undefined,
): DesktopRunnerApprovalMode =>
  readiness?.maxApprovals ?? CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS;

const SEPARATOR = "::";

/** A ready harness's model, as its report lists it. */
export type LocalHarnessModel = Extract<
  ChatLocalHarnessOption,
  { state: "ready" }
>["models"][number];

/**
 * The model a ready harness runs when none is named: the one its report
 * marks, else its first. Offered first, as the recommended one.
 */
export const defaultHarnessModel = (
  option: Extract<ChatLocalHarnessOption, { state: "ready" }>,
): LocalHarnessModel =>
  defaultModelOf(option.models) ??
  panic("A ready harness reports at least one model");

/**
 * Where a turn runs, as the where chip's radio value: stella's models in
 * the cloud, or one harness on the member's computer whatever its model.
 */
export const runOnPlaceValue = (target: ChatRunTarget): string =>
  target.kind === "local"
    ? `${CHAT_RUN_TARGET_KIND.local}${SEPARATOR}${target.harness}`
    : CHAT_RUN_TARGET_KIND.cloud;

/**
 * The menu's radio value for where a turn runs: the harness and model, not
 * the permission mode, which has its own choice.
 */
export const runTargetValue = (target: ChatRunTarget): string =>
  target.kind === "local"
    ? `${target.harness}${SEPARATOR}${target.model}`
    : CHAT_RUN_TARGET_KIND.cloud;

/** The Folder choice's radio value: the link's id, or the chat's own folder. */
export const CHAT_OWN_FOLDER_VALUE = "chat";

export const runFolderValue = (target: ChatLocalRunTarget): string =>
  target.folder?.linkId ?? CHAT_OWN_FOLDER_VALUE;

/**
 * Whether two targets run a turn the same way, permission mode, reasoning
 * effort and folder included.
 */
export const sameRunTarget = (
  left: ChatRunTarget,
  right: ChatRunTarget,
): boolean =>
  runTargetValue(left) === runTargetValue(right) &&
  left.approvals === right.approvals &&
  (left.kind !== "local" ||
    right.kind !== "local" ||
    (left.reasoningEffort === right.reasoningEffort &&
      left.folder?.desktopId === right.folder?.desktopId &&
      runFolderValue(left) === runFolderValue(right)));

/** The target working in `folder`, or in the chat's own folder without one. */
export const withRunFolder = (
  target: ChatLocalRunTarget,
  folder: ChatLocalRunFolder | undefined,
): ChatLocalRunTarget => ({
  kind: target.kind,
  harness: target.harness,
  model: target.model,
  reasoningEffort: target.reasoningEffort,
  approvals: target.approvals,
  ...(folder === undefined ? {} : { folder }),
});

/**
 * The target for a model picked under a ready harness. The permission mode
 * carries over, from stella's models too, when this harness can run in it,
 * with browser automation mapped to local Auto. Otherwise it asks. A mode
 * above the organization's ceiling falls to the highest one it allows. The
 * reasoning effort carries over when the picked model offers it, and is the
 * harness's default otherwise.
 */
export const localRunTargetFor = ({
  selected,
  option,
  model,
  maxApprovals,
}: {
  selected: ChatRunTarget;
  option: Extract<ChatLocalHarnessOption, { state: "ready" }>;
  model: string;
  maxApprovals: DesktopRunnerApprovalMode;
}): ChatLocalRunTarget => {
  // Browser automation includes typing. Never carry that as permission
  // to run local commands at the computer's most permissive level.
  const mode =
    selected.kind === "cloud" &&
    selected.approvals === AUTOMATIC_APPROVALS.cloud
      ? AUTOMATIC_APPROVALS.local
      : selected.approvals;
  const effort = selected.kind === "local" ? selected.reasoningEffort : null;
  // No such model offers no effort.
  const offered = option.models.find(
    ({ id }) => id === model,
  )?.reasoningEfforts;
  return {
    kind: "local",
    harness: option.harness,
    model,
    reasoningEffort:
      effort !== null && offered?.includes(effort) === true ? effort : null,
    // The folder stays the chat's whichever harness and model work in it.
    ...(selected.kind === "local" && selected.folder !== undefined
      ? { folder: selected.folder }
      : {}),
    approvals: approvalModeWithin({
      mode: option.approvalModes.includes(mode)
        ? mode
        : DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
      ceiling: maxApprovals,
      offered: option.approvalModes,
    }),
  };
};

/**
 * What the menu shows about permissions for the selected target: a choice of
 * modes, each with whether it can be chosen and why not; the harness's one
 * fixed behaviour when it reports a single mode, so nothing is offered that
 * would run the same way; `null` when its harness cannot take a turn. On
 * stella's models the automatic choice covers browser clicks and typing.
 */
export type PermissionView =
  | {
      type: "choice";
      modes: {
        mode: DesktopRunnerApprovalMode;
        availability: "available" | "organization" | "computer";
      }[];
    }
  | { type: "fixed"; harness: ChatLocalRunHarness };

export const permissionView = (
  selected: ChatRunTarget,
  options: readonly ChatLocalHarnessOption[],
  maxApprovals: DesktopRunnerApprovalMode,
): PermissionView | null => {
  const cloud = selected.kind === CHAT_RUN_TARGET_KIND.cloud;
  const option = cloud
    ? null
    : options.find(({ harness }) => harness === selected.harness);
  if (option !== null && option?.state !== "ready") {
    return null;
  }
  if (
    option !== null &&
    option.approvalModes.length <= 1 &&
    option.approvalModes.includes(selected.approvals)
  ) {
    return { type: "fixed", harness: option.harness };
  }
  const offered = option?.approvalModes ?? DESKTOP_RUNNER_APPROVAL_MODES;
  // A stored browser Auto still asks before typing. Show its actual scope
  // until the member changes it, including under an Auto organization cap.
  const automatic =
    cloud && (maxApprovals === "auto" || selected.approvals === "auto")
      ? "auto"
      : AUTOMATIC_APPROVALS[selected.kind];
  const choices = new Set([
    automatic,
    DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
    selected.approvals,
  ] as const);
  return {
    type: "choice",
    modes: [...choices]
      .filter((mode) => mode === selected.approvals || offered.includes(mode))
      .map((mode) => {
        if (!offered.includes(mode)) {
          return { mode, availability: "computer" };
        }
        return {
          mode,
          availability: isApprovalModeWithin(mode, maxApprovals)
            ? "available"
            : "organization",
        };
      }),
  };
};

/**
 * The target a turn should carry. A local target whose harness no longer
 * offers its model is still sent: the API refuses it with a reason the member
 * can read, rather than the page silently moving the turn to the cloud. A
 * thread whose permission mode is now above the organization's ceiling runs
 * its next turn in the highest mode the ceiling allows (and the computer
 * offers), on stella's models as on a computer.
 */
export const effectiveRunTarget = (
  target: ChatRunTarget | undefined,
  readiness?: ChatLocalRunReadiness,
  permissions: "initial" | "preserve" = "preserve",
): ChatRunTarget => {
  const chosen = target ?? CHAT_CLOUD_RUN_TARGET;
  if (readiness === undefined) {
    return chosen;
  }
  if (chosen.kind === CHAT_RUN_TARGET_KIND.cloud) {
    return cloudRunTargetWithin(
      permissions === "initial" ? AUTOMATIC_APPROVALS.cloud : chosen.approvals,
      readiness.maxApprovals,
    );
  }
  if (readiness.status !== "enabled") {
    return chosen;
  }
  const option = chatLocalHarnessOptionsFor(readiness, chosen)?.find(
    ({ harness }) => harness === chosen.harness,
  );
  const approvals = approvalModeWithin({
    mode:
      permissions === "initial" &&
      option?.state === "ready" &&
      option.approvalModes.includes(AUTOMATIC_APPROVALS.local)
        ? AUTOMATIC_APPROVALS.local
        : chosen.approvals,
    ceiling: readiness.maxApprovals,
    offered: option?.state === "ready" ? option.approvalModes : undefined,
  });
  return approvals === chosen.approvals ? chosen : { ...chosen, approvals };
};

/**
 * stella's models at `approvals`, or at the highest level `ceiling` allows
 * when it is above it.
 */
export const cloudRunTargetWithin = (
  approvals: DesktopRunnerApprovalMode,
  ceiling: DesktopRunnerApprovalMode,
): ChatCloudRunTarget =>
  chatCloudRunTarget(approvalModeWithin({ mode: approvals, ceiling }));

/**
 * Whether the thread's stored target needs the organization's ceiling read
 * before a turn: always on a computer; on stella's models only above the
 * lowest ceiling, which every organization allows.
 */
export const runTargetNeedsCeiling = (
  target: ChatRunTarget | undefined,
): boolean =>
  target !== undefined &&
  (target.kind === "local" ||
    !isApprovalModeWithin(target.approvals, CHAT_LOWEST_APPROVAL_CEILING));
