import { panic, Result } from "better-result";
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
 * What a turn's place rests on: its thread, the place a queued message was
 * shown or names (`queued-in-place` while the thread runs there,
 * `queued-off-place` once it left), or the send alone.
 */
type TurnPlacementBasis =
  ThreadPlacementBasis | "queued-in-place" | "queued-off-place" | "named";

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

  /** The same placement at another level. */
  at(approvals: DesktopRunnerApprovalMode): TurnPlacement {
    return new TurnPlacement({ ...this.#target, approvals }, this.#basis);
  }

  /**
   * Whether a thread now running at `thread` still allows the level of this
   * placement. A level the send names is the member's own choice; every other
   * was taken from the thread and stays within the thread's.
   */
  isLevelWithin(thread: ChatRunTarget): boolean {
    switch (this.#basis) {
      case "named":
        return true;
      case "queued-in-place":
      case "queued-off-place":
        return isApprovalModeWithin(this.#target.approvals, thread.approvals);
      case "thread":
      case "cloud-within-thread":
        return isApprovalModeWithin(
          this.#target.approvals,
          threadPlacementTarget(this.#basis, thread).approvals,
        );
      default:
        this.#basis satisfies never;
        return panic("Unhandled turn placement basis");
    }
  }

  /**
   * Whether a turn prepared for this placement still matches a thread now
   * running at `thread`. A turn that named its own target is unaffected; one
   * that took its place from the thread must still land in the same place and
   * no wider than the thread's current approval level. A queued message placed
   * where it was shown or named holds to that level too, and is placed again
   * once the thread leaves that place or is back there.
   */
  matchesThread(thread: ChatRunTarget): boolean {
    if (this.#basis === "named") {
      return true;
    }
    if (
      this.#basis === "queued-in-place" ||
      this.#basis === "queued-off-place"
    ) {
      return (
        runsInPlace(thread, chatRunPlaceOf(this.#target)) ===
          (this.#basis === "queued-in-place") && this.isLevelWithin(thread)
      );
    }
    if (!this.isLevelWithin(thread)) {
      return false;
    }
    const current = threadPlacementTarget(this.#basis, thread);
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
 * The level a stored turn or queued message is held to: the one stored with it,
 * and Ask for one stored without.
 */
export const storedLevelOf = (
  stored: DesktopRunnerApprovalMode | null,
): DesktopRunnerApprovalMode => stored ?? CHAT_LOWEST_APPROVAL_CEILING;

/** The stored turn a send goes on with, at the level it was placed at. */
export type ContinuedTurn = { placed: DesktopRunnerApprovalMode | null };

/** The turn a send runs: one it starts, or a stored one that goes on. */
type TurnToRun =
  | { type: "new" }
  /** `chat` is where its thread runs now. */
  | { type: "continued"; turn: ContinuedTurn; chat: ChatRunTarget };

/**
 * `target` for the turn a send runs. A stored turn that goes on stays within the
 * level it was placed at and, while its chat runs in the turn's place, the
 * chat's.
 */
const heldToTurn = (target: ChatRunTarget, turn: TurnToRun): ChatRunTarget => {
  if (turn.type === "new") {
    return target;
  }
  const { approvals } = heldToAccepted(target, turn.turn.placed);
  return {
    ...target,
    approvals: runsInPlace(turn.chat, chatRunPlaceOf(target))
      ? approvalModeWithin({ mode: approvals, ceiling: turn.chat.approvals })
      : approvals,
  };
};

type TurnRunLevelOptions<E> = {
  /** Read only for a level some organizations do not allow. */
  readApprovalCeiling: () => Promise<Result<DesktopRunnerApprovalMode, E>>;
  /** Where the turn is asked to run, and at which level. */
  target: ChatRunTarget;
  turn: TurnToRun;
};

/**
 * The most a turn may do: the lowest of the level asked for, the organization's
 * limit and, for a stored turn that goes on, the level it was placed at (Ask for
 * one stored without) and its chat's. A send is prepared within it, and its
 * claim under the thread lock takes the turn only while the prepared level is
 * still within it, so a turn is stored, shown and run at one level.
 */
export const turnRunLevel = async <E>({
  readApprovalCeiling,
  target,
  turn,
}: TurnRunLevelOptions<E>): Promise<Result<DesktopRunnerApprovalMode, E>> => {
  const { approvals: mode } = heldToTurn(target, turn);
  return isApprovalModeWithin(mode, CHAT_LOWEST_APPROVAL_CEILING)
    ? Result.ok(mode)
    : (await readApprovalCeiling()).map((ceiling) =>
        approvalModeWithin({ mode, ceiling }),
      );
};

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
 * above the ceiling is refused (`resolveChatLocalRun`), which tells its client.
 * A stored turn that goes on is not raised by either (`heldToTurn`).
 */
export const turnRunTarget = async <E>({
  continued = null,
  serverStarted,
  readApprovalCeiling,
  send,
  thread,
}: {
  /** The stored turn the send goes on with; null for one it starts. */
  continued?: ContinuedTurn | null | undefined;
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
  const turn: TurnToRun =
    continued === null
      ? { type: "new" }
      : { type: "continued", turn: continued, chat: thread };
  if (send.runTarget !== undefined) {
    return Result.ok(
      new TurnPlacement(heldToTurn(send.runTarget, turn), "named"),
    );
  }
  const basis = threadPlacementBasis(send);
  const target = threadPlacementTarget(basis, thread);
  const level = await turnRunLevel({ readApprovalCeiling, target, turn });
  return level.map(
    (approvals) => new TurnPlacement({ ...target, approvals }, basis),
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
 * The most a queued message may do off its thread's place: Ask, and never more
 * than the thread. Every organization allows this level.
 */
const offPlaceLevel = (thread: ChatRunTarget): DesktopRunnerApprovalMode =>
  approvalModeWithin({
    mode: CHAT_LOWEST_APPROVAL_CEILING,
    ceiling: thread.approvals,
  });

/**
 * The highest level within `most` an agent runs at, given those it offers;
 * `most` itself while they are not known. Undefined when it offers none.
 */
const levelOffered = (
  offered: readonly DesktopRunnerApprovalMode[] | null,
  most: DesktopRunnerApprovalMode,
): DesktopRunnerApprovalMode | undefined =>
  offered === null
    ? most
    : DESKTOP_RUNNER_APPROVAL_MODES.findLast(
        (mode) => offered.includes(mode) && isApprovalModeWithin(mode, most),
      );

/** An agent, and the computer it must run on once a linked folder sets one. */
export type AgentSought = {
  harness: ChatLocalRunHarness;
  desktopId?: string | undefined;
};

type ReadAgentOnComputer<E> = (
  sought: AgentSought,
) => Promise<Result<AgentOnComputer, E>>;

/**
 * A placement at the highest level its agent offers within its own. An agent
 * no computer reports ready keeps the level: routing says what keeps it.
 */
const atOfferedLevel = async <E>(
  placement: TurnPlacement,
  readAgentOnComputer: ReadAgentOnComputer<E>,
): Promise<Result<QueuedTurnPlace, E>> => {
  const { runTarget } = placement;
  if (runTarget.kind === "cloud") {
    return Result.ok({ type: "placed", placement });
  }
  const { approvals: most, folder, harness } = runTarget;
  const read = await readAgentOnComputer({
    harness,
    desktopId: folder?.desktopId,
  });
  return read.map((found) => {
    const approvals = levelOffered(
      found.type === "found" ? found.approvalModes : null,
      most,
    );
    return approvals === undefined
      ? { type: "no-level" }
      : { type: "placed", placement: placement.at(approvals) };
  });
};

/**
 * Where a stopped turn's message runs when the server sends it again: where its
 * thread runs, at the highest level the agent there offers within the stopped
 * turn's, the thread's and the organization's. An agent that offers none keeps
 * the level: routing says what keeps the turn.
 */
export const resentTurnRunTarget = async <E>({
  accepted,
  readAgentOnComputer,
  readApprovalCeiling,
  thread,
}: {
  /** The level the stopped turn ran at; null for one stored without. */
  accepted: DesktopRunnerApprovalMode | null;
  readAgentOnComputer: ReadAgentOnComputer<E>;
  readApprovalCeiling: () => Promise<Result<DesktopRunnerApprovalMode, E>>;
  /** The thread's stored target. */
  thread: ChatRunTarget;
}): Promise<Result<TurnPlacement, E>> =>
  await Result.gen(async function* () {
    const placement = yield* Result.await(
      turnRunTarget({
        readApprovalCeiling,
        send: {},
        thread: heldToAccepted(thread, accepted),
      }),
    );
    const offered = yield* Result.await(
      atOfferedLevel(placement, readAgentOnComputer),
    );
    return Result.ok(offered.type === "placed" ? offered.placement : placement);
  });

type NamedQueuedTurnOptions<E> = {
  named: ChatRunTarget;
  readAgentOnComputer: ReadAgentOnComputer<E>;
  readApprovalCeiling: () => Promise<Result<DesktopRunnerApprovalMode, E>>;
  thread: ChatRunTarget;
};

/**
 * A target for a message the server sends later without a click of its member:
 * at `accepted`, the level the message was sent at, at most. One whose level is
 * not known runs at Ask at most.
 */
export const heldToAccepted = (
  target: ChatRunTarget,
  accepted: DesktopRunnerApprovalMode | null,
): ChatRunTarget => ({
  ...target,
  approvals: approvalModeWithin({
    mode: target.approvals,
    ceiling: storedLevelOf(accepted),
  }),
});

/** A queued message that names its target: there, at its thread's level. */
const namedQueuedTurnRunTarget = async <E>({
  named,
  readAgentOnComputer,
  readApprovalCeiling,
  thread,
}: NamedQueuedTurnOptions<E>): Promise<Result<QueuedTurnPlace, E>> =>
  await Result.gen(async function* () {
    const isInPlace = runsInPlace(thread, chatRunPlaceOf(named));
    const basis = isInPlace ? "queued-in-place" : "queued-off-place";
    const withinThread = approvalModeWithin({
      mode: named.approvals,
      ceiling: isInPlace ? thread.approvals : offPlaceLevel(thread),
    });
    const most = yield* Result.await(
      turnRunLevel({
        readApprovalCeiling,
        target: { ...named, approvals: withinThread },
        turn: { type: "new" },
      }),
    );
    return await atOfferedLevel(
      new TurnPlacement({ ...named, approvals: most }, basis),
      readAgentOnComputer,
    );
  });

/**
 * Where a queued message runs once its turn comes: never above the level it
 * was accepted at (`acceptedQueuedLevel`), nor above what its thread and the
 * organization allow by then. One that names a target runs there, at the
 * lowest of these and the level it names. One shown
 * the place its thread still runs in is placed as a send now
 * (`turnRunTarget`). A thread that moved since leaves the message where it was
 * shown or named: at Ask at most, and never above the thread's level. Each
 * runs at the highest level within these that its agent offers. Otherwise it
 * says why that place takes no turn.
 */
export const queuedTurnRunTarget = async <E>({
  accepted,
  readAgentOnComputer,
  readApprovalCeiling,
  send,
  shownPlace,
  thread: threadNow,
}: {
  /** The level its row holds it to; null for a row stored without one. */
  accepted: DesktopRunnerApprovalMode | null;
  readAgentOnComputer: ReadAgentOnComputer<E>;
  readApprovalCeiling: () => Promise<Result<DesktopRunnerApprovalMode, E>>;
  send: SendPlacement;
  /** Where the client showed that the message goes, if it said so. */
  shownPlace: ChatRunPlace | undefined;
  /** The thread's stored target. */
  thread: ChatRunTarget;
}): Promise<Result<QueuedTurnPlace, E>> => {
  const thread = heldToAccepted(threadNow, accepted);
  if (send.runTarget !== undefined) {
    return await namedQueuedTurnRunTarget({
      named: send.runTarget,
      readAgentOnComputer,
      readApprovalCeiling,
      thread,
    });
  }
  if (
    shownPlace === undefined ||
    threadPlacementBasis(send) !== "thread" ||
    runsInPlace(thread, shownPlace)
  ) {
    const placed = await turnRunTarget({ readApprovalCeiling, send, thread });
    return placed.isErr()
      ? Result.err(placed.error)
      : await atOfferedLevel(placed.value, readAgentOnComputer);
  }
  const most = offPlaceLevel(thread);
  if (shownPlace.kind === "cloud") {
    return Result.ok({
      type: "placed",
      placement: new TurnPlacement(
        chatCloudRunTarget(most),
        "queued-off-place",
      ),
    });
  }
  const sought = { harness: shownPlace.harness };
  return (await readAgentOnComputer(sought)).map((found) => {
    if (found.type !== "found") {
      return found;
    }
    const { agent, approvalModes } = found;
    const approvals = levelOffered(approvalModes, most);
    return approvals === undefined
      ? { type: "no-level" }
      : {
          type: "placed",
          placement: new TurnPlacement(
            { ...agent, approvals },
            "queued-off-place",
          ),
        };
  });
};

/** What a queued message says of where it goes, as its row stores it. */
type QueuedPlace = {
  runTarget?: ChatRunTarget | undefined;
  shownPlace?: ChatRunPlace | undefined;
};

/**
 * The level a message is accepted at as it is queued, which its row keeps: the
 * one it would run at then. That is the lowest of the level it names, the
 * organization's limit and its thread's level, off the thread's place at Ask
 * at most.
 */
export const acceptedQueuedLevel = ({
  limit,
  send,
  shownPlace,
  thread,
}: {
  limit: DesktopRunnerApprovalMode;
  send: SendPlacement;
  shownPlace: ChatRunPlace | undefined;
  thread: ChatRunTarget;
}): DesktopRunnerApprovalMode => {
  const place = queuedPlaceOf({ ...send, shownPlace });
  const most =
    place === undefined || runsInPlace(thread, place)
      ? thread.approvals
      : offPlaceLevel(thread);
  const within = approvalModeWithin({ mode: most, ceiling: limit });
  return send.runTarget === undefined
    ? within
    : approvalModeWithin({ mode: send.runTarget.approvals, ceiling: within });
};

type EditedQueuedPlace =
  | {
      type: "placed";
      place: QueuedPlace;
      /** The level the row holds the message to from now on. */
      accepted: DesktopRunnerApprovalMode;
    }
  | { type: "target-required" };

/** The place a queued message itself says it goes to, if it says one. */
const queuedPlaceOf = ({
  shownPlace,
  ...send
}: SendPlacement & QueuedPlace): ChatRunPlace | undefined => {
  if (send.runTarget !== undefined) {
    return chatRunPlaceOf(send.runTarget);
  }
  return threadPlacementBasis(send) === "thread"
    ? shownPlace
    : chatRunPlaceOf(CHAT_CLOUD_RUN_TARGET);
};

const isSamePlace = (a: ChatRunPlace, b: ChatRunPlace): boolean =>
  a.kind === "local" && b.kind === "local"
    ? a.harness === b.harness
    : a.kind === b.kind;

/**
 * Where a queued message goes once it is edited; no edit raises the level it is
 * stored with, and one that names a lower level lowers it. An edit that says
 * nothing of the place keeps the stored one: stella too, for a message queued
 * as a consult or an agent sandbox run. One that only shows a place, or asks
 * for a consult or the agent sandbox, keeps the stored target in that same
 * place and the stored level on stella. One that
 * only shows another agent than the one stored, as a target or as a shown
 * place, has to name the target: a shown place has no level to hold.
 */
export const editedQueuedPlace = ({
  accepted: storedLevel,
  edited,
  stored,
}: {
  /** The level the row holds the message to; null for one stored without. */
  accepted: DesktopRunnerApprovalMode | null;
  edited: SendPlacement & QueuedPlace;
  stored: SendPlacement & QueuedPlace;
}): EditedQueuedPlace => {
  const { runTarget: named, shownPlace: shown } = edited;
  let accepted = storedLevelOf(storedLevel);
  for (const target of [stored.runTarget, named]) {
    if (target !== undefined) {
      accepted = approvalModeWithin({
        mode: target.approvals,
        ceiling: accepted,
      });
    }
  }
  const placed = (place: QueuedPlace): EditedQueuedPlace => ({
    type: "placed",
    place,
    accepted,
  });
  if (named !== undefined) {
    return placed({
      runTarget: { ...named, approvals: accepted },
      shownPlace: shown,
    });
  }
  const onStella = chatCloudRunTarget(accepted);
  const kept =
    stored.runTarget ??
    (threadPlacementBasis(stored) === "thread" ? undefined : onStella);
  const place = queuedPlaceOf(edited);
  if (kept === undefined) {
    return place?.kind === "local" &&
      stored.shownPlace !== undefined &&
      !isSamePlace(stored.shownPlace, place)
      ? { type: "target-required" }
      : placed({ shownPlace: shown ?? stored.shownPlace });
  }
  if (place === undefined || runsInPlace(kept, place)) {
    return placed({ runTarget: kept, shownPlace: shown });
  }
  return place.kind === "cloud"
    ? placed({ runTarget: onStella, shownPlace: shown })
    : { type: "target-required" };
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
