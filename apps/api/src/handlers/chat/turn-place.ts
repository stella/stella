import { panic, Result } from "better-result";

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

/**
 * stella's models for the work beside a turn that is not answered by them: a
 * summary of its history, its thread's title. Without them that work is
 * skipped for the reason, and the turn goes on.
 */
export type ChatSideModels =
  | {
      type: "available";
      models: ChatCloudModels;
      /** The thread's own selection; undefined takes the chat default. */
      modelId: string | undefined;
    }
  | { type: "unavailable"; reason: HandlerError };

/** A turn a harness on the member's computer answers. */
type ComputerTurnPlace = { type: "computer"; sideModels: ChatSideModels };

/** A consult whose every participant answers on the member's computers. */
type LocalConsultTurnPlace = {
  type: "local_consult";
  consult: ChatLocalConsultRequest;
  sideModels: ChatSideModels;
};

/** A turn stella's models answer, on the budget lane that admitted it. */
export type CloudTurnPlace = CloudTurnModel & {
  type: "cloud";
  models: ChatCloudModels;
};

/** A turn answered on the member's computers alone. */
export type LocalTurnPlace = ComputerTurnPlace | LocalConsultTurnPlace;

/**
 * Where a turn is answered, decided before anything about it is stored. Only
 * a cloud turn holds models to answer it with, so what a turn on a computer
 * runs through cannot ask for one.
 */
export type ChatTurnPlace = LocalTurnPlace | CloudTurnPlace;

/** The models the organization's settings allow a chat, or why they do not. */
export const admitChatCloudModels = (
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

export const chatSideModelsOf = ({
  admitted,
  thread,
}: {
  admitted: Result<ChatCloudModels, HandlerError>;
  thread: ChatThreadModelSelection;
}): ChatSideModels =>
  Result.isError(admitted)
    ? { type: "unavailable", reason: admitted.error }
    : {
        type: "available",
        models: admitted.value,
        modelId: resolveEffectiveChatModelSelection({
          devModelId: undefined,
          threadChatModel: thread.chatModel,
          threadReasoningEffort: thread.chatReasoningEffort,
          orgAIConfig: admitted.value.orgAIConfig,
        }).modelId,
      };

/** What the work beside a turn runs on, wherever the turn itself is answered. */
export const chatSideModelsOfPlace = (place: ChatTurnPlace): ChatSideModels =>
  place.type === "cloud"
    ? { type: "available", models: place.models, modelId: place.modelId }
    : place.sideModels;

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

type DecideChatTurnPlaceOptions = {
  consult: ChatConsultRequest | undefined;
  devModelId: string | undefined;
  getOrgAISettings: () => Promise<Readonly<OrgSettingsForAuth>>;
  organizationId: SafeId<"organization">;
  runMode: ChatRunMode | undefined;
  runTarget: ChatRunTarget;
  safeDb: SafeDb;
  thread: ChatThreadModelSelection;
  userId: SafeId<"user">;
};

/**
 * Decide where the turn is answered, then hold it to what that place needs.
 * A cloud turn needs a model the organization may use, and a budget for it. A
 * turn on a computer spends neither: missing or unreadable AI settings leave
 * it without the work stella's models do beside it, never without an answer.
 */
export const decideChatTurnPlace = async ({
  consult,
  devModelId,
  getOrgAISettings,
  organizationId,
  runMode,
  runTarget,
  safeDb,
  thread,
  userId,
}: DecideChatTurnPlaceOptions): Promise<
  Result<ChatTurnPlace, HandlerError | SafeDbError>
> => {
  const onComputer = runTarget.kind === CHAT_RUN_TARGET_KIND.local;
  if (onComputer && consult !== undefined) {
    return Result.err(
      new HandlerError({
        ...CONSULT_LOCAL_TARGET_CONFLICT,
        status: 422,
      }),
    );
  }
  const settings = await getOrgAISettings();
  const admitted = admitChatCloudModels(settings);
  const budget = { organizationId, safeDb, userId };

  if (onComputer) {
    const seat = await requireMemberAIAccess({ settings, ...budget });
    if (Result.isError(seat)) {
      return Result.err(seat.error);
    }
    return Result.ok({
      type: "computer",
      sideModels: await admitSideModels({ admitted, thread, ...budget }),
    });
  }
  // The agent sandbox runs on stella, whoever its consult names.
  if (runMode !== CHAT_RUN_MODE.agent && isAllLocalConsultRequest(consult)) {
    return Result.ok({
      type: "local_consult",
      consult,
      sideModels: await admitSideModels({ admitted, thread, ...budget }),
    });
  }

  if (Result.isError(admitted)) {
    return Result.err(admitted.error);
  }
  const models = admitted.value;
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
    ...budget,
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
    ...budget,
  });
  return model.map((resolved) => ({ type: "cloud", models, ...resolved }));
};

type MemberBudget = Pick<
  AdmitBudgetOptions,
  "organizationId" | "safeDb" | "userId"
>;

const admitSideModels = async ({
  admitted,
  thread,
  ...budget
}: MemberBudget &
  Parameters<typeof chatSideModelsOf>[0]): Promise<ChatSideModels> => {
  if (Result.isError(admitted)) {
    return chatSideModelsOf({ admitted, thread });
  }
  const lane = await admitChatBudget({
    models: admitted.value,
    routesLane: false,
    ...budget,
  });
  return chatSideModelsOf({
    admitted: lane.map(() => admitted.value),
    thread,
  });
};

/**
 * A member the organization does not admit to AI work runs none on their own
 * computer either. Settings that could not be read say nothing about the
 * member, so the seat is then read by itself.
 */
const requireMemberAIAccess = async ({
  organizationId,
  safeDb,
  settings,
  userId,
}: MemberBudget & {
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
