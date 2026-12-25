import { panic, Result } from "better-result";

import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_HARNESSES,
  CHAT_PLACE_CHOICE,
  CHAT_RUN_TARGET_KIND,
  CHAT_RUN_TARGET_SOURCE,
  type ChatLastRunOn,
  type ChatLocalRunHarness,
  type ChatLocalRunTarget,
  type ChatPlaceChoice,
  type ChatRunTarget,
  type ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";
import {
  defaultModelOf,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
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
import { readChatLastRunOn } from "@/api/lib/chat/last-run-on";
import type { AgentOnComputer } from "@/api/lib/chat/run-target";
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

type ReadyHarnessReport = Extract<
  DesktopRunnerHarnessReport,
  { state: "ready" }
>;
type LastChoiceOnComputer = Extract<ChatLastRunOn, { kind: "local" }>;

/** The last choice as its harness offers it now; null: its model is gone. */
const offeredLastChoice = (
  { models }: Pick<ReadyHarnessReport, "models">,
  last: LastChoiceOnComputer,
): LastChoiceOnComputer | null => {
  const offered = models.find(({ id }) => id === last.model);
  return offered === undefined
    ? null
    : {
        ...last,
        reasoningEffort:
          last.reasoningEffort !== null &&
          offered.reasoningEfforts.includes(last.reasoningEffort)
            ? last.reasoningEffort
            : null,
      };
};

type AgentOnComputerOptions = {
  /** The only computer it may run on; any of theirs when left out. */
  desktopId?: string | undefined;
  harness: ChatLocalRunHarness;
  lastChoice: ChatLastRunOn | null;
  /** Most recently seen first. */
  runners: readonly MemberRunner[];
};

/**
 * `harness` with the model a turn that names only the harness runs: the
 * member's last choice of it, else its default, on a connected computer
 * before any other. While no computer offers it, their last choice stands, so
 * routing says what keeps the turn; without one, the answer here does.
 */
export const agentOnComputer = ({
  desktopId,
  harness,
  lastChoice,
  runners,
}: AgentOnComputerOptions): AgentOnComputer => {
  const last =
    lastChoice?.kind === CHAT_RUN_TARGET_KIND.local &&
    lastChoice.harness === harness
      ? lastChoice
      : null;
  const reportsWhere = (isConnected: boolean) =>
    runners
      .filter(
        (runner) =>
          runner.connected === isConnected &&
          (desktopId === undefined || runner.desktopId === desktopId),
      )
      .flatMap(({ harnesses }) => harnesses)
      .filter(({ id }) => id === harness);
  const connected = reportsWhere(true);
  const ready = [...connected, ...reportsWhere(false)].find(
    (report): report is ReadyHarnessReport => report.state === "ready",
  );
  if (ready !== undefined) {
    const { approvalModes } = ready;
    const offered = last === null ? null : offeredLastChoice(ready, last);
    if (offered !== null) {
      return { type: "found", agent: offered, approvalModes };
    }
    const model =
      defaultModelOf(ready.models) ??
      panic("A ready harness reports at least one model");
    return {
      type: "found",
      agent: {
        kind: CHAT_RUN_TARGET_KIND.local,
        harness,
        model: model.id,
        reasoningEffort: null,
      },
      approvalModes,
    };
  }
  if (last !== null) {
    return { type: "found", agent: last, approvalModes: null };
  }
  const report = connected.at(0);
  return report === undefined
    ? { type: "not-reported" }
    : { type: "not-ready", report };
};

type ChooseOnComputerOptions = {
  /** Most recently seen first. */
  runners: readonly MemberRunner[];
  lastChoice: ChatLastRunOn | null;
};

/**
 * The start on the member's computers: their last choice while its harness is
 * ready and offers its model, else a ready harness at its default model, the
 * one they last chose before any other. Null when none is ready.
 */
const chooseOnComputer = ({
  runners,
  lastChoice,
}: ChooseOnComputerOptions): ChatPlacement | null => {
  const last =
    lastChoice?.kind === CHAT_RUN_TARGET_KIND.local ? lastChoice : null;
  if (last !== null) {
    const report = readyHarness(runners, last.harness);
    const chosen = report === null ? null : offeredLastChoice(report, last);
    if (chosen !== null) {
      return {
        runTarget: localTarget(chosen),
        runTargetSource: CHAT_RUN_TARGET_SOURCE.lastChoice,
      };
    }
  }
  const harnesses =
    last === null
      ? CHAT_LOCAL_RUN_HARNESSES
      : new Set([last.harness, ...CHAT_LOCAL_RUN_HARNESSES]);
  for (const harness of harnesses) {
    const report = readyHarness(runners, harness);
    const model = report === null ? undefined : defaultModelOf(report.models);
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
  /** Whether the client that asks lets the member change the place. */
  placeChoice: ChatPlaceChoice;
  /** What an action's own decision reads; the running service's by default. */
  placeDeps?: (
    safeDb: SafeDb,
  ) => ReportedComputersDeps & Pick<ActionPlaceDeps, "readSeat">;
};

/** Where a new chat starts, and the choice it was decided on. */
export type NewChatStart = ChatPlacement & {
  /** The member's last Run on choice, taken or not; null: never chose. */
  lastRunOn: ChatLastRunOn | null;
};

/**
 * Where a chat that holds no message and no choice of its own starts for this
 * member, in this order: their last choice if it can answer now, their
 * computer if a coding agent there is ready, stella's models. A client that
 * offers no choice of place starts on a computer nobody chose only when no
 * cloud model can answer. When nothing answers now, it is the computer whose
 * agent would be ready were it connected, else the cloud, and that place's
 * refusal says what to do next.
 *
 * This is the one place that decides it, and it is advice: a client shows it
 * and sends it with the first message, whose turn is then held to what the
 * place needs (`decideChatTurnPlace`, `routeLocalRun`), never moved.
 */
export const readNewChatStart = async (
  options: ReadNewChatStartOptions,
): Promise<Result<NewChatStart, SafeDbError>> =>
  await Result.gen(async function* () {
    const lastRunOn = yield* Result.await(
      options.safeDb(async (tx) => await readChatLastRunOn(tx, options.owner)),
    );
    return Result.ok({
      ...(await placeNewChat(options, lastRunOn)),
      lastRunOn,
    });
  });

const placeNewChat = async (
  {
    safeDb,
    owner,
    settings,
    featureAccessSnapshot,
    placeChoice,
    placeDeps = actionPlaceDeps,
  }: ReadNewChatStartOptions,
  lastChoice: ChatLastRunOn | null,
): Promise<ChatPlacement> => {
  const deps = placeDeps(safeDb);
  const cloud = await settleCloudSide(deps, chatCloudSide(settings), owner);
  if (cloud.type === "barred") {
    return IN_CLOUD;
  }
  if (cloud.type === "usable") {
    if (lastChoice?.kind === CHAT_RUN_TARGET_KIND.cloud) {
      return {
        runTarget: CHAT_CLOUD_RUN_TARGET,
        runTargetSource: CHAT_RUN_TARGET_SOURCE.lastChoice,
      };
    }
    if (lastChoice === null && placeChoice === CHAT_PLACE_CHOICE.none) {
      return IN_CLOUD;
    }
  }
  const computers = await readReportedComputers({
    deps,
    owner,
    requestFacts: {
      desktopAIActions: settings.desktopAIActions,
      featureAccessSnapshot,
    },
  });
  if (computers.type !== "reported") {
    return IN_CLOUD;
  }
  const { runners } = computers;
  const ready = chooseOnComputer({ runners, lastChoice });
  if (ready !== null || cloud.type === "usable") {
    return ready ?? IN_CLOUD;
  }
  // As each computer last reported: what connecting it would give.
  const connected = runners.map((runner) => ({ ...runner, connected: true }));
  return chooseOnComputer({ runners: connected, lastChoice }) ?? IN_CLOUD;
};
