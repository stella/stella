import { useRef, useState } from "react";

import { panic, Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { fetch as streamingFetch } from "expo/fetch";
import { AppState } from "react-native";

import type {
  ChatLocalRunRequestAnswer,
  ChatLocalRunRequestAnswerOutcome,
} from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_LOCAL_RUN_STEER_SOURCE,
  type ChatLocalRunSteerRefusal,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  CHAT_TURN_STEERING_EVENT,
  type ChatTurnSteering,
} from "@stll/api-contract/chat-send-intent";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";

import { useChanged } from "@/components/changes";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { watchNetwork } from "@/native/dictation-device";
import type { ApiError } from "@/state/api-request";
import {
  sendRefusal,
  sendsAnonymized,
  steersDraft,
} from "@/state/chat-attachments";
import type {
  ChatDraft,
  DraftSendMode,
  SendRefusal,
} from "@/state/chat-attachments";
import { sentEntry, steeringAfterPageRead } from "@/state/chat-messages";
import type { ChatEntry, ChatRetry } from "@/state/chat-messages";
import { continuationOf } from "@/state/chat-pending-input";
import type {
  LocalRunTarget,
  PendingAnswer,
  PendingInput,
} from "@/state/chat-pending-input";
import { enqueueChatMessage, queuesInstead } from "@/state/chat-queue";
import type { QueuedChatItem } from "@/state/chat-queue";
import { createTurnRecovery } from "@/state/chat-recovery";
import {
  answerChatTurnRequest,
  applyChatEvent,
  cancelChatTurn,
  continueChatTurn,
  editChatTurn,
  EMPTY_ANSWER,
  queuedChatSend,
  regenerateChatTurn,
  sendChatMessage,
  steerChatTurn,
} from "@/state/chat-stream";
import type {
  AnswerStatus,
  ChatEvent,
  StreamBreak,
  StreamedAnswer,
  StreamEnd,
} from "@/state/chat-stream";
import type { ReturnDraft } from "@/state/composer-drafts";

/**
 * A turn on screen: the message it answers (when this phone sent it), the
 * answer so far, and the stored message it continues, when it resumes a
 * paused turn. That message stays on screen above what the new run adds.
 * A turn that answers the latest message again `replaces` the stored
 * answer that failed, which leaves the screen while it runs. An edit
 * `truncates` the thread at the stored message it replaces: that message
 * and every later one leave the screen while it runs.
 */
export type LiveTurn = {
  readonly question: ChatEntry | undefined;
  readonly answer: StreamedAnswer;
  readonly startedAt: string;
  readonly continues: string | undefined;
  readonly replaces: string | undefined;
  readonly truncates: string | undefined;
};

/** The steer route's answer to words it reads as nothing a turn can take. */
const STEER_TEXT_REFUSED_STATUS = 422;

/**
 * How a new turn stands to a stored message: adding to it, in its place, or
 * in its place and every later one's.
 */
type StoredLink = {
  readonly type: "continues" | "replaces" | "truncates";
  readonly messageId: string;
};

/**
 * An edit of a stored message: the message as the thread shows it while
 * the edit runs, the parts it is sent with, and the computer target of a
 * thread whose turns run on the person's computer.
 */
type ChatEdit = {
  readonly question: ChatEntry;
  readonly parts: readonly unknown[];
  readonly runTarget: LocalRunTarget | undefined;
};

/**
 * What became of a message steered into the running turn: the agent took it
 * (`steered`), it did not and says why (`refused`), or the turn ended before
 * either (`unsettled`).
 */
type SteerOutcome =
  | { readonly type: "steered" }
  | { readonly type: "refused"; readonly reason: ChatLocalRunSteerRefusal }
  | { readonly type: "unsettled" };

/** What a paused turn waits for, when this phone can give it. */
type AnswerablePendingInput = Exclude<PendingInput, { type: "elsewhere" }>;

type Connection = {
  readonly controller: AbortController;
  turnId: string | undefined;
  readonly recovery: ReturnType<typeof createTurnRecovery>;
  /** Stop was pressed before the server named the turn: it stops the turn
   *  once named, as the web does. */
  stopRequested: boolean;
};

type AnswerCallbacks = {
  /** The server took the answer: `turnId` goes on with it. */
  readonly onAccepted: (turnId: string) => void;
  /**
   * The request ended before the server said it took the answer, also
   * when the person left the thread, where `onRefused` does not run.
   */
  readonly onNotTaken?: (() => void) | undefined;
  readonly onRefused: () => void;
};

