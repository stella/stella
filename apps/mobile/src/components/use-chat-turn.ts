import { useRef, useState } from "react";

import { panic, Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { fetch as streamingFetch } from "expo/fetch";
import { AppState } from "react-native";

import type { ChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import type { ChatLocalRunRequestAnswer } from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_LOCAL_RUN_STEER_SOURCE,
  type ChatLocalRunSteerSource,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  CHAT_TURN_STEERING_EVENT,
  type ChatTurnSteering,
} from "@stll/api-contract/chat-send-intent";
import type { ChatThreadSeat } from "@stll/api-contract/chat-thread-seat";
import type { ChatThreadExpectation } from "@stll/api-contract/chat-thread-state";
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
  ServerSendRefusal,
} from "@/state/chat-attachments";
import type { RequestFailure } from "@/state/chat-commands";
import { sentEntry, steeringAfterPageRead } from "@/state/chat-messages";
import type { ChatEntry, ChatRetry } from "@/state/chat-messages";
import { continuationOf } from "@/state/chat-pending-input";
import type {
  PendingAnswer,
  PendingInput,
  RequestAnswerDelivery,
} from "@/state/chat-pending-input";
import {
  type ChatPlace,
  isShownStale,
  isThreadMissing,
  type MessagePlace,
  queuedShownPlace,
  sendToPlace,
} from "@/state/chat-place";
import { queueChatMessage, queuesInstead } from "@/state/chat-queue";
import type { QueuedChatItem } from "@/state/chat-queue";
import { createTurnRecovery } from "@/state/chat-recovery";
import {
  answerChatTurnRequest,
  applyChatEvent,
  cancelChatTurn,
  continueChatTurn,
  continuedAnswer,
  editChatTurn,
  EMPTY_ANSWER,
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
import {
  DRAFT_TAKEN,
  type DraftTake,
  type ReturnDraft,
} from "@/state/composer-drafts";
import { createTurnSteers } from "@/state/turn-steers";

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
 * the edit runs, and the parts it is sent with.
 */
type ChatEdit = {
  readonly question: ChatEntry;
  readonly parts: readonly unknown[];
};

/** What a paused turn waits for, when this phone can give it. */
type AnswerablePendingInput = Exclude<PendingInput, { type: "elsewhere" }>;

type Connection = {
  readonly controller: AbortController;
  turnId: string | undefined;
  readonly recovery: ReturnType<typeof createTurnRecovery>;
  /**
   * A Stop pressed: `deferred` before the server named the turn, which it
   * stops once named, as the web does, or `sent`. One the server did not take
   * is `none` again.
   */
  stop: "none" | "deferred" | "sent";
};

type AnswerCallbacks = {
  /** The server took the answer: `turnId` goes on with it. */
  readonly onAccepted: (turnId: string) => void;
  /**
   * The request ended before the server said it took the answer: refused, or
   * without a word, as when the person left the thread, where `onRefused`
   * does not run.
   */
  readonly onNotTaken?:
    ((reason: "reply-not-sent" | "reply-unconfirmed") => void) | undefined;
  readonly onRefused: () => void;
};

/** Shows why a request of the thread failed, and returns it. */
type ShowFailure = (
  failure: RequestFailure,
  withFiles: boolean,
) => ServerSendRefusal;

type ShowFailureOptions = {
  changed: ReturnType<typeof useChanged>;
  onSettled: () => Promise<boolean>;
  setSendError: (refusal: SendRefusal) => void;
};

const showFailureOf =
  ({ changed, onSettled, setSendError }: ShowFailureOptions): ShowFailure =>
  (failure, withFiles) => {
    const refusal = sendRefusal(failure, withFiles);
    setSendError(refusal);
    // What may have arrived is looked for in both the thread and its queue,
    // which are read again so a message already queued settles in the ledger.
    // A thread that changed since it was shown is read again to be shown, and
    // so is one the server did not find, to say so in its place.
    if (
      failure.undelivered !== "not_sent" ||
      isShownStale(failure) ||
      isThreadMissing(failure)
    ) {
      void onSettled();
      changed("chatQueues");
    }
    return refusal;
  };

const nowIso = () => new Date(epochMilliseconds()).toISOString();

const newConnection = (turnId: string | undefined): Connection => {
  const controller = new AbortController();
  return {
    controller,
    turnId,
    recovery: createTurnRecovery(controller.signal),
    stop: "none",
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

const notifyQueuedSend = (
  onDraftAccepted: () => void,
  changed: ReturnType<typeof useChanged>,
) => {
  onDraftAccepted();
  changed("chatQueues");
  changed("chats");
};

/** Tells the open stream's recovery when the app or the network returns. */
const watchReturns = (
  recovery: () => ReturnType<typeof createTurnRecovery> | undefined,
) => {
  const subscription = AppState.addEventListener("change", (state) => {
    recovery()?.appStateChanged(state);
  });
  const network = watchNetwork((online) => {
    if (online && AppState.currentState === "active") {
      recovery()?.online();
    }
  });
  return () => {
    subscription.remove();
    network?.remove();
  };
};

/** Where the thread runs, and what to do when that was not read. */
type ShownPlace = {
  onStartUnread: () => void;
  place: ChatPlace;
};

/** Sends to the place the thread shows; to none while that was not read. */
const sendingTo =
  <TSent>(
    { onStartUnread, place }: ShownPlace,
    { signal }: AbortController,
    send: (named: MessagePlace) => Promise<Result<TSent, StreamBreak>>,
    onLeft: () => void = () => undefined,
  ) =>
  async (): Promise<Result<TSent, StreamBreak>> =>
    (
      await sendToPlace(
        { onLeft, onUnread: onStartUnread, place, signal },
        send,
      )
    ).mapError((failure) => ({ lastEventId: undefined, ...failure }));

type ChatTurnOptions = {
  activeTurnId: string | null;
  /** Whether that turn takes a message mid-turn, as the thread's page says. */
  activeTurnSteering: ChatTurnSteering;
  /** The thread has sent anonymized text, so a message sent now is anonymized too. */
  anonymized: boolean;
  /** The thread's sends and answers whose outcome is open. */
  commands: ChatCommandLedger;
  /** What a message sent now says of the thread, read as it goes. */
  expectedThread: () => ChatThreadExpectation;
  matterId: string | undefined;
  onDraftAccepted: () => void;
  onSettled: () => Promise<boolean>;
  /** A message was held back: where its chat starts is to be read again. */
  onStartUnread: () => void;
  /** Where the thread's next message runs, as it says above the box. */
  place: ChatPlace;
  /** Whether the thread is the member's own, or a colleague's they work in. */
  seat: ChatThreadSeat["type"];
  source: AccessTokenSource;
  threadId: string;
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
  commands,
  expectedThread,
  matterId,
  onDraftAccepted,
  onSettled,
  onStartUnread,
  place,
  seat,
  source,
  threadId,
}: ChatTurnOptions) => {
  const { end } = useSession();
  const changed = useChanged();
  // What every request about this thread names.
  const thread = { matterId, source, threadId };
  const shownPlace = { onStartUnread, place };
  const turn = useLiveTurn(activeTurnId, activeTurnSteering);
  const { connection } = turn;
  const [sendError, setSendError] = useState<SendRefusal>();

  const signedOut = signsOutOn(() => {
    end(source);
  });

  const streams = turnStreams({ onSettled, signedOut, thread, turn });
  const { accept, rejoin, start } = streams;

  const showFailure = showFailureOf({ changed, onSettled, setSendError });

  const { enqueue, queue } = useTurnQueue({
    anonymized,
    commands,
    seat,
    setSendError,
    showFailure,
    shownPlace,
    signedOut,
    thread,
  });

  /**
   * Sends the draft, unless a turn is still answering. `onRefused` hands the
   * draft back when the server never took it, so it can be sent again.
   */
  const send = (
    draft: ChatDraft,
    onRefused: ReturnDraft,
    mode: DraftSendMode,
  ): DraftTake => {
    if (connection.current !== null) {
      return "failed";
    }
    setSendError(undefined);
    const messageId = randomUUID();
    const opened = turn.open(
      sentEntry({ createdAt: nowIso(), draft, messageId }),
    );
    start(
      opened,
      sendingTo(
        shownPlace,
        opened.controller,
        async (names) =>
          await sendChatMessage({
            ...thread,
            ...draft,
            anonymized: sendsAnonymized({ mode, threadAnonymized: anonymized }),
            commands,
            expectedThread: expectedThread(),
            fetch: streamingFetch,
            newMessageId: messageId,
            onEvent: turn.applyEvent,
            onMessageId: (named) => {
              turn.nameQuestion(opened, named);
            },
            onQueued: () => {
              notifyQueuedSend(onDraftAccepted, changed);
            },
            onTurn: (accepted) => {
              accept(opened, accepted);
              onDraftAccepted();
            },
            runId: randomUUID(),
            ...names,
            signal: opened.controller.signal,
          }),
        // Nothing reached the server, and the box that took the draft is gone.
        () => {
          onRefused("failed");
        },
      ),
      (failure) => {
        // A turn runs or waits, or messages wait ahead: the server starts
        // nothing and the message waits in the queue.
        if (queuesInstead(failure)) {
          void enqueue({ draft, mode, onRefused });
          return;
        }
        onRefused(showFailure(failure, draft.files.length > 0));
      },
    );
    return DRAFT_TAKEN;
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
          commands,
          continuation: {
            messageId: pending.messageId,
            parentRunId: pending.parentRunId,
            ...settles,
          },
          fetch: streamingFetch,
          newCommandId: randomUUID(),
          onEvent: turn.applyEvent,
          onTurn: (accepted) => {
            accept(opened, accepted);
            turn.showContinued(settles.parts);
            onAccepted(accepted);
          },
          runId: randomUUID(),
          runTarget: pending.runTarget,
          signal: opened.controller.signal,
        });
        // Leaving the thread ends the read without an error.
        if (opened.turnId === undefined) {
          onNotTaken?.(
            Result.isError(read) && read.error.undelivered === "not_sent"
              ? "reply-not-sent"
              : "reply-unconfirmed",
          );
        }
        return read;
      },
      onRefused,
    );
    return true;
  };

  const again = {
    accept,
    anonymized,
    setSendError,
    shownPlace,
    start,
    thread,
    turn,
  };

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

  const steers = turnSteerOf({ signedOut, thread, turn });
  const answerRequest = requestAnswerOf({ signedOut, thread, turn });

  const stop = () => {
    const opened = turn.beginStop();
    // The connection knows the turn's name before the screen renders it.
    const turnId = opened?.turnId ?? turn.turnId;
    if (turnId !== undefined) {
      stopTurn({ opened, signedOut, thread, turnId });
    }
  };

  useOpenThread({ activeTurnId, rejoin, turn });

  return {
    answer,
    answerRequest,
    /** The server named the running turn. */
    accepted: turn.turnId !== undefined,
    busy: turn.busy,
    // Before the server names the turn too: the stop then waits for it.
    canStop: turn.turnId !== undefined || turn.busy,
    edit: turnEdit(again),
    follow,
    live: turn.live,
    queue,
    regenerate: regenerateOf({ ...again, showFailure }),
    send,
    sendError,
    steering: turn.steering,
    steeringFromPage: turn.steeringFromPage,
    ...steers,
    stop,
  };
};

