import { panic, Result } from "better-result";

import { CHAT_INPUT_REFUSAL_CODE } from "@stll/api-contract";
import {
  type ChatConsultRequest,
  type ChatLocalConsultRequest,
  isAllLocalConsultRequest,
} from "@stll/api-contract/chat-consult";
import {
  CHAT_RUN_TARGET_KIND,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { AgentSandboxApprovals } from "@/api/handlers/chat/chat-sandbox-plan";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
} from "@/api/handlers/chat/chat-schema";
import {
  type ChatThreadModelSelection,
  type CloudTurnModel,
  resolveCloudTurnModel,
} from "@/api/handlers/chat/cloud-turn-model";
import { CONSULT_LOCAL_TARGET_CONFLICT } from "@/api/handlers/chat/multi-model-consult";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  memberAIAccessError,
  memberAssignmentRequiredError,
  storedAIConfigUnreadableError,
} from "@/api/lib/ai-config-response";
import { authorizeHandlerUsageLane } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resolveEffectiveChatModelSelection } from "@/api/lib/chat-model-selection";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import {
  requireTanStackAIAvailableForTask,
  validateTanStackDevModelOverride,
} from "@/api/lib/tanstack-ai-models";
import type { UsageLaneDecision } from "@/api/lib/usage/lane-routing";
import { memberMayUseAI } from "@/api/lib/usage/member-capacity";

/** stella's own models, as the organization's settings allow them. */
export type ChatCloudModels = {
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  promptCachingEnabled: boolean;
};

const BUDGETED = Symbol("chat-side-models");

/**
 * stella's models for the work beside a turn that is not answered by them: a
 * summary of its history, its thread's title. Without them that work is
 * skipped for the reason, and the turn goes on. Only this module builds the
 * available ones, once a budget admitted them (`admitChatSideModels`, or the
 * cloud turn's own lane), so work beside a turn that skips the budget does
 * not compile.
 */
export type ChatSideModels =
  | {
      type: "available";
      models: ChatCloudModels;
      /** The thread's own selection; undefined takes the chat default. */
      modelId: string | undefined;
      readonly [BUDGETED]: true;
    }
  | { type: "unavailable"; reason: HandlerError };

/** A turn a harness on the member's computer answers. */
type ComputerTurn = { type: "computer" };

/** A consult whose every participant answers on the member's computers. */
type LocalConsultTurn = {
  type: "local_consult";
  consult: ChatLocalConsultRequest;
};

/** A turn answered on stella, by its models or in the agent sandbox. */
type StellaTurn = {
  type: "cloud";
  /** The level the sandbox runs at; null for a turn that asks for none. */
  sandbox: { approvals: AgentSandboxApprovals } | null;
};

/** A turn stella's models answer, on the budget lane that admitted it. */
export type CloudTurnPlace = CloudTurnModel & {
  type: "cloud";
  models: ChatCloudModels;
};

/**
 * Where a turn is answered, decided before anything about it is stored. Only
 * a cloud turn holds models to answer it with, so what a turn on a computer
 * runs through cannot ask for one.
 */
export type ChatTurnPlace = {
  /** What the work beside the turn runs on, wherever it is answered. */
  sideModels: ChatSideModels;
} & (ComputerTurn | LocalConsultTurn | (CloudTurnPlace & StellaTurn));

/** The models the organization's settings allow a chat, or why they do not. */
const admitChatCloudModels = (
  settings: Readonly<OrgSettingsForAuth>,
): Result<ChatCloudModels, HandlerError> => {
  if (settings.orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
    return Result.err(storedAIConfigUnreadableError());
  }
  const {
    managedAIResidency,
    orgAIConfig,
    orgAIConfigStatus,
    promptCachingEnabled,
  } = settings;
  return requireTanStackAIAvailableForTask({
    dataClass: "customer",
    configStatus: orgAIConfigStatus,
    orgConfig: orgAIConfig,
    task: "chat",
  }).map(() => ({ managedAIResidency, orgAIConfig, promptCachingEnabled }));
};

/** The work beside a turn that stella's models do. */
type ChatSideWork = "compaction-mark" | "history-summary" | "thread-title";

/** Record that work beside a turn was skipped because no model may do it. */
export const recordSkippedSideWork = ({
  reason,
  threadId,
  work,
}: {
  reason: HandlerError;
  threadId: SafeId<"chatThread">;
  work: ChatSideWork;
}): void => {
  logger.info("chat.side_work.skipped", {
    "chat.side_work": work,
    "error.code": reason.code ?? String(reason.status),
    threadId,
  });
};