const nowIso = () => new Date(epochMilliseconds()).toISOString();

const newConnection = (turnId: string | undefined): Connection => {
  const controller = new AbortController();
  return {
    controller,
    turnId,
    recovery: createTurnRecovery(controller.signal),
    stopRequested: false,
  };
};

/** Whether a request's failure is the session's end, which `end` then ends. */
const signsOutOn =
  (end: () => void) =>
  (error: ApiError): boolean => {
    if (error._tag !== "SignedOutError") {
      return false;
    }
    end();
    return true;
  };

/**
 * One thread's turn: sending a message and streaming the answer, stopping
 * it, and picking it up again. A phone loses its connection whenever the
 * app leaves the screen, so a stream that ends before its run did is not an
 * error: the turn is asked where it stands and rejoined after the last event
 * read, now or when the app is active again. A turn already answering when
 * the thread opened is joined from its start. `onSettled` runs once the
 * answer is over, to load the stored thread in its place; when it did, the
 * live turn gives way to it.
 */
export const useChatTurn = ({
  activeTurnId,
  activeTurnSteering,
  anonymized,
  matterId,
  onDraftAccepted,
  onSettled,
  source,
  threadId,
}: {
  activeTurnId: string | null;
  /** Whether that turn takes a message mid-turn, as the thread's page says. */
  activeTurnSteering: ChatTurnSteering;
  /** The thread has sent anonymized text, so a message sent now is anonymized too. */
  anonymized: boolean;
  matterId: string | undefined;
  onDraftAccepted: () => void;
  onSettled: () => Promise<boolean>;
  source: AccessTokenSource;
  threadId: string;
}) => {
  const { end } = useSession();
  // What every request about this thread names.
  const thread = { matterId, source, threadId };
  const turn = useLiveTurn(activeTurnId, activeTurnSteering);
  const { connection } = turn;
  const [sendError, setSendError] = useState<SendRefusal>();

  const signedOut = signsOutOn(() => {
    end(source);
  });

  const streams = turnStreams({ onSettled, signedOut, thread, turn });
  const { accept, rejoin, start } = streams;

  /**
   * Sends the draft, unless a turn is still answering. `onRefused` hands the
   * draft back when the server never took it, so it can be sent again.
   */
  const { enqueue, queue } = useTurnQueue({
    anonymized,
    setSendError,
    signedOut,
    thread,
  });

  const send = (
    draft: ChatDraft,
    onRefused: ReturnDraft,
    mode: DraftSendMode,
  ): boolean => {
    if (connection.current !== null) {
      return false;
    }
    setSendError(undefined);
    const messageId = randomUUID();
    const opened = turn.open(
      sentEntry({ createdAt: nowIso(), draft, messageId }),
    );
    start(
      opened,
      async () =>
        await sendChatMessage({
          ...thread,
          ...draft,
          anonymized: sendsAnonymized({ mode, threadAnonymized: anonymized }),
          commandId: randomUUID(),
          fetch: streamingFetch,
          messageId,
          onEvent: turn.applyEvent,
          onTurn: (accepted) => {
            accept(opened, accepted);
            onDraftAccepted();
          },
          runId: randomUUID(),
          signal: opened.controller.signal,
        }),
      (error) => {
        // A turn runs or waits, or messages wait ahead: the server starts
        // nothing and the message waits in the queue, under its own id.
        if (queuesInstead(error)) {
          void enqueue({ draft, messageId, mode, onRefused });
          return;
        }
        const refusal = sendRefusal(error, draft.files.length > 0);
        setSendError(refusal);
        onRefused(refusal);
      },
    );
    return true;
  };

  /**
   * Answers what a paused turn waits for, unless a turn is still answering:
   * the answer resumes the turn in a new run, streamed like a send.
   * `onAccepted` runs once the server has taken the answer; `onRefused` when
   * it did not (the turn was answered elsewhere, or the request failed), so
   * the thread can be read again to tell which.
   */
  const answer = (
    pending: AnswerablePendingInput,
    reply: PendingAnswer,
    { onAccepted, onNotTaken, onRefused }: AnswerCallbacks,
  ): boolean => {
    const settles = continuationOf(pending, reply);
    if (connection.current !== null || settles === undefined) {
      return false;
    }
    setSendError(undefined);
    const opened = turn.open(undefined, {
      type: "continues",
      messageId: pending.messageId,
    });
    start(
      opened,
      async () => {
        const read = await continueChatTurn({
          ...thread,
          anonymized,
          commandId: randomUUID(),
          continuation: {
            messageId: pending.messageId,
            parentRunId: pending.parentRunId,
            ...settles,
          },
          fetch: streamingFetch,
          onEvent: turn.applyEvent,
          onTurn: (accepted) => {
            accept(opened, accepted);
            onAccepted(accepted);
          },
          runId: randomUUID(),
          runTarget:
            pending.owner.type === "harness"
              ? pending.owner.runTarget
              : undefined,
          signal: opened.controller.signal,
        });
        // Leaving the thread ends the read without an error.
        if (opened.turnId === undefined) {
          onNotTaken?.();
        }
        return read;
      },
      onRefused,
    );
    return true;
  };

  const regenerate = regenerateOf({
    accept,
    anonymized,
    setSendError,
    start,
    thread,
    turn,
  });

  /**
   * Follows a turn the server is running that this phone did not start,
   * such as the one an answer given elsewhere resumed, which continues the
   * stored message `continues`.
   */
  const follow = (turnId: string, continues: string | undefined) => {
    if (connection.current !== null) {
      return;
    }
    void rejoin(turn.follow(turnId, continues));
  };

  const steers = useTurnSteer({ signedOut, thread, turn });
  const answerRequest = useRequestAnswer({ signedOut, thread, turn });

  const declineAndSteer = declineAndSteerOf({
    answer,
    busy: () => connection.current !== null,
    enqueue,
    setSendError,
    steerQueuedInto: steers.steerQueuedInto,
  });

  const stop = () => {
    stopTurn({ signedOut, thread, turn });
  };

  const joinActiveTurn = useLatestCallback(() => {
    if (activeTurnId === null) {
      return;
    }
    void rejoin(turn.join(activeTurnId));
  });

  useMountEffect(() => {
    joinActiveTurn();
    const subscription = AppState.addEventListener("change", (state) => {
      connection.current?.recovery.appStateChanged(state);
    });
    const network = watchNetwork((online) => {
      if (online && AppState.currentState === "active") {
        connection.current?.recovery.online();
      }
    });
    return () => {
      subscription.remove();
      network?.remove();
      connection.current?.controller.abort();
    };
  });

  return {
    answer,
    answerRequest,
    /** The server named the running turn. */
    accepted: turn.turnId !== undefined,
    busy: turn.busy,
    // Before the server names the turn too: the stop then waits for it.
    canStop: turn.turnId !== undefined || turn.busy,
    edit: turnEdit({ accept, anonymized, setSendError, start, thread, turn }),
    follow,
    live: turn.live,
    queue,
    regenerate,
    send,
    sendError,
    declineAndSteer,
    steering: turn.steering,
    steeringFromPage: turn.steeringFromPage,
    ...steers,
    stop,
  };
};

