import { Result } from "better-result";
import * as v from "valibot";

import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import {
  approvalModeWithin,
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOWEST_APPROVAL_CEILING,
  CHAT_RUN_TARGET_KIND,
  chatCloudRunTarget,
  type ChatHarnessContextUsage,
  chatLocalRunContextSchema,
  type ChatLocalRunTarget,
  chatLocalRunTargetSchema,
  type ChatRunTarget,
  consultRunTarget,
  isApprovalModeWithin,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
} from "@stll/api-contract/chat-turn-request";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";

/** A thread's two run-target columns, as a row holds them. */
export type StoredChatRunTarget = {
  /** The computer the turns run on; null runs them on stella's models. */
  chatLocalRunTarget: unknown;
  /** The permission level on stella's models; null is the default. */
  chatCloudApprovals: unknown;
};

/** The columns of a thread that has not chosen where its turns run. */
export const NO_STORED_CHAT_RUN_TARGET: StoredChatRunTarget = {
  chatLocalRunTarget: null,
  chatCloudApprovals: null,
};

/**
 * The thread columns' values for a run target: the local target as the
 * contract's schema shapes it, or stella's own models at a permission level
 * (null for the default one).
 */
export const storedChatRunTarget = (
  target: ChatRunTarget,
): {
  chatLocalRunTarget: ChatLocalRunTarget | null;
  chatCloudApprovals: DesktopRunnerApprovalMode | null;
} =>
  target.kind === "local"
    ? { chatLocalRunTarget: target, chatCloudApprovals: null }
    : {
        chatLocalRunTarget: null,
        chatCloudApprovals:
          target.approvals === DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE
            ? null
            : target.approvals,
      };

const storedCloudApprovalsSchema = v.picklist(DESKTOP_RUNNER_APPROVAL_MODES);

/**
 * The run target a thread's columns hold, read through the contract's
 * schema. A local value the schema no longer accepts (a harness a chat turn
 * can no longer run on, say) reads as stella's models: the composer then
 * shows them, and a send that names no target runs there too.
 */
export const chatRunTargetOf = ({
  chatCloudApprovals,
  chatLocalRunTarget,
}: StoredChatRunTarget): ChatRunTarget => {
  if (chatLocalRunTarget !== null) {
    const parsed = v.safeParse(chatLocalRunTargetSchema, chatLocalRunTarget);
    if (parsed.success) {
      return parsed.output;
    }
  }
  const approvals = v.safeParse(storedCloudApprovalsSchema, chatCloudApprovals);
  return approvals.success
    ? chatCloudRunTarget(approvals.output)
    : CHAT_CLOUD_RUN_TARGET;
};

/** What a send says about where its turn runs. */
type SendPlacement = {
  consult?: ChatConsultRequest | undefined;
  runMode?: ChatRunMode | undefined;
  runTarget?: ChatRunTarget | undefined;
};

/**
 * Where a turn runs: the target its send names, otherwise where its thread
 * runs, so every client that leaves the target out (the phone, a queued
 * message, a script) gets the thread's computer rather than stella's models.
 * A consult names its own participants, so it runs on stella's models, never
 * above its thread's level. A send that asks for the agent sandbox has named
 * where it runs, which is never the thread's computer.
 *
 * The thread's permission level was picked under the ceiling of its day. A
 * send that names no level cannot lower it, so the turn runs at the most the
 * organization allows now. A level a send names is its own to keep to: one
 * above the ceiling is refused (`resolveChatLocalRun`).
 */
export const turnRunTarget = async <E>({
  readApprovalCeiling,
  send: { consult, runMode, runTarget },
  thread,
}: {
  /** Read only for a level some organizations do not allow. */
  readApprovalCeiling: () => Promise<Result<DesktopRunnerApprovalMode, E>>;
  send: SendPlacement;
  /** The thread's stored target; cloud for a thread the send creates. */
  thread: ChatRunTarget;
}): Promise<Result<ChatRunTarget, E>> => {
  if (runTarget !== undefined) {
    return Result.ok(runTarget);
  }
  if (consult === undefined && runMode === CHAT_RUN_MODE.agent) {
    return Result.ok(CHAT_CLOUD_RUN_TARGET);
  }
  const runsOn = consult === undefined ? thread : consultRunTarget(thread);
  if (isApprovalModeWithin(runsOn.approvals, CHAT_LOWEST_APPROVAL_CEILING)) {
    return Result.ok(runsOn);
  }
  return (await readApprovalCeiling()).map((ceiling) => ({
    ...runsOn,
    approvals: approvalModeWithin({ mode: runsOn.approvals, ceiling }),
  }));
};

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
 * The target a turn stores on its thread, or null for one that leaves the
 * thread's own as it is. A turn on a computer stores where it ran. A send that
 * names stella's models changes the level of a thread that runs on them and
 * never moves one off its computer; a send that names no target chose
 * nothing for later turns, a consult and the agent sandbox included.
 */
export const threadRunTargetToStore = ({
  requested,
  resumed,
  routedLocally,
  runTarget,
  thread,
}: {
  /** The target the send named, if any. */
  requested: ChatRunTarget | undefined;
  /**
   * Whether the request resumes a paused run, which keeps the policy it
   * started with: its target was stored then, and storing this request's
   * would misstate it.
   */
  resumed: boolean;
  /** Whether the turn was routed to a computer. */
  routedLocally: boolean;
  /** Where the turn runs. */
  runTarget: ChatRunTarget;
  /** The thread's stored target. */
  thread: ChatRunTarget;
}): ChatRunTarget | null => {
  const stores =
    !resumed &&
    (routedLocally ||
      (requested?.kind === CHAT_RUN_TARGET_KIND.cloud &&
        thread.kind === CHAT_RUN_TARGET_KIND.cloud));
  return stores && !sameChatRunTarget(thread, runTarget) ? runTarget : null;
};

/**
 * The context meter of a thread whose turns run on the member's computer:
 * what its harness reported after the thread's latest answer, which the next
 * turn starts from, or `reported: null` while that answer carries no report.
 * `undefined` for a thread that runs on stella's own models, whose meter is
 * stella's estimate. A thread on a computer never gets the estimate: it
 * measures stella's cloud prompt and tools against a cloud model's window,
 * not the context the harness builds.
 */
export const localRunContextUsage = ({
  target,
  messages,
}: {
  target: ChatRunTarget;
  /** The thread's messages, oldest first, with their stored metadata. */
  messages: readonly { role: string; metadata?: unknown }[];
}): ChatHarnessContextUsage | undefined => {
  if (target.kind !== "local") {
    return undefined;
  }
  const latest = messages.findLast(({ role }) => role === "assistant");
  const metadata: unknown = latest?.metadata;
  const parsed = v.safeParse(
    v.object({ localRunContext: chatLocalRunContextSchema }),
    metadata,
  );
  return {
    source: "harness",
    reported: parsed.success ? parsed.output.localRunContext : null,
  };
};
