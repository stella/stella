import { Result } from "better-result";
import * as v from "valibot";

import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import {
  approvalModeWithin,
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOWEST_APPROVAL_CEILING,
  chatCloudRunTarget,
  type ChatHarnessContextUsage,
  chatLocalRunContextSchema,
  type ChatLocalRunTarget,
  chatLocalRunTargetSchema,
  type ChatRunTarget,
  cloudRunTargetWithinThread,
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

import {
  HandlerError,
  type HandlerErrorCode,
} from "@/api/lib/errors/tagged-errors";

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

/**
 * Why no cloud model may write a chat's follow-ups or a skill from it;
 * undefined for a chat on stella's models. A chat on the member's computer has
 * both written on the member's computer or not at all. Any stored target
 * counts, also one the contract no longer reads, since only a computer target
 * is stored.
 */
export const chatCloudRefusal = (
  { chatLocalRunTarget }: Pick<StoredChatRunTarget, "chatLocalRunTarget">,
  /** The code this work's own clients know the refusal by, when they have one. */
  code?: HandlerErrorCode,
): HandlerError | undefined =>
  chatLocalRunTarget === null
    ? undefined
    : new HandlerError({
        status: 409,
        code,
        message:
          "This chat runs on the member's computer, so no cloud model does this for it",
      });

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
 * Where `turnRunTarget` placed a turn. Only that rule builds one: a turn the
 * server starts carries it, so none starts at its thread's level without the
 * organization's ceiling.
 */
class TurnPlacement {
  readonly #target: ChatRunTarget;

  constructor(target: ChatRunTarget) {
    this.#target = target;
  }

  get runTarget(): ChatRunTarget {
    return this.#target;
  }
}
export type { TurnPlacement };

/**
 * Where a turn runs: the target its send names, otherwise where its thread
 * runs, so every client that leaves the target out (the phone, a queued
 * message, a script) gets the thread's computer rather than stella's models.
 * A consult names its own participants and a send that asks for the agent
 * sandbox its place, neither of which is the thread's computer: both run on
 * stella's models, never above the thread's level.
 *
 * The thread's permission level was picked under the ceiling of its day. A
 * send that names no level cannot lower it, so the turn runs at the most the
 * organization allows now. A level a send names is its own to keep to: one
 * above the ceiling is refused (`resolveChatLocalRun`).
 */
export const turnRunTarget = async <E>({
  serverStarted,
  readApprovalCeiling,
  send: { consult, runMode, runTarget },
  thread,
}: {
  /** A turn the server starts itself, placed by this rule before the send. */
  serverStarted?: { readonly placement: TurnPlacement } | undefined;
  /** Read only for a level some organizations do not allow. */
  readApprovalCeiling: () => Promise<Result<DesktopRunnerApprovalMode, E>>;
  send: SendPlacement;
  /** The thread's stored target; cloud for a thread the send creates. */
  thread: ChatRunTarget;
}): Promise<Result<TurnPlacement, E>> => {
  if (serverStarted !== undefined) {
    return Result.ok(serverStarted.placement);
  }
  if (runTarget !== undefined) {
    return Result.ok(new TurnPlacement(runTarget));
  }
  const runsOn =
    consult === undefined && runMode !== CHAT_RUN_MODE.agent
      ? thread
      : cloudRunTargetWithinThread(thread);
  if (isApprovalModeWithin(runsOn.approvals, CHAT_LOWEST_APPROVAL_CEILING)) {
    return Result.ok(new TurnPlacement(runsOn));
  }
  return (await readApprovalCeiling()).map(
    (ceiling) =>
      new TurnPlacement({
        ...runsOn,
        approvals: approvalModeWithin({ mode: runsOn.approvals, ceiling }),
      }),
  );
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