/**
 * Answers the thread's latest message again once its answer failed, unless a
 * turn is still answering. A refusal before the server named a turn is shown
 * where a send's is; the message stays in the thread.
 */
function regenerateOf({
  accept,
  anonymized,
  setSendError,
  start,
  thread,
  turn,
}: {
  /** Names the turn on its connection; a Stop pressed before then reaches it. */
  accept: ReturnType<typeof turnStreams>["accept"];
  anonymized: boolean;
  setSendError: (refusal: SendRefusal | undefined) => void;
  start: ReturnType<typeof turnStreams>["start"];
  thread: {
    matterId: string | undefined;
    source: AccessTokenSource;
    threadId: string;
  };
  turn: ReturnType<typeof useLiveTurn>;
}) {
  return (retry: ChatRetry): boolean => {
    if (turn.connection.current !== null) {
      return false;
    }
    setSendError(undefined);
    const opened = turn.open(undefined, {
      type: "replaces",
      messageId: retry.answerId,
    });
    start(
      opened,
      async () =>
        await regenerateChatTurn({
          ...thread,
          anonymized,
          fetch: streamingFetch,
          onEvent: turn.applyEvent,
          onTurn: (accepted) => {
            accept(opened, accepted);
          },
          retry,
          runId: randomUUID(),
          signal: opened.controller.signal,
        }),
      (error) => {
        setSendError(sendRefusal(error, false));
      },
    );
    return true;
  };
}

