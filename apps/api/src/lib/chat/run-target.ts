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
  type ChatLocalRunHarness,
  type ChatLocalRunTarget,
  chatLocalRunTargetSchema,
  type ChatRunPlace,
  chatRunPlaceOf,
  type ChatRunTarget,
  cloudRunTargetWithinThread,
  isApprovalModeWithin,
  runsInPlace,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
} from "@stll/api-contract/chat-turn-request";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";

/** A thread's two run-target columns, as a row holds them. */
export type StoredChatRunTarget = {
  /** The computer the turns run on; null runs them on stella's models. */
  chatLocalRunTarget: unknown;
  /** The permission level on stella's models; null is the default. */
  chatCloudApprovals: unknown;
};

/** The columns of a thread that has not chosen where its turns run. */
export const NO_STORED_CHAT_RUN_TARGET = {
  chatLocalRunTarget: null,
  chatCloudApprovals: null,
} as const satisfies StoredChatRunTarget;

/**
 * The thread columns' values for a run target: the local target as the
 * contract's schema shapes it, or stella's own models at a permission level.
 * The level is stored at Ask too, so a chat whose member chose the cloud is
 * told from one nobody chose a place for (`hasStoredRunTarget`).
 */
export const storedChatRunTarget = (
  target: ChatRunTarget,
): {
  chatLocalRunTarget: ChatLocalRunTarget | null;
  chatCloudApprovals: DesktopRunnerApprovalMode | null;
} =>
  target.kind === "local"
    ? { chatLocalRunTarget: target, chatCloudApprovals: null }
    : { chatLocalRunTarget: null, chatCloudApprovals: target.approvals };

/** Whether the member chose where the thread runs its turns. */
export const hasStoredRunTarget = ({
  chatCloudApprovals,
  chatLocalRunTarget,
}: StoredChatRunTarget): boolean =>
  chatLocalRunTarget !== null || chatCloudApprovals !== null;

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

type ThreadPlacementBasis = "thread" | "cloud-within-thread";

/** Where a turn that names no target of its own takes its place from. */
const threadPlacementBasis = ({
  consult,
  runMode,
}: SendPlacement): ThreadPlacementBasis =>
  consult === undefined && runMode !== CHAT_RUN_MODE.agent
    ? "thread"
    : "cloud-within-thread";

/**
 * What a turn's place rests on: its thread, the place its member was shown
 * when they queued it and the thread has left since, or the send alone.
 */
type TurnPlacementBasis = ThreadPlacementBasis | "shown-place" | "named";

const threadPlacementTarget = (
  basis: ThreadPlacementBasis,
  thread: ChatRunTarget,
): ChatRunTarget =>
  basis === "thread" ? thread : cloudRunTargetWithinThread(thread);

/**
 * Where `turnRunTarget` or `queuedTurnRunTarget` placed a turn. Only those
 * rules build one: a turn the server starts carries it, so none starts at its
 * thread's level without the organization's ceiling, and acceptance under the
 * thread lock can verify it against the thread's current target when the send
 * took its place from the thread.
 */
class TurnPlacement {
  readonly #target: ChatRunTarget;
  readonly #basis: TurnPlacementBasis;

  constructor(target: ChatRunTarget, basis: TurnPlacementBasis) {
    this.#target = target;
    this.#basis = basis;
  }

  get runTarget(): ChatRunTarget {
    return this.#target;
  }