type OpenThreadOptions = {
  activeTurnId: string | null;
  rejoin: ReturnType<typeof turnStreams>["rejoin"];
  turn: ReturnType<typeof useLiveTurn>;
};

/** Joins the turn the thread opened with, and ends its stream on leaving. */
function useOpenThread({ activeTurnId, rejoin, turn }: OpenThreadOptions) {
  const { connection } = turn;
  const joinActiveTurn = useLatestCallback(() => {
    if (activeTurnId === null) {
      return;
    }
    void rejoin(turn.join(activeTurnId));
  });

  useMountEffect(() => {
    joinActiveTurn();
    const unwatch = watchReturns(() => connection.current?.recovery);
    return () => {
      unwatch();
      connection.current?.controller.abort();
    };
  });
}

/**
 * Answers the thread's latest message again once its answer failed, unless a
 * turn is still answering. A refusal before the server named a turn is shown
 * where a send's is; the message stays in the thread.
 */
function regenerateOf({
  accept,
  anonymized,
  setSendError,
  showFailure,
  shownPlace,
  start,
  thread,
  turn,
}: {
  /** Names the turn on its connection; a Stop pressed before then reaches it. */
  accept: ReturnType<typeof turnStreams>["accept"];
  anonymized: boolean;
  setSendError: (refusal: SendRefusal | undefined) => void;
  showFailure: ShowFailure;
  shownPlace: ShownPlace;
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
      sendingTo(
        shownPlace,
        opened.controller,
        async (named) =>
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
            shownPlace: named.shownPlace,
            signal: opened.controller.signal,
          }),
      ),
      (failure) => {
        showFailure(failure, false);
      },
    );
    return true;
  };
}