/**
 * Hands a draft to a turn that waits on its coding agent's approval, as the
 * web does: the draft is queued, the approval declined with `decline`, and
 * the resumed turn steered with the queued message at the revision queued.
 * A turn that does not take it sends it next, from the queue. `onRefused`
 * hands the draft back when it was not queued; the decline's fate goes to
 * `onAccepted` and `onDeclineRefused`, as an answer's does.
 */
function declineAndSteerOf({
  answer,
  busy,
  enqueue,
  setSendError,
  steerQueuedInto,
}: {
  answer: (
    pending: AnswerablePendingInput,
    reply: PendingAnswer,
    callbacks: {
      readonly onAccepted: (turnId: string) => void;
      readonly onRefused: () => void;
    },
  ) => boolean;
  busy: () => boolean;
  enqueue: (queued: {
    draft: ChatDraft;
    messageId: string;
    mode: DraftSendMode;
    onRefused: ReturnDraft;
  }) => Promise<QueuedChatItem | undefined>;
  setSendError: (refusal: SendRefusal | undefined) => void;
  steerQueuedInto: (turnId: string, queued: QueuedSteer) => Promise<boolean>;
}) {
  return (
    pending: AnswerablePendingInput,
    decline: PendingAnswer,
    draft: ChatDraft,
    {
      onAccepted,
      onDeclineRefused,
      onRefused,
    }: {
      readonly onAccepted: () => void;
      readonly onDeclineRefused: () => void;
      readonly onRefused: ReturnDraft;
    },
  ): boolean => {
    if (busy() || !steersDraft(draft)) {
      return false;
    }
    setSendError(undefined);
    void (async () => {
      // The routing declines only in a thread that sends raw text, so the
      // thread's own mode queues the draft raw, as a steer needs.
      const queued = await enqueue({
        draft,
        messageId: randomUUID(),
        mode: "as-thread",
        onRefused,
      });
      if (queued === undefined) {
        return;
      }
      const answering = answer(pending, decline, {
        onAccepted: (turnId) => {
          onAccepted();
          void steerQueuedInto(turnId, {
            id: queued.id,
            revision: queued.revision,
            text: draft.text,
          });
        },
        // The message stays queued, and is sent once the thread is free.
        onRefused: onDeclineRefused,
      });
      // A turn opened while the draft was queued: the decline was never
      // sent, which the member hears as a refused one.
      if (!answering) {
        onDeclineRefused();
      }
    })();
    return true;
  };
}

/** Asks the server to stop the turn; its stream then ends with the answer stopped. */
function stopTurn({
  signedOut,
  thread,
  turn,
}: {
  signedOut: (error: ApiError) => boolean;
  thread: { source: AccessTokenSource; threadId: string };
  turn: {
    readonly turnId: string | undefined;
    /** Keeps a stop pressed before the server named the turn for it. */
    readonly deferStop?: (() => void) | undefined;
  };
}) {
  const { turnId } = turn;
  if (turnId === undefined) {
    // Not named yet: the request, or its retry after a lost response, is
    // still on its way. The stop reaches the turn once it is named.
    turn.deferStop?.();
    return;
  }
  void (async () => {
    const stopped = await cancelChatTurn({ ...thread, fetch, turnId });
    // Any other failure leaves the answer streaming, so Stop stays offered.
    if (Result.isError(stopped)) {
      signedOut(stopped.error);
    }
  })();
}

/**
 * Queues drafts on the server for the thread: what a send the server
 * refused for a turn or messages ahead becomes, and the composer's queue
 * button while a turn answers.
 */
