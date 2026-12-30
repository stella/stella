import { Result } from "better-result";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { agentPermissionLimitOf } from "@stll/api-contract/chat-agent-permissions";
import {
  CHAT_LOCAL_RUN_REFUSAL,
  CHAT_LOWEST_APPROVAL_CEILING,
  CHAT_RUN_TARGET_KIND,
  type ChatLocalRunHarness,
  type ChatRunTarget,
  isApprovalModeWithin,
  isChatLocalRunHarness,
} from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";
import type { LocalRunNetworkPolicy } from "@stll/api-contract/local-run-network";

import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  createLocalChatRun,
  type LocalChatRun,
  type LocalRunContext,
  type LocalRunSteeredQueue,
  type StoredAgentPermission,
} from "@/api/handlers/chat/local-run-chunks";
import type { SafeId } from "@/api/lib/branded-types";
import type { readLocalRunSettings } from "@/api/lib/chat/local-run-settings";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import {
  type DatabaseError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import {
  type FeatureAccessSnapshot,
  isFeatureEnabled,
} from "@/api/lib/feature-access/policy";
import { getMcpResourceUrl, type McpMode } from "@/api/mcp/constants";

/** The MCP server name a local run reaches the workspace through. */
const MCP_SERVER_NAME = "stella";

/**
 * The MCP surface a local run is handed. The run's prompt lists the skill
 * tools this surface serves its token (`local-run-skills.ts`), so both read
 * this one value.
 */
export const LOCAL_RUN_MCP_MODE = "default" satisfies McpMode;

export type ResolveChatLocalRunOptions = {
  runTarget: ChatRunTarget | undefined;
  /** Whether the turn also asked for the agent sandbox. */
  agentSandboxRequested: boolean;
  /** Whether the turn resumes a paused run, which a local turn never is. */
  resumesPausedRun: boolean;
  featureAccessSnapshot: FeatureAccessSnapshot;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  chatThreadId: SafeId<"chatThread">;
  workspaceIds: readonly SafeId<"workspace">[];
  /**
   * The most the organization lets a run do without asking, read when a cloud
   * turn exceeds the lowest ceiling so a lowered ceiling holds the next turn.
   */
  readApprovalCeiling: () => Promise<
    Result<DesktopRunnerApprovalMode, SafeDbError>
  >;
  /**
   * The three organization settings that govern starting a local run (desktop
   * AI action policy, approval ceiling, and network policy), read together in
   * one snapshot when a local turn starts.
   */
  readLocalRunSettings: () => ReturnType<typeof readLocalRunSettings>;
  /**
   * The member's website approvals (`browser-site-grants`), read when the
   * turn starts: the run's browser steps on those websites follow them.
   */
  readBrowserSiteGrants: () => Promise<Result<readonly string[], SafeDbError>>;
  /**
   * What the member lets the agents on their computers do without asking,
   * read when the turn starts.
   */
  readAgentPermissions: () => Promise<
    Result<readonly StoredAgentPermission[], SafeDbError>
  >;
  /**
   * Audits a turn refused because its harness could not keep to the
   * organization's network policy.
   */
  auditNetworkRefusal: (refusal: {
    harness: ChatLocalRunHarness;
    network: LocalRunNetworkPolicy["mode"];
  }) => Promise<void>;
  /** The thread's queue, for the run's reports on queued messages it steered. */
  steeredQueue: LocalRunSteeredQueue;
  /** The gateway control; the process's own by default. */
  runtime?: { control: DesktopRunnerControl; runBell: DesktopRunnerRunBell };
};

/**
 * The chat thread of the member's run that is still going, for what the run's
 * own token may write: the run's row names the thread, never the request.
 */
export const readOpenLocalRunThread = async (
  options: Parameters<DesktopRunnerControl["readOpenRunChatThread"]>[0],
  runtime: Pick<
    ReturnType<typeof getDesktopRunnerControl>,
    "control"
  > = getDesktopRunnerControl(),
) => await runtime.control.readOpenRunChatThread(options);

const refuse = (
  status: 400 | 403,
  code: (typeof CHAT_LOCAL_RUN_REFUSAL)[keyof typeof CHAT_LOCAL_RUN_REFUSAL],
  message: string,
) => Result.err(new HandlerError({ status, code, message }));

export const resolveLocalRunControl = (
  runtime?: Pick<ReturnType<typeof getDesktopRunnerControl>, "control">,
): ReturnType<typeof getDesktopRunnerControl>["control"] =>
  (runtime ?? getDesktopRunnerControl()).control;

/**
 * Refuses an answer given again that would run on a computer: its agent starts
 * from a message, and accepting such a turn drops the history the answer
 * replaces. Asked before the answer is checked against its question, which a
 * computer's turn would refuse as an answer that does not fit.
 */
export const refuseAnswerAgainOnComputer = ({
  answersAgain,
  runTarget,
}: {
  answersAgain: boolean;
  runTarget: ChatRunTarget;
}): Result<void, HandlerError<400>> =>
  answersAgain && runTarget.kind === CHAT_RUN_TARGET_KIND.local
    ? Result.err(
        new HandlerError({
          status: 400,
          code: AI_FAILURE_CODES.local_runner_harness_unavailable,
          message:
            "A run on your computer cannot start from an answer given again.",
        }),
      )
    : Result.ok(undefined);

/**
 * Check that a turn bound for the member's computer may be asked for at all,
 * before anything about it is stored: the request does not also ask for the
 * agent sandbox, local runs are enabled for the member, the organization lets
 * AI run on members' computers, and the approval mode is within the
 * organization's ceiling. These depend on the request and the
 * member alone, so a refusal here repeats however often it is sent.
 *
 * Which computer takes the turn is decided once the turn is stored, as its
 * run starts (`routeLocalRun`): a computer that cannot take it ends the turn
 * as a failed turn the member reads on every client. The turn never falls
 * back to stella's own models. A local turn is never resumed: its run's
 * requests are answered beside it.
 */
export const resolveChatLocalRun = async ({
  runTarget,
  agentSandboxRequested,
  resumesPausedRun,
  featureAccessSnapshot,
  userId,
  organizationId,
  chatThreadId,
  workspaceIds,
  readApprovalCeiling,
  readLocalRunSettings,
  readBrowserSiteGrants,
  readAgentPermissions,
  auditNetworkRefusal,
  steeredQueue,
  runtime = getDesktopRunnerControl(),
}: ResolveChatLocalRunOptions): Promise<
  Result<LocalChatRun | undefined, HandlerError | SafeDbError>
> => {
  if (runTarget === undefined) {
    return Result.ok(undefined);
  }
  if (runTarget.kind === CHAT_RUN_TARGET_KIND.cloud) {
    // On stella's models the level decides what chat does in the member's
    // browser; the organization's ceiling holds it as it holds a computer's.
    // Every ceiling allows Ask and below, so only a higher level reads it.
    if (
      isApprovalModeWithin(runTarget.approvals, CHAT_LOWEST_APPROVAL_CEILING)
    ) {
      return Result.ok(undefined);
    }
    const cloudCeiling = await readApprovalCeiling();
    if (cloudCeiling.isErr()) {
      return Result.err(cloudCeiling.error);
    }
    return isApprovalModeWithin(runTarget.approvals, cloudCeiling.value)
      ? Result.ok(undefined)
      : refuse(
          403,
          CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
          "Your organization does not let chat do that much without asking.",
        );
  }
  if (agentSandboxRequested) {
    return refuse(
      400,
      CHAT_LOCAL_RUN_REFUSAL.conflictingRunMode,
      "A turn runs either in the agent sandbox or on a computer, not both.",
    );
  }
  if (
    !isFeatureEnabled(featureAccessSnapshot, DESKTOP_RUNNER_FEATURE_ID, {
      organizationId,
      userId,
    })
  ) {
    return refuse(
      403,
      CHAT_LOCAL_RUN_REFUSAL.unavailable,
      "Running chat turns on a computer is not available.",
    );
  }
  const context: LocalRunContext = {
    control: runtime.control,
    steeredQueue,
    runBell: runtime.runBell,
    owner: { userId, organizationId },
    chatThreadId,
    workspaceIds,
    mcp: {
      serverName: MCP_SERVER_NAME,
      url: getMcpResourceUrl(LOCAL_RUN_MCP_MODE),
    },
  };
  if (resumesPausedRun) {
    // A local turn never pauses: what its run asks is answered beside the
    // running turn (`turns/answer-request.ts`), never by resuming it.
    return refuse(
      400,
      CHAT_LOCAL_RUN_REFUSAL.conflictingRunMode,
      "A run on your computer takes answers on the request it asked, not as a resumed turn.",
    );
  }
  // Read the organization's desktop AI policy, approval ceiling, and network
  // policy in one scoped snapshot before checking them in precedence order.
  const settings = await readLocalRunSettings();
  if (settings.isErr()) {
    return Result.err(settings.error);
  }
  const { policy, maxApprovals, network } = settings.value;
  if (policy === "off") {
    return refuse(
      403,
      CHAT_LOCAL_RUN_REFUSAL.organizationOff,
      "Your organization keeps AI off members' computers.",
    );
  }
  if (!isApprovalModeWithin(runTarget.approvals, maxApprovals)) {
    return refuse(
      403,
      CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
      "Your organization does not let a run on your computer do that much without asking.",
    );
  }
  const browserSiteGrants = await readBrowserSiteGrants();
  if (browserSiteGrants.isErr()) {
    return Result.err(browserSiteGrants.error);
  }
  const agentPermissions = await readAgentPermissions();
  if (agentPermissions.isErr()) {
    return Result.err(agentPermissions.error);
  }
  return Result.ok(
    createLocalChatRun(context, {
      type: "start",
      target: runTarget,
      browserSiteGrants: browserSiteGrants.value,
      agentPermissions: {
        limit: agentPermissionLimitOf({ maxApprovals, network: network.mode }),
        stored: agentPermissions.value,
      },
      network,
      auditNetworkRefusal: async () =>
        await auditNetworkRefusal({
          harness: runTarget.harness,
          network: network.mode,
        }),
    }),
  );
};

/** The run a handed-over turn reads on, or why the adopter cannot read it. */
type AdoptedChatLocalRun =
  | { type: "adopted"; run: LocalChatRun }
  /** The turn has no chat run on a computer for this member. */
  | { type: "no-run" }
  /** The member may no longer run turns on a computer. */
  | { type: "unavailable" };

/**
 * The run of a handed-over turn, read on by the task that adopted it: the
 * member may still run turns on a computer (a member who lost that is
 * refused, and the turn ends at its lease), and the run goes on with the
 * matters the thread reaches now. The approval ceiling was held when the run
 * started, as for a resumed run.
 */
export const adoptChatLocalRun = async ({
  chatThreadId,
  chatTurnId,
  featureAccessSnapshot,
  organizationId,
  runtime = getDesktopRunnerControl(),
  steeredQueue,
  userId,
  workspaceIds,
}: Pick<
  ResolveChatLocalRunOptions,
  | "chatThreadId"
  | "featureAccessSnapshot"
  | "organizationId"
  | "runtime"
  | "steeredQueue"
  | "userId"
  | "workspaceIds"
> & {
  chatTurnId: SafeId<"chatTurn">;
}): Promise<Result<AdoptedChatLocalRun, DatabaseError>> => {
  if (
    !isFeatureEnabled(featureAccessSnapshot, DESKTOP_RUNNER_FEATURE_ID, {
      organizationId,
      userId,
    })
  ) {
    return Result.ok({ type: "unavailable" });
  }
  const owner = { userId, organizationId };
  const found = await runtime.control.readHandedOverChatRun({
    owner,
    chat: { threadId: chatThreadId, turnId: chatTurnId },
  });
  if (found.isErr()) {
    return Result.err(found.error);
  }
  const run = found.value;
  if (run === null || !isChatLocalRunHarness(run.harness)) {
    return Result.ok({ type: "no-run" });
  }
  return Result.ok({
    type: "adopted",
    run: createLocalChatRun(
      {
        control: runtime.control,
        steeredQueue,
        runBell: runtime.runBell,
        owner,
        chatThreadId,
        workspaceIds,
        mcp: {
          serverName: MCP_SERVER_NAME,
          url: getMcpResourceUrl(LOCAL_RUN_MCP_MODE),
        },
      },
      { type: "adopt", harness: run.harness },
    ),
  });
};