/** Asks the server to stop the turn; its stream then ends with the answer stopped. */
function stopTurn({
  opened,
  signedOut,
  thread,
  turnId,
}: {
  opened: Connection | null;
  signedOut: (error: ApiError) => boolean;
  thread: { source: AccessTokenSource; threadId: string };
  turnId: string;
}) {
  void (async () => {
    const stopped = await cancelChatTurn({ ...thread, fetch, turnId });
    // Any other failure leaves the answer streaming, so Stop stays offered.
    if (Result.isError(stopped)) {
      if (opened !== null) {
        opened.stop = "none";
      }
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
  commands,
  seat,
  setSendError,
  showFailure,
  shownPlace: { onStartUnread, place },
  signedOut,
  thread: { matterId, source, threadId },
}: {
  anonymized: boolean;
  commands: ChatCommandLedger;
  seat: ChatThreadSeat["type"];
  setSendError: (refusal: SendRefusal | undefined) => void;
  showFailure: ShowFailure;
  shownPlace: ShownPlace;
  signedOut: (error: ApiError) => boolean;
  thread: {
    matterId: string | undefined;
    source: AccessTokenSource;
    threadId: string;
  };
}) {
  const changed = useChanged();
  /**
   * Queues the draft on the server: it is sent once the thread is free, after
   * what is queued ahead of it, where the thread shows that it runs now.
   * `onRefused` hands the draft back when the server did not queue it either.
   */
  const enqueue = async ({
    draft,
    mode,
    onRefused,
  }: {
    draft: ChatDraft;
    mode: DraftSendMode;
    onRefused: ReturnDraft;
  }): Promise<QueuedChatItem | undefined> => {
    const queued = await sendToPlace(
      {
        // Leaving the thread takes back nothing that was queued.
        onLeft: () => undefined,
        onUnread: onStartUnread,
        place,
        signal: new AbortController().signal,
      },
      async (_named, shown) =>
        await queueChatMessage({
          ...draft,
          anonymized: sendsAnonymized({ mode, threadAnonymized: anonymized }),
          commands,
          fetch,
          matterId,
          newMessageId: randomUUID(),
          shownPlace: queuedShownPlace({ shown, seat }),
          source,
          threadId,
        }),
    );
    if (Result.isError(queued)) {
      if (!signedOut(queued.error.error)) {
        onRefused(showFailure(queued.error, draft.files.length > 0));
      }
      return undefined;
    }
    changed("chatQueues");
    return queued.value;
  };

  /** Queues the draft behind the turn answering now and what waits already. */
  const queue = (draft: ChatDraft, onRefused: ReturnDraft): DraftTake => {
    setSendError(undefined);
    void enqueue({ draft, mode: "as-thread", onRefused });
    return DRAFT_TAKEN;
  };
  return { enqueue, queue };
}

/**
 * Answers what the run of the turn answering now asked, beside the turn:
 * the outcome, or `null` when no turn of this phone runs or the request
 * failed (the card then lets the person answer again).
 */
function requestAnswerOf({
  signedOut,
  thread,
  turn,
}: {
  signedOut: (error: ApiError) => boolean;
  thread: { source: AccessTokenSource; threadId: string };
  turn: ReturnType<typeof useLiveTurn>;
}) {
  return async (
    requestId: string,
    reply: ChatLocalRunRequestAnswer,
  ): Promise<RequestAnswerDelivery> => {
    const { turnId } = turn;
    if (turnId === undefined) {
      return { type: "not_sent" };
    }
    const answered = await answerChatTurnRequest({
      ...thread,
      answer: reply,
      fetch,
      requestId,
      turnId,
    });
    if (Result.isError(answered)) {
      signedOut(answered.error);
      // Only the outcome the server names says that it does not have the
      // answer: an earlier try of the same may have been taken.
      return { type: "unknown" };
    }
    return answered.value;
  };
}

/**
 * Hands a draft to the turn answering now, which goes on with it at the
 * agent's next step, unless no turn of this phone runs or the draft holds
 * files (only text is steered). `onRefused` hands the draft back when the
 * agent did not take it, with why. A turn that ends before it said hands
 * the draft back too: it may have taken it (its stored
 * answer shows that), it may wait on the member now, and a message sent from
 * here would not go to the member's computer, so nothing is sent on its own.
 */
function turnSteerOf({
  signedOut,
  thread,
  turn,
}: {
  signedOut: (error: ApiError) => boolean;
  thread: { source: AccessTokenSource; threadId: string };
  turn: ReturnType<typeof useLiveTurn>;
}) {
  const steerInto = async ({
    inputId,
    messageSource,
    text,
    turnId,
  }: {
    inputId: string;
    messageSource: ChatLocalRunSteerSource;
    text: string;
    turnId: string;
  }) =>
    await turn.steers.steer({
      inputId,
      liveTurnId: turn.connection.current?.turnId,
      turnId,
      post: async () => {
        const asked = await steerChatTurn({
          ...thread,
          fetch,
          inputId,
          messageSource,
          text,
          turnId,
        });
        if (Result.isError(asked)) {
          signedOut(asked.error);
        }
        return asked;
      },
    });
  const steer = (draft: ChatDraft, onRefused: ReturnDraft): DraftTake => {
    const { turnId } = turn;
    if (turnId === undefined || !steersDraft(draft)) {
      return "failed";
    }
    void (async () => {
      const outcome = await steerInto({
        inputId: randomUUID(),
        messageSource: { type: CHAT_LOCAL_RUN_STEER_SOURCE.composer },
        text: draft.text,
        turnId,
      });
      switch (outcome.type) {
        case "steered":
          return;
        case "refused":
          onRefused({ type: "steer", reason: outcome.reason });
          return;
        case "unsettled":
          onRefused({ type: "steer", reason: "unconfirmed" });
          return;
        default:
          outcome satisfies never;
          panic("Unhandled steer outcome");
      }
    })();
    return DRAFT_TAKEN;
  };

  /**
   * Hands queued message `id`, read whole at `revision`, to the turn
   * answering now. Taken, the server removes it from the queue; `false`
   * when the turn did not take it, so the caller sends it next instead.
   */
  const steerQueued = async ({
    id,
    revision,
    text,
  }: QueuedSteer): Promise<boolean> => {
    const { turnId } = turn;
    if (turnId === undefined) {
      return false;
    }
    const outcome = await steerInto({
      inputId: id,
      messageSource: { type: CHAT_LOCAL_RUN_STEER_SOURCE.queued, revision },
      text,
      turnId,
    });
    return outcome.type === "steered";
  };
  return { steer, steerQueued };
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
  shownPlace,
  start,
  thread,
  turn,
}: {
  /** Names the turn on its connection; a Stop pressed before then reaches it. */
  accept: ReturnType<typeof turnStreams>["accept"];
  anonymized: boolean;
  setSendError: (refusal: SendRefusal | undefined) => void;
  shownPlace: ShownPlace;
  start: ReturnType<typeof turnStreams>["start"];
  thread: {
    matterId: string | undefined;
    source: AccessTokenSource;
    threadId: string;
  };
  turn: ReturnType<typeof useLiveTurn>;
}) {
  return (
    { parts, question }: ChatEdit,
    {
      onAccepted,
      onRefused,
    }: {
      readonly onAccepted: () => void;
      readonly onRefused: (failure: RequestFailure) => void;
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
      sendingTo(
        shownPlace,
        opened.controller,
        async (named) =>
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
            shownPlace: named.shownPlace,
            signal: opened.controller.signal,
          }),
      ),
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
    // The message waits in the thread's queue: no turn started, so there is
    // no answer to rejoin or to call failed. It stays on screen, answerless,
    // until the thread was read with it.
    if (Result.isOk(read) && read.value.queued) {
      await finish(opened, "finished");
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
      onUnheard: turn.unheard,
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
    if (opened.stop === "deferred") {
      opened.stop = "sent";
      stopTurn({ opened, signedOut, thread, turnId: accepted });
    }
  };

  const start = (
    opened: Connection,
    request: () => Promise<Result<StreamEnd, StreamBreak>>,
    onRefused: (failure: RequestFailure) => void,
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
          onRefused(read.error);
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
  const [steers] = useState(createTurnSteers);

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
        steers.settle(
          inputId,
          status === "steered"
            ? { type: "steered" }
            : { type: "refused", reason: "not_taken" },
        );
        return;
      }
      const next = applyChatEvent(answer.current, event);
      const stopping = (connection.current?.stop ?? "none") !== "none";
      // A silence already on its way when Stop was pressed does not come back.
      showAnswer(
        stopping && next.localRunSilent
          ? { ...next, localRunSilent: false }
          : next,
      );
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
    steers,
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
    /** The id the message goes out under, once it is known: an earlier try's
     *  when this is another of the same. */
    nameQuestion: (opened: Connection, id: string) => {
      if (shownFor.current !== opened) {
        return;
      }
      setLive((shown) => {
        if (shown === null) {
          return shown;
        }
        const { question } = shown;
        return question === undefined || question.id === id
          ? shown
          : { ...shown, question: { ...question, id } };
      });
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
    /** The server took the answer the turn continues with, before any of
     *  the turn's own answer arrived. */
    showContinued: (parts: readonly unknown[]) => {
      showAnswer(continuedAnswer(parts));
    },
    /** The server named the turn, so it can be stopped and rejoined. */
    accept: (opened: Connection, accepted: string) => {
      opened.turnId = accepted;
      setTurnId(accepted);
    },
    /** Stop was pressed: the connection whose turn it stops, once the server
     *  has named the turn. */
    beginStop: () => {
      if (answer.current.localRunSilent) {
        showAnswer({ ...answer.current, localRunSilent: false });
      }
      const opened = connection.current;
      if (opened !== null) {
        opened.stop = opened.turnId === undefined ? "deferred" : "sent";
      }
      return opened;
    },
    /** Nothing is heard of the run while the phone rejoins it:
     *  the word that its silence is over may never come. */
    unheard: () => {
      if (answer.current.localRunSilent) {
        showAnswer({ ...answer.current, localRunSilent: false });
      }
    },
    /** The turn is over, ending as `status` when the stream did not say. */
    close: (status?: AnswerStatus) => {
      if (status !== undefined) {
        showAnswer({ ...answer.current, status });
      }
      connection.current = null;
      steers.close();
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