function useTurnQueue({
  anonymized,
  setSendError,
  signedOut,
  thread: { matterId, source, threadId },
}: {
  anonymized: boolean;
  setSendError: (refusal: SendRefusal | undefined) => void;
  signedOut: (error: ApiError) => boolean;
  thread: {
    matterId: string | undefined;
    source: AccessTokenSource;
    threadId: string;
  };
}) {
  const changed = useChanged();
  /**
   * Queues the draft on the server under `messageId`: it is sent once the
   * thread is free, after what is queued ahead of it. `onRefused` hands the
   * draft back when the server did not queue it either.
   */
  const enqueue = async ({
    draft,
    messageId,
    mode,
    onRefused,
  }: {
    draft: ChatDraft;
    messageId: string;
    mode: DraftSendMode;
    onRefused: ReturnDraft;
  }): Promise<QueuedChatItem | undefined> => {
    const queued = await enqueueChatMessage({
      fetch,
      send: queuedChatSend({
        anonymized: sendsAnonymized({ mode, threadAnonymized: anonymized }),
        files: draft.files,
        matterId,
        messageId,
        text: draft.text,
      }),
      source,
      threadId,
    });
    if (Result.isError(queued)) {
      if (!signedOut(queued.error)) {
        const refusal = sendRefusal(queued.error, draft.files.length > 0);
        setSendError(refusal);
        onRefused(refusal);
      }
      return undefined;
    }
    changed("chatQueues");
    return queued.value;
  };

  /** Queues the draft behind the turn answering now and what waits already. */
  const queue = (draft: ChatDraft, onRefused: ReturnDraft): boolean => {
    setSendError(undefined);
    void enqueue({
      draft,
      messageId: randomUUID(),
      mode: "as-thread",
      onRefused,
    });
    return true;
  };
  return { enqueue, queue };
}

/**
 * Answers what the run of the turn answering now asked, beside the turn:
 * the outcome, or `null` when no turn of this phone runs or the request
 * failed (the card then lets the person answer again).
 */
function useRequestAnswer({
  signedOut,
  thread,
  turn,
}: {
  signedOut: (error: ApiError) => boolean;
  thread: { source: AccessTokenSource; threadId: string };
  turn: ReturnType<typeof useLiveTurn>;
}) {
  /** The requests an answer went out to: each takes one. */
  const answeredRequests = useRef<ReadonlySet<string>>(new Set());
  return async (
    requestId: string,
    reply: ChatLocalRunRequestAnswer,
  ): Promise<ChatLocalRunRequestAnswerOutcome | null> => {
    const { turnId } = turn;
    if (turnId === undefined) {
      return null;
    }
    // The server repeats the first answer's receipt, which would tell a
    // second, different answer that it was taken.
    if (answeredRequests.current.has(requestId)) {
      return { type: "already_resolved" };
    }
    answeredRequests.current = new Set([
      ...answeredRequests.current,
      requestId,
    ]);
    const answered = await answerChatTurnRequest({
      ...thread,
      answer: reply,
      fetch,
      requestId,
      turnId,
    });
    const outcome = Result.isError(answered) ? null : answered.value;
    // Not sent, or refused unsent: the person can answer again.
    if (outcome === null || outcome.type === "refused") {
      answeredRequests.current = new Set(
        [...answeredRequests.current].filter((id) => id !== requestId),
      );
    }
    if (Result.isError(answered)) {
      signedOut(answered.error);
    }
    return outcome;
  };
}

/**
 * Hands a draft to the turn answering now, which goes on with it at the
 * agent's next step, unless no turn of this phone runs or the draft holds
 * files (only text is steered). `onRefused` hands the draft back when the
 * agent did not take it, with `steerRefusal` saying why. A turn that ends
 * before it said hands the draft back too: it may have taken it (its stored
 * answer shows that), it may wait on the member now, and a message sent from
 * here would not go to the member's computer, so nothing is sent on its own.
 */
