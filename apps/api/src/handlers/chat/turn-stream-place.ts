import { panic, type Result } from "better-result";

import type { StellaSandboxRunInput } from "@stll/agent-engine";
import type { ChatSendRequest } from "@stll/api-contract/chat";
import type {
  ChatConsultRequest,
  ChatLocalConsultRequest,
} from "@stll/api-contract/chat-consult";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { ChatRunMode } from "@/api/handlers/chat/chat-schema";
import type { LocalChatRun } from "@/api/handlers/chat/local-run-chunks";
import { LOCAL_RUN_MCP_MODE } from "@/api/handlers/chat/local-run-plan";
import type {
  LocalConsultAuditRecord,
  LocalConsultToolRunConfig,
} from "@/api/handlers/chat/multi-model-consult-local";
import type {
  ChatTurnPlace,
  CloudTurnPlace,
} from "@/api/handlers/chat/turn-place";
import { readDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { readLocalRunNetworkPolicy } from "@/api/lib/chat/local-run-network-policy";
import {
  CHAT_THREAD_RUN_TARGETS,
  type ChatThreadWriteAccess,
} from "@/api/lib/chat/thread-access";
import type { MessageFileAttachment } from "@/api/lib/desktop-runner/control";
import {
  type FeatureAccessSnapshot,
  isFeatureEnabled,
} from "@/api/lib/feature-access/policy";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { getMcpResourceUrl } from "@/api/mcp/constants";

/** Org policy, attachments, tool-run config and audit of a consult's local participants. */
export type ChatConsultParticipants = {
  attachments?: readonly MessageFileAttachment[] | undefined;
  localAgentsEnabled: boolean;
  readDesktopAIActionPolicy: () => Promise<Result<string, unknown>>;
  toolRun?: LocalConsultToolRunConfig | undefined;
  recordAudit?: (record: LocalConsultAuditRecord) => Promise<void> | void;
};

/**
 * What answers a turn once it is stored: a turn's place (`ChatTurnPlace`)
 * with what runs it there. stella's models, and every setting one is chosen
 * by, are the cloud place's alone.
 */
export type ChatStreamPlace =
  | {
      type: "computer";
      /**
       * The harness on the member's computer. Its chunks replace the model's;
       * everything after the source (storing, the run log, approvals) is the
       * same as for a cloud turn.
       */
      run: LocalChatRun;
    }
  | {
      type: "local_consult";
      consult: ChatLocalConsultRequest;
      participants: ChatConsultParticipants;
    }
  | (CloudTurnPlace & {
      /**
       * Explicit per-turn execution mode from the request (`body.runMode`).
       * `"agent"` opts this turn into an agent-sandbox run; undefined (the
       * default for every normal chat) keeps the server-side model path.
       * Gating the sandbox plan on this makes it structurally impossible for a
       * normal/BYOK chat to be rerouted just because the sandbox engine is
       * enabled.
       */
      runMode: ChatRunMode | undefined;
      sandboxRun: StellaSandboxRunInput | undefined;
      /** One-shot multi-model consult; never persisted on the thread. */
      consult?:
        | { asked: ChatConsultRequest; participants: ChatConsultParticipants }
        | undefined;
    });

type ChatStreamPlaceOptions = {
  localRun: LocalChatRun | undefined;
  participants: () => ChatConsultParticipants;
  place: ChatTurnPlace;
  body: Pick<ChatSendRequest, "consult" | "runMode">;
  sandboxRun: StellaSandboxRunInput | undefined;
};

export const chatStreamPlaceOf = ({
  localRun,
  participants,
  place,
  body: { consult, runMode },
  sandboxRun,
}: ChatStreamPlaceOptions): ChatStreamPlace => {
  switch (place.type) {
    case "computer":
      return {
        type: "computer",
        run: localRun ?? panic("A turn on a computer has no run there"),
      };
    case "local_consult":
      return {
        type: "local_consult",
        consult: place.consult,
        participants: participants(),
      };
    case "cloud":
      return {
        ...place,
        runMode,
        sandboxRun,
        ...(consult === undefined
          ? {}
          : { consult: { asked: consult, participants: participants() } }),
      };
    default:
      place satisfies never;
      return panic("Unhandled chat turn place");
  }
};

const LOCAL_CONSULT_AUDIT_FAILED = failureSink({
  event: "chat.local_consult.audit_failed",
  expected: [],
});

type ChatConsultParticipantsOptions = {
  accessibleWorkspaceIds: readonly SafeId<"workspace">[];
  attachments: readonly MessageFileAttachment[];
  featureAccessSnapshot: FeatureAccessSnapshot;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  runTargets: ChatThreadWriteAccess["runTargets"];
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

export const chatConsultParticipants = ({
  accessibleWorkspaceIds,
  attachments,
  featureAccessSnapshot,
  organizationId,
  recordAuditEvent,
  runTargets,
  safeDb,
  threadId,
  userId,
  workspaceId,
}: ChatConsultParticipantsOptions): ChatConsultParticipants => ({
  attachments,
  localAgentsEnabled:
    runTargets !== CHAT_THREAD_RUN_TARGETS.cloudOnly &&
    isFeatureEnabled(featureAccessSnapshot, DESKTOP_RUNNER_FEATURE_ID, {
      organizationId,
      userId,
    }),
  readDesktopAIActionPolicy: async () =>
    await readDesktopAIActionPolicy(safeDb, organizationId),
  toolRun: {
    mcp: { serverName: "stella", url: getMcpResourceUrl(LOCAL_RUN_MCP_MODE) },
    workspaceIds: accessibleWorkspaceIds,
    readNetworkPolicy: async () =>
      await readLocalRunNetworkPolicy(safeDb, organizationId),
  },
  recordAudit: async (record) => {
    const recorded = await safeDb(async (tx) => {
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
        resourceId: threadId,
        workspaceId,
        metadata: { localConsult: record },
      });
    });
    if (recorded.isErr()) {
      observeFailure(recorded.error, {
        sink: LOCAL_CONSULT_AUDIT_FAILED,
        ctx: { threadId },
      });
    }
  },
});
