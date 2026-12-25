import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_HARNESSES,
  CHAT_RUN_TARGET_KIND,
  CHAT_RUN_TARGET_SOURCE,
  type ChatLastRunOn,
  type ChatLocalRunHarness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
  type ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";
import {
  defaultModelOf,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
} from "@stll/api-contract/desktop-runner";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import {
  type ActionPlaceDeps,
  type CloudSide,
  readCloudSide,
  settleCloudSide,
} from "@/api/lib/ai-execution/action-place";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import {
  readReportedComputers,
  type ReportedComputersDeps,
} from "@/api/lib/ai-execution/computer-availability";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import type { MemberRunner, RunOwner } from "@/api/lib/desktop-runner/store";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";

/** Whether stella's models may answer a chat, as the organization's settings say. */
export const chatCloudSide = (
  settings: Readonly<OrgSettingsForAuth>,
): CloudSide => {
  const { orgAIConfig, orgAIConfigStatus } = aiWorkSettings(settings);
  return readCloudSide({
    dataClass: "customer",
    orgAIConfig,
    orgAIConfigStatus,
    task: "chat",
  });
};

/** Where a chat's turns run, and whether the chat itself says so. */
export type ChatPlacement = {
  runTarget: ChatRunTarget;
  runTargetSource: ChatRunTargetSource;
};

/** Where a chat starts when no computer takes it, usable or not. */
const IN_CLOUD = {
  runTarget: CHAT_CLOUD_RUN_TARGET,
  runTargetSource: CHAT_RUN_TARGET_SOURCE.available,
} as const satisfies ChatPlacement;

/**
 * The harness as a turn would find it now: ready, on the connected computer a
 * turn is routed to (the one last seen). Null when it takes no turn that asks
 * before it acts, which is how a new chat starts.
 */
const readyHarness = (
  runners: readonly MemberRunner[],
  harness: ChatLocalRunHarness,
) => {
  for (const { connected, harnesses } of runners) {
    const report = connected
      ? harnesses.find(({ id }) => id === harness)
      : undefined;
    if (report?.state === "ready") {
      return report.approvalModes.includes(DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE)
        ? report
        : null;
    }
  }
  return null;
};

const localTarget = ({
  harness,
  model,
  reasoningEffort = null,
}: Pick<ChatLocalRunTarget, "harness" | "model"> &
  Partial<
    Pick<ChatLocalRunTarget, "reasoningEffort">
  >): ChatLocalRunTarget => ({
  kind: CHAT_RUN_TARGET_KIND.local,
  harness,
  model,
  approvals: DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  reasoningEffort,
});

type ChooseOnComputerOptions = {
  /** Most recently seen first. */
  runners: readonly MemberRunner[];
  lastChoice: ChatLastRunOn;
};

/**
 * The start on the member's computers: their last choice while its harness is
 * ready and offers its model, else a ready harness at its default model, the
 * one they last chose before any other. Null when none is ready.
 */
const chooseOnComputer = ({
  runners,
  lastChoice: { lastRunOn, lastRunModel, lastRunEffort },
}: ChooseOnComputerOptions): ChatPlacement | null => {
  const last =
    lastRunOn === undefined || lastRunOn === CHAT_RUN_TARGET_KIND.cloud
      ? null
      : lastRunOn;
  if (last !== null) {
    const chosen = readyHarness(runners, last)?.models.find(
      ({ id }) => id === lastRunModel,
    );
    if (chosen !== undefined) {
      return {
        runTarget: localTarget({
          harness: last,
          model: chosen.id,
          reasoningEffort:
            lastRunEffort !== undefined &&
            chosen.reasoningEfforts.includes(lastRunEffort)
              ? lastRunEffort
              : null,
        }),
        runTargetSource: CHAT_RUN_TARGET_SOURCE.lastChoice,
      };
    }
  }
  const harnesses = CHAT_LOCAL_RUN_HARNESSES.toSorted(
    (left, right) => Number(right === last) - Number(left === last),
  );
  for (const harness of harnesses) {
    const model = defaultModelOf(readyHarness(runners, harness)?.models ?? []);
    if (model !== undefined) {
      return {
        runTarget: localTarget({ harness, model: model.id }),
        runTargetSource: CHAT_RUN_TARGET_SOURCE.available,
      };
    }
  }
  return null;
};

type ReadNewChatStartOptions = {
  safeDb: SafeDb;
  owner: RunOwner;
  settings: Readonly<OrgSettingsForAuth>;
  /** The member's feature decisions, as their request read them. */
  featureAccessSnapshot: FeatureAccessSnapshot | undefined;
  /** The member's last Run on choice, as their client remembers it. */
  lastChoice: ChatLastRunOn;
  /** What an action's own decision reads; the running service's by default. */
  placeDeps?: (
    safeDb: SafeDb,
  ) => ReportedComputersDeps & Pick<ActionPlaceDeps, "readSeat">;
};

/**
 * Where a chat that holds no message and no choice of its own starts for this
 * member, in this order: their last choice if it can answer now, their
 * computer if a coding agent there is ready, stella's models. When none of
 * them can, it reads as the cloud, whose refusal says what to do next.
 *
 * This is the one place that decides it, and it is advice: a client shows it
 * and sends it with the first message, whose turn is then held to what the
 * place needs (`decideChatTurnPlace`, `routeLocalRun`), never moved.
 */
export const readNewChatStart = async ({
  safeDb,
  owner,
  settings,
  featureAccessSnapshot,
  lastChoice,
  placeDeps = actionPlaceDeps,
}: ReadNewChatStartOptions): Promise<ChatPlacement> => {
  const deps = placeDeps(safeDb);
  const cloud = await settleCloudSide(deps, chatCloudSide(settings), owner);
  if (cloud.type === "barred") {
    return IN_CLOUD;
  }
  if (
    cloud.type === "usable" &&
    lastChoice.lastRunOn === CHAT_RUN_TARGET_KIND.cloud
  ) {
    return {
      runTarget: CHAT_CLOUD_RUN_TARGET,
      runTargetSource: CHAT_RUN_TARGET_SOURCE.lastChoice,
    };
  }
  const computers = await readReportedComputers({
    deps,
    owner,
    requestFacts: {
      desktopAIActions: settings.desktopAIActions,
      featureAccessSnapshot,
    },
  });
  return computers.type === "reported"
    ? (chooseOnComputer({ runners: computers.runners, lastChoice }) ?? IN_CLOUD)
    : IN_CLOUD;
};