function useTurnSteer({
  signedOut,
  thread,
  turn,
}: {
  signedOut: (error: ApiError) => boolean;
  thread: { source: AccessTokenSource; threadId: string };
  turn: ReturnType<typeof useLiveTurn>;
}) {
  const [steerRefusal, onRefusal] = useState<ChatLocalRunSteerRefusal>();
  /**
   * A 422 is the API refusing the words before anything was handed over: no
   * stream will ever settle that steer, so it is settled here.
   */
  const settleSteerTextRefused = (inputId: string, error: ApiError) => {
    if (
      error._tag === "ApiRequestError" &&
      error.status === STEER_TEXT_REFUSED_STATUS
    ) {
      turn.settleSteer(inputId, { type: "unsettled" });
    }
  };
  const steer = (draft: ChatDraft, onRefused: () => void): boolean => {
    const { turnId } = turn;
    if (turnId === undefined || !steersDraft(draft)) {
      return false;
    }
    onRefusal(undefined);
    const inputId = randomUUID();
    const settled = turn.awaitSteer(inputId);
    void (async () => {
      const asked = await steerChatTurn({
        ...thread,
        fetch,
        inputId,
        messageSource: { type: CHAT_LOCAL_RUN_STEER_SOURCE.composer },
        text: draft.text,
        turnId,
      });
      // A failed request may still have reached the computer: the turn's
      // stream or its end settles the steer, never a guess.
      if (Result.isError(asked)) {
        settleSteerTextRefused(inputId, asked.error);
        signedOut(asked.error);
      } else if (asked.value.type === "refused") {
        turn.settleSteer(inputId, asked.value);
      }
      const outcome = await settled;
      switch (outcome.type) {
        case "steered":
          return;
        case "refused":
          onRefusal(outcome.reason);
          onRefused();
          return;
        case "unsettled":
          onRefused();
          return;
        default:
          outcome satisfies never;
          panic("Unhandled steer outcome");
      }
    })();
    return true;
  };

  /**
   * Hands queued message `id`, read whole at `revision`, to the turn
   * answering now. Taken, the server removes it from the queue; `false`
   * when the turn did not take it, so the caller sends it next instead.
   */
  const steerQueued = async (queued: QueuedSteer): Promise<boolean> => {
    const { turnId } = turn;
    return turnId === undefined ? false : await steerQueuedInto(turnId, queued);
  };

  /** `steerQueued`, into turn `turnId`, which this render may not know yet. */
  const steerQueuedInto = async (
    turnId: string,
    { id, revision, text }: QueuedSteer,
  ): Promise<boolean> => {
    const settled = turn.awaitSteer(id);
    const asked = await steerChatTurn({
      ...thread,
      fetch,
      inputId: id,
      messageSource: { type: CHAT_LOCAL_RUN_STEER_SOURCE.queued, revision },
      text,
      turnId,
    });
    if (Result.isError(asked)) {
      settleSteerTextRefused(id, asked.error);
      signedOut(asked.error);
    } else if (asked.value.type === "refused") {
      turn.settleSteer(id, asked.value);
    }
    return (await settled).type === "steered";
  };
  return { steer, steerQueued, steerQueuedInto, steerRefusal };
}

/** A queued message read whole at `revision`, to hand to a running turn. */
type QueuedSteer = {
  readonly id: string;
  readonly revision: number;
  readonly text: string;
};

/**
 * Replaces a stored message with its edit and answers it again, unless a
 * turn is still answering. `onAccepted` runs once the server named the turn,
 * when the message and every later one are gone from the stored thread;
 * `onRefused` with why when the server did not take the edit, and the
 * stored thread is as it was.
 */
function turnEdit({
  accept,
  anonymized,
  setSendError,
  start,
  thread,
  turn,
}: {
  /** Names the turn on its connection; a Stop pressed before then reaches it. */
  accept: ReturnType<typeof turnStreams>["accept"];
  anonymized: boolean;
  setSendError: (refusal: SendRefusal | undefined) => void;
  start: ReturnType<typeof turnStreams>["start"];
  thread: {
    matterId: string | undefined;
    source: AccessTokenSource;
    threadId: string;
  };
  turn: ReturnType<typeof useLiveTurn>;
}) {
  return (
    { parts, question, runTarget }: ChatEdit,
    {
      onAccepted,
      onRefused,
    }: {
      readonly onAccepted: () => void;
      readonly onRefused: (error: ApiError) => void;
    },
  ): boolean => {
    if (turn.connection.current !== null) {
      return false;
    }
    setSendError(undefined);
    const opened = turn.open(question, {
      type: "truncates",
      messageId: question.id,
    });
    start(
      opened,
      async () =>
        await editChatTurn({
          ...thread,
          anonymized,
          fetch: streamingFetch,
          messageId: question.id,
          onEvent: turn.applyEvent,
          onTurn: (accepted) => {
            accept(opened, accepted);
            onAccepted();
          },
          parts,
          runId: randomUUID(),
          runTarget,
          signal: opened.controller.signal,
        }),
      onRefused,
    );
    return true;
  };
}

/**
 * The stream side of a turn: settling a stream that ended, rejoining one
 * that broke or that the app left, and starting a request whose stream
 * becomes the live turn. A request the server refused before it named a
 * turn takes the turn off the screen and hands the refusal to `onRefused`.
 */