type AdmitBudgetOptions = {
  models: ChatCloudModels;
  organizationId: SafeId<"organization">;
  /** Whether the work may settle against the member's own budget lane. */
  routesLane: boolean;
  safeDb: SafeDb;
  userId: SafeId<"user">;
};

/** The budget lane chat work on stella's models settles against. */
const admitChatBudget = async ({
  models: { orgAIConfig },
  organizationId,
  routesLane,
  safeDb,
  userId,
}: AdmitBudgetOptions): Promise<Result<UsageLaneDecision, HandlerError>> => {
  const authorized = await authorizeHandlerUsageLane({
    metering: routesLane
      ? { actionType: "chat", laneRouting: true }
      : { actionType: "chat" },
    organizationId,
    orgAIConfig,
    workspaceId: null,
    userId,
    safeDb,
  });
  return Result.isError(authorized)
    ? Result.err(authorized.error)
    : Result.ok(
        await authorized.value.execute(
          async (lane) => await Promise.resolve(lane),
        ),
      );
};

type ChatMember = Pick<
  AdmitBudgetOptions,
  "organizationId" | "safeDb" | "userId"
>;

type AdmitChatSideModelsOptions = ChatMember & {
  settings: Readonly<OrgSettingsForAuth>;
  thread: ChatThreadModelSelection;
};

/**
 * stella's models for the work beside a turn they do not answer: what the
 * organization's settings allow, on the budget it shares.
 */
export const admitChatSideModels = async ({
  settings,
  thread,
  ...member
}: AdmitChatSideModelsOptions): Promise<ChatSideModels> => {
  const admitted = admitChatCloudModels(settings);
  if (Result.isError(admitted)) {
    return { type: "unavailable", reason: admitted.error };
  }
  const models = admitted.value;
  const lane = await admitChatBudget({ models, routesLane: false, ...member });
  if (Result.isError(lane)) {
    return { type: "unavailable", reason: lane.error };
  }
  return {
    type: "available",
    models,
    modelId: resolveEffectiveChatModelSelection({
      devModelId: undefined,
      threadChatModel: thread.chatModel,
      threadReasoningEffort: thread.chatReasoningEffort,
      orgAIConfig: models.orgAIConfig,
    }).modelId,
    [BUDGETED]: true,
  };
};

type DecideChatTurnPlaceOptions = ChatMember & {
  consult: ChatConsultRequest | undefined;
  devModelId: string | undefined;
  getOrgAISettings: () => Promise<Readonly<OrgSettingsForAuth>>;
  runMode: ChatRunMode | undefined;
  runTarget: ChatRunTarget;
  thread: ChatThreadModelSelection;
};

/** The place a send asks for, before anything admits its turn there. */
const requestedPlace = ({
  consult,
  runMode,
  runTarget,
}: Pick<
  DecideChatTurnPlaceOptions,
  "consult" | "runMode" | "runTarget"
>): Result<ComputerTurn | LocalConsultTurn | StellaTurn, HandlerError> => {
  if (runTarget.kind === CHAT_RUN_TARGET_KIND.local) {
    return consult === undefined
      ? Result.ok({ type: "computer" })
      : Result.err(new HandlerError(CONSULT_LOCAL_TARGET_CONFLICT));
  }
  if (runMode !== CHAT_RUN_MODE.agent) {
    return Result.ok(
      isAllLocalConsultRequest(consult)
        ? { type: "local_consult", consult }
        : { type: "cloud", sandbox: null },
    );
  }
  // The agent sandbox runs on stella, whoever its consult names.
  const { approvals } = runTarget;
  return approvals === "plan"
    ? Result.err(
        new HandlerError({
          status: 422,
          code: CHAT_INPUT_REFUSAL_CODE.agentRunAtPlan,
          message:
            "An agent run changes data, and this chat is at Plan. Choose Ask and send the message again.",
        }),
      )
    : Result.ok({ type: "cloud", sandbox: { approvals } });
};

/** The place asked for, a cloud turn with the models it may be answered by. */
type PlaceToAnswer =
  | ComputerTurn
  | LocalConsultTurn
  | (StellaTurn & Pick<CloudTurnPlace, "models">);

/**
 * Decide where the turn is answered, then hold it to what that place needs.
 * Every place needs a member the organization admits to AI work. A cloud turn
 * also needs a model the organization may use, and a budget for it. A turn on
 * a computer spends neither: missing or unreadable AI settings leave it
 * without the work stella's models do beside it, never without an answer.
 */