  /**
   * Whether a turn prepared for this placement still matches a thread now
   * running at `thread`. A turn that named its own target is unaffected; one
   * that took its place from the thread must still land in the same place and
   * no wider than the thread's current approval level. One placed where its
   * member was shown it, off the thread's place, holds to that level too, and
   * is placed again once the thread is back there.
   */
  matchesThread(thread: ChatRunTarget): boolean {
    if (this.#basis === "named") {
      return true;
    }
    if (this.#basis === "shown-place") {
      return (
        !runsInPlace(thread, chatRunPlaceOf(this.#target)) &&
        isApprovalModeWithin(this.#target.approvals, thread.approvals)
      );
    }
    const current = threadPlacementTarget(this.#basis, thread);
    if (!isApprovalModeWithin(this.#target.approvals, current.approvals)) {
      return false;
    }
    if (this.#target.kind === "local") {
      return (
        current.kind === "local" &&
        this.#target.harness === current.harness &&
        this.#target.model === current.model &&
        this.#target.folder?.desktopId === current.folder?.desktopId &&
        this.#target.folder?.linkId === current.folder?.linkId &&
        this.#target.reasoningEffort === current.reasoningEffort
      );
    }
    return current.kind === "cloud";
  }
}
export type { TurnPlacement };

/**
 * Where a turn runs: the target its send names, otherwise where its thread
 * runs, so every client that leaves the target out (the phone, a script) gets
 * the thread's computer rather than stella's models. A consult names its own
 * participants and a send that asks for the agent sandbox its place, neither of
 * which is the thread's computer: both run on stella's models, never above the
 * thread's level.
 *
 * The thread's permission level was picked under the ceiling of its day. A
 * send that names no level cannot lower it, so the turn runs at the most the
 * organization allows now. A level a send names is its own to keep to: one
 * above the ceiling is refused (`resolveChatLocalRun`).
 */
export const turnRunTarget = async <E>({
  serverStarted,
  readApprovalCeiling,
  send,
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
  if (send.runTarget !== undefined) {
    return Result.ok(new TurnPlacement(send.runTarget, "named"));
  }
  const basis = threadPlacementBasis(send);
  const runsOn = threadPlacementTarget(basis, thread);
  if (isApprovalModeWithin(runsOn.approvals, CHAT_LOWEST_APPROVAL_CEILING)) {
    return Result.ok(new TurnPlacement(runsOn, basis));
  }
  return (await readApprovalCeiling()).map(
    (ceiling) =>
      new TurnPlacement(
        {
          ...runsOn,
          approvals: approvalModeWithin({ mode: runsOn.approvals, ceiling }),
        },
        basis,
      ),
  );
};

/** An agent on the member's computer, for a turn that names only the agent. */
export type AgentOnComputer =
  | {
      type: "found";
      agent: Omit<ChatLocalRunTarget, "approvals" | "folder">;
      /** The levels it runs at; null while no computer reports it ready. */
      approvalModes: readonly DesktopRunnerApprovalMode[] | null;
    }
  /** A connected computer reports it, but not ready, and no model is known. */
  | { type: "not-ready"; report: DesktopRunnerHarnessReport }
  /** No connected computer reports it, and no model is known. */
  | { type: "not-reported" };

type QueuedTurnPlace =
  | { type: "placed"; placement: TurnPlacement }
  | Exclude<AgentOnComputer, { type: "found" }>
  /** The agent runs at no level the thread allows. */
  | { type: "no-level" };

/**
 * Where a queued message runs once its turn comes. One that names a target,
 * and one shown the place its thread still runs in, is placed as a send now
 * (`turnRunTarget`): with the thread's settings of now, not those of when it
 * was queued. A thread that moved since leaves the message where its member
 * was shown it, at a level the agent there runs at: Ask at most, and never
 * above the thread's. Otherwise it says why that place takes no turn.
 */
export const queuedTurnRunTarget = async <E>({
  readAgentOnComputer,
  readApprovalCeiling,
  send,
  shownPlace,
  thread,
}: {
  readAgentOnComputer: (
    harness: ChatLocalRunHarness,
  ) => Promise<Result<AgentOnComputer, E>>;
  readApprovalCeiling: () => Promise<Result<DesktopRunnerApprovalMode, E>>;
  send: SendPlacement;
  /** Where the client showed that the message goes, if it said so. */
  shownPlace: ChatRunPlace | undefined;
  /** The thread's stored target. */
  thread: ChatRunTarget;
}): Promise<Result<QueuedTurnPlace, E>> => {
  if (
    shownPlace === undefined ||
    send.runTarget !== undefined ||
    threadPlacementBasis(send) !== "thread" ||
    runsInPlace(thread, shownPlace)
  ) {
    return (await turnRunTarget({ readApprovalCeiling, send, thread })).map(
      (placement) => ({ type: "placed", placement }),
    );
  }
  // Every organization allows this level, so no ceiling is read for it.
  const most = approvalModeWithin({
    mode: CHAT_LOWEST_APPROVAL_CEILING,
    ceiling: thread.approvals,
  });
  if (shownPlace.kind === "cloud") {
    return Result.ok({
      type: "placed",
      placement: new TurnPlacement(chatCloudRunTarget(most), "shown-place"),
    });
  }
  return (await readAgentOnComputer(shownPlace.harness)).map((found) => {
    if (found.type !== "found") {
      return found;
    }
    const { agent, approvalModes } = found;
    const approvals =
      approvalModes === null
        ? most
        : DESKTOP_RUNNER_APPROVAL_MODES.findLast(
            (mode) =>
              approvalModes.includes(mode) && isApprovalModeWithin(mode, most),
          );
    return approvals === undefined
      ? { type: "no-level" }
      : {
          type: "placed",
          placement: new TurnPlacement({ ...agent, approvals }, "shown-place"),
        };
  });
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