function turnStreams({
  onSettled,
  signedOut,
  thread,
  turn,
}: {
  onSettled: () => Promise<boolean>;
  signedOut: (error: ApiError) => boolean;
  thread: {
    matterId: string | undefined;
    source: AccessTokenSource;
    threadId: string;
  };
  turn: ReturnType<typeof useLiveTurn>;
}) {
  const { connection } = turn;

  const finish = async (opened: Connection, status?: AnswerStatus) => {
    turn.close(status);
    if (await onSettled()) {
      turn.clear(opened);
    }
  };

  const current = (opened: Connection) =>
    connection.current === opened && !opened.controller.signal.aborted;

  const settle = async (
    opened: Connection,
    read: Result<StreamEnd, StreamBreak>,
  ) => {
    if (!current(opened)) {
      return;
    }
    // A broken stream still names the last event it delivered, so the
    // rejoin does not draw those events a second time.
    const { lastEventId } = Result.isOk(read) ? read.value : read.error;
    if (Result.isError(read) && signedOut(read.error.error)) {
      return;
    }
    if (turn.answer.current.status === "streaming") {
      await rejoin(opened, lastEventId);
      return;
    }
    await finish(opened);
  };

  const rejoin = async (
    opened: Connection,
    lastEventId?: string,
  ): Promise<void> => {
    if (!current(opened)) {
      return;
    }
    if (opened.turnId === undefined) {
      await finish(opened, "failed");
      return;
    }
    const result = await opened.recovery.resume({
      ...thread,
      fetch,
      streamingFetch,
      turnId: opened.turnId,
      lastEventId,
      onEvent: turn.applyEvent,
      active: () => AppState.currentState === "active",
      streaming: () => turn.answer.current.status === "streaming",
    });
    if (!current(opened)) {
      return;
    }
    if (result.isErr()) {
      if (!signedOut(result.error)) {
        await finish(opened, "failed");
      }
      return;
    }
    await finish(opened);
  };

  /** The server named the turn a request started: a Stop pressed before
   *  it did reaches that turn now. */
  const accept = (opened: Connection, accepted: string) => {
    turn.accept(opened, accepted);
    if (opened.stopRequested) {
      stopTurn({ signedOut, thread, turn: { turnId: accepted } });
    }
  };

  const start = (
    opened: Connection,
    request: () => Promise<Result<StreamEnd, StreamBreak>>,
    onRefused: (error: ApiError) => void,
  ) => {
    void (async () => {
      const read = await request();
      if (
        Result.isError(read) &&
        opened.turnId === undefined &&
        current(opened)
      ) {
        turn.close();
        turn.clear(opened);
        if (!signedOut(read.error.error)) {
          onRefused(read.error.error);
        }
        return;
      }
      await settle(opened, read);
    })();
  };

  return { accept, rejoin, start };
}

/**
 * What the screen draws of a turn, and the connection behind it. The
 * answer is kept in a ref beside its state too: a stream's end is handled
 * in the same callback that read its last event, before React has rendered
 * it. A turn the thread opened on starts out live, joined by the effect.
 */