export const decideChatTurnPlace = async ({
  consult,
  devModelId,
  getOrgAISettings,
  runMode,
  runTarget,
  thread,
  ...member
}: DecideChatTurnPlaceOptions): Promise<
  Result<ChatTurnPlace, HandlerError | SafeDbError>
> => {
  const requested = requestedPlace({ consult, runMode, runTarget });
  if (Result.isError(requested)) {
    return Result.err(requested.error);
  }
  const asked = requested.value;
  const settings = await getOrgAISettings();
  // A cloud turn says first what keeps stella's models from it.
  const place: Result<PlaceToAnswer, HandlerError> =
    asked.type === "cloud"
      ? admitChatCloudModels(settings).map((models) => ({
          type: "cloud",
          sandbox: asked.sandbox,
          models,
        }))
      : Result.ok(asked);
  if (Result.isError(place)) {
    return Result.err(place.error);
  }
  // Before the places part, so a new one is held to the seat as well.
  const seat = await requireMemberAIAccess({ settings, ...member });
  if (Result.isError(seat)) {
    return Result.err(seat.error);
  }
  switch (place.value.type) {
    case "computer":
    case "local_consult":
      return Result.ok({
        ...place.value,
        sideModels: await admitChatSideModels({ settings, thread, ...member }),
      });
    case "cloud":
      return await decideCloudTurnPlace({
        devModelId,
        models: place.value.models,
        runMode,
        sandbox: place.value.sandbox,
        thread,
        ...member,
      });
    default:
      place.value satisfies never;
      return panic("Unhandled chat turn place");
  }
};

/** The model a cloud turn runs on, on the budget lane that admits it. */
const decideCloudTurnPlace = async ({
  devModelId,
  models,
  runMode,
  sandbox,
  thread,
  ...member
}: ChatMember &
  Pick<DecideChatTurnPlaceOptions, "devModelId" | "runMode" | "thread"> &
  Pick<StellaTurn, "sandbox"> & {
    models: ChatCloudModels;
  }): Promise<Result<ChatTurnPlace, HandlerError | SafeDbError>> => {
  if (devModelId !== undefined) {
    const override = validateTanStackDevModelOverride(
      devModelId,
      models.orgAIConfig,
    );
    if (Result.isError(override)) {
      return Result.err(override.error);
    }
  }
  const usageLane = await admitChatBudget({
    models,
    routesLane: true,
    ...member,
  });
  if (Result.isError(usageLane)) {
    return Result.err(usageLane.error);
  }
  const model = await resolveCloudTurnModel({
    devModelId,
    orgAIConfig: models.orgAIConfig,
    runMode,
    thread,
    usageLane: usageLane.value,
    ...member,
  });
  return model.map((resolved) => ({
    type: "cloud",
    sandbox,
    models,
    ...resolved,
    // The turn's own lane admitted them.
    sideModels: {
      type: "available",
      models,
      modelId: resolved.modelId,
      [BUDGETED]: true,
    },
  }));
};

/**
 * A member the organization does not admit to AI work runs none anywhere, on
 * their own computer either. Settings that could not be read say nothing about
 * the member, so the seat is then read by itself.
 */
const requireMemberAIAccess = async ({
  organizationId,
  safeDb,
  settings,
  userId,
}: ChatMember & {
  settings: Readonly<OrgSettingsForAuth>;
}): Promise<Result<void, HandlerError | SafeDbError>> => {
  const { orgAIConfigStatus } = settings;
  switch (orgAIConfigStatus) {
    case ORG_AI_CONFIG_STATUS.ok:
    case ORG_AI_CONFIG_STATUS.ownKeyRequired:
    case ORG_AI_CONFIG_STATUS.memberAssignmentRequired: {
      const refused = memberAIAccessError(orgAIConfigStatus);
      return refused === null ? Result.ok(undefined) : Result.err(refused);
    }
    case ORG_AI_CONFIG_STATUS.unreadable: {
      const admitted = await safeDb(
        async (tx) => await memberMayUseAI(tx, organizationId, userId),
      );
      if (Result.isError(admitted)) {
        return Result.err(admitted.error);
      }
      return admitted.value
        ? Result.ok(undefined)
        : Result.err(memberAssignmentRequiredError());
    }
    default:
      orgAIConfigStatus satisfies never;
      return panic("Unhandled organization AI settings status");
  }
};