function useLiveTurn(
  activeTurnId: string | null,
  activeTurnSteering: ChatTurnSteering,
) {
  const [live, setLive] = useState<LiveTurn | null>(() =>
    activeTurnId === null
      ? null
      : {
          question: undefined,
          answer: EMPTY_ANSWER,
          startedAt: nowIso(),
          continues: undefined,
          replaces: undefined,
          truncates: undefined,
        },
  );
  const [busy, setBusy] = useState(activeTurnId !== null);
  const [turnId, setTurnId] = useState(activeTurnId ?? undefined);
  /**
   * Whether the turn running or waiting takes a message mid-turn, as the
   * server tells it: the thread's page for the turn it opened on, then the
   * turn's stream. It outlives the stream, since a wait on the member needs
   * it; a new turn takes none until its stream says so.
   */
  const [steering, setSteering] = useState<ChatTurnSteering>(
    activeTurnId === null
      ? CHAT_TURN_STEERING.notSteerable
      : activeTurnSteering,
  );
  const connection = useRef<Connection | null>(null);
  // The connection whose turn is on screen. It outlives `connection`, which
  // is let go as soon as the answer ends, while the thread is still reloading.
  const shownFor = useRef<Connection | null>(null);
  const answer = useRef<StreamedAnswer>(EMPTY_ANSWER);
  /** Steers waiting to hear from the running turn, by input id. */
  const steers = useRef(new Map<string, (outcome: SteerOutcome) => void>());

  const settleSteer = (inputId: string, outcome: SteerOutcome) => {
    const settle = steers.current.get(inputId);
    steers.current.delete(inputId);
    settle?.(outcome);
  };

  const showAnswer = (next: StreamedAnswer) => {
    answer.current = next;
    setLive((shown) => (shown === null ? shown : { ...shown, answer: next }));
  };

  return {
    answer,
    busy,
    connection,
    live,
    steering,
    turnId,
    applyEvent: (event: ChatEvent) => {
      if (event.type === "CUSTOM") {
        if (event.name === CHAT_TURN_STEERING_EVENT) {
          setSteering(event.value.steering);
          return;
        }
        const { inputId, status } = event.value;
        settleSteer(
          inputId,
          status === "steered"
            ? { type: "steered" }
            : { type: "refused", reason: "not_taken" },
        );
        return;
      }
      showAnswer(applyChatEvent(answer.current, event));
    },
    /**
     * The thread's page was read again: a turn whose start the server
     * refused said nothing, so the waiting turn takes messages as the page
     * says, unless a stream is open and says it.
     */
    steeringFromPage: (page: ChatTurnSteering) => {
      const streamOpen = connection.current !== null;
      setSteering((shown) =>
        steeringAfterPageRead({ page, shown, streamOpen }),
      );
    },
    /** What the running turn makes of steer `inputId`, once it says. */
    awaitSteer: async (inputId: string): Promise<SteerOutcome> =>
      await new Promise<SteerOutcome>((resolve) => {
        steers.current.set(inputId, resolve);
      }),
    settleSteer,
    /**
     * A new turn, replacing any still connected: one answering `question`,
     * or one linked to a stored message, which it continues or replaces.
     */
    open: (question: ChatEntry | undefined, link?: StoredLink): Connection => {
      connection.current?.controller.abort();
      const opened = newConnection(undefined);
      connection.current = opened;
      shownFor.current = opened;
      answer.current = EMPTY_ANSWER;
      setLive({
        question,
        answer: EMPTY_ANSWER,
        startedAt: nowIso(),
        continues: link?.type === "continues" ? link.messageId : undefined,
        replaces: link?.type === "replaces" ? link.messageId : undefined,
        truncates: link?.type === "truncates" ? link.messageId : undefined,
      });
      setBusy(true);
      setTurnId(undefined);
      setSteering(CHAT_TURN_STEERING.notSteerable);
      return opened;
    },
    /** A turn the server is running already, which `continues` a stored message. */
    follow: (known: string, continues: string | undefined): Connection => {
      connection.current?.controller.abort();
      const opened = newConnection(known);
      connection.current = opened;
      shownFor.current = opened;
      answer.current = EMPTY_ANSWER;
      setLive({
        question: undefined,
        answer: EMPTY_ANSWER,
        startedAt: nowIso(),
        continues,
        replaces: undefined,
        truncates: undefined,
      });
      setBusy(true);
      setTurnId(known);
      setSteering(CHAT_TURN_STEERING.notSteerable);
      return opened;
    },
    /** A connection to the turn the thread opened on, which starts out live. */
    join: (known: string): Connection => {
      const opened = newConnection(known);
      connection.current = opened;
      shownFor.current = opened;
      return opened;
    },
    /** The server named the turn, so it can be stopped and rejoined. */
    accept: (opened: Connection, accepted: string) => {
      opened.turnId = accepted;
      setTurnId(accepted);
    },
    deferStop: () => {
      const opened = connection.current;
      if (opened !== null && opened.turnId === undefined) {
        opened.stopRequested = true;
      }
    },
    /** The turn is over, ending as `status` when the stream did not say. */
    close: (status?: AnswerStatus) => {
      if (status !== undefined) {
        showAnswer({ ...answer.current, status });
      }
      // The turn is over: a steer it never answered was not taken.
      for (const inputId of [...steers.current.keys()]) {
        settleSteer(inputId, { type: "unsettled" });
      }
      connection.current = null;
      setBusy(false);
      setTurnId(undefined);
    },
    /**
     * Takes `opened`'s turn off the screen. A message sent while the thread
     * was reloading has opened a newer turn, which stays.
     */
    clear: (opened: Connection) => {
      if (shownFor.current !== opened) {
        return;
      }
      shownFor.current = null;
      setLive(null);
    },
  };
}
