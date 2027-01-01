import { Suspense, use, useRef, useState, useTransition } from "react";
import type { ReactElement, ReactNode } from "react";

import { Result } from "better-result";
import { GlassView } from "expo-glass-effect";
import { Platform, RefreshControl, StyleSheet, View } from "react-native";
import { useTranslations } from "use-intl";

import type { ChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_SEND_INTENT,
  CHAT_TURN_STEERING,
  chatSendIntent,
  type ChatSendWait,
  type ChatThreadSendState,
  type ChatTurnSteering,
} from "@stll/api-contract/chat-send-intent";
import type {
  ChatThreadSeat,
  QueuedMessageRights,
} from "@stll/api-contract/chat-thread-seat";
import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";
import {
  expectedThreadOf,
  isMissingThreadGone,
} from "@stll/api-contract/chat-thread-state";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { StellaMark } from "@stll/ui/stella-mark";
import { Text } from "@stll/ui/text";

import { useChangeListener } from "@/components/changes";
import { ChatBackgroundTasks } from "@/components/chat-background-tasks";
import { ChatComposer } from "@/components/chat-composer";
import { ChatDraftDocuments } from "@/components/chat-draft-document";
import { ChatInputCard, compiledDocuments } from "@/components/chat-input-card";
import type {
  AnswerPendingInput,
  InputNotice,
} from "@/components/chat-input-card";
import { ChatMessage } from "@/components/chat-message";
import { useMessageEdit } from "@/components/chat-message-edit";
import { ChatQueueList } from "@/components/chat-queue-list";
import type { QueueThreadState } from "@/components/chat-queue-list";
import { ChatRunsOn } from "@/components/chat-runs-on";
import { ChatThreadGone, isChatGone } from "@/components/chat-thread-gone";
import {
  ChatThreadViewOnlyFooter,
  ContinueInOwnChatButton,
  scopeLockedFor,
  useNewestRead,
  useThreadSeat,
} from "@/components/chat-thread-reader";
import {
  ChatThreadShareBar,
  SharedChatContextNotice,
} from "@/components/chat-thread-share-bar";
import { EmptyCard, screenStyles } from "@/components/empty-state-screen";
import { LocalRunRequestCard } from "@/components/local-run-request-card";
import { ReadingAnchoredList } from "@/components/reading-anchor";
import type { ReadingAnchoredListHandle } from "@/components/reading-anchor";
import { PagingFooter, RetryButton } from "@/components/retry-button";
import type { PagingState } from "@/components/retry-button";
import {
  EarlierVersionComments,
  SoughtComment,
  ThreadCommentsProvider,
  ThreadCommentsStatus,
} from "@/components/thread-comments";
import { ThreadDrafts, useThreadDrafts } from "@/components/thread-drafts";
import { ThreadMatter } from "@/components/thread-matter";
import { ThreadSteps } from "@/components/thread-steps";
import { useChatFailureText } from "@/components/use-chat-failure-text";
import { useAppReturn, useChatPlace } from "@/components/use-chat-place";
import { useChatTurn } from "@/components/use-chat-turn";
import type { LiveTurn } from "@/components/use-chat-turn";
import { useMarkChatReadWhileOpen } from "@/components/use-mark-chat-read";
import { WriteFailureNotice } from "@/components/write-failure";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { ArrowDownIcon } from "@/icons.gen";
import { getChatCommands } from "@/native/chat-commands";
import { getChatDrafts } from "@/native/chat-drafts";
import type { ApiError, Load } from "@/state/api-request";
import { steersDraft } from "@/state/chat-attachments";
import type { ChatDraft, DraftSendMode } from "@/state/chat-attachments";
import { shownBeforeEdit } from "@/state/chat-edit";
import { chatFailureStepsKey } from "@/state/chat-failure";
import { createChatFileDocuments } from "@/state/chat-file-save";
import {
  prependOlderPage,
  readChatThread,
  readOlderChatMessages,
  withLatestPage,
} from "@/state/chat-messages";
import type { ChatEntry, ChatMessagesPage } from "@/state/chat-messages";
import {
  askedQuestionsOf,
  isSamePendingInput,
  liveQuestionOf,
  messageWaitOf,
  pendingAnswerOfReply,
  replyPlaceholderKey,
  replyToLiveQuestion,
  showsPendingInput,
} from "@/state/chat-pending-input";
import type { PendingInput } from "@/state/chat-pending-input";
import type { ChatPlace } from "@/state/chat-place";
import { answerEntry, turnParts } from "@/state/chat-stream";
import { OWN_PRIVATE_ACCESS } from "@/state/chat-thread-shares";
import {
  DRAFT_TAKEN,
  type DraftTake,
  type ReturnDraft,
} from "@/state/composer-drafts";
import { createUserFileLinks } from "@/state/user-file-image";
import { useAppColors } from "@/theme";

const EMPTY_PAGE: Omit<ChatMessagesPage, "place"> = {
  stored: false,
  entries: [],
  shown: new Set(),
  olderCursor: null,
  activeTurnId: null,
  activeTurnSteering: CHAT_TURN_STEERING.notSteerable,
  usedAnonymization: false,
  pendingInput: null,
  retry: null,
  // A chat this phone just started is the person's own, shared with no one.
  access: OWN_PRIVATE_ACCESS,
  authorship: { type: "owner" },
};

/**
 * Loads one thread's latest messages, and again on every pull to refresh. A
 * `fresh` thread is one this phone just named; the server creates it with
 * its first message, so there is nothing to load yet but where it starts.
 */
type ThreadProps = {
  /** Dictated text a new conversation's message starts with (`src/app/dictation.tsx`). */
  dictated: string | undefined;
  /** The kept dictation `dictated` is, if it was one. */
  keptId?: string | undefined;
  fresh: boolean;
  /** The thread's matter; the server refuses a matter's thread read without it. */
  matterId: string | undefined;
  /** A share from another app a new conversation starts with. */
  shareId: string | undefined;
  /** Place the owner's Share button in the navigation bar instead of above the messages. */
  shareInHeader?: boolean | undefined;
  /** The comment a notification opened the chat at. */
  soughtCommentId?: string | undefined;
  source: AccessTokenSource;
  threadId: string;
};
export const ChatThreadView = (props: ThreadProps) => (
  <ThreadVisit
    key={JSON.stringify([
      props.source.session()?.signInId,
      props.matterId,
      props.threadId,
      props.fresh,
      props.soughtCommentId,
    ])}
    {...props}
  />
);

type ReadThreadOptions = {
  end: ReturnType<typeof useSession>["end"];
  matterId: string | undefined;
  source: AccessTokenSource;
  threadId: string;
};

/** Reads the thread; a lost sign-in ends the session. */
const readThread = async (
  { end, ...thread }: ReadThreadOptions,
  allowMissingThread = false,
) => {
  const result = await readChatThread({ ...thread, allowMissingThread, fetch });
  if (Result.isError(result) && result.error._tag === "SignedOutError") {
    end(thread.source);
  }
  return result;
};

/** Where a chat the server does not hold yet starts; null: not read. */
const readStart = async (thread: ReadThreadOptions) => {
  const result = await readThread(thread, true);
  return Result.isOk(result) && result.value.place.type === "read"
    ? result.value.place
    : null;
};

/**
 * What this phone holds of the thread. Only a conversation started here may be
 * stored by a message; any other is the server's, and one the server does not
 * find is gone.
 */
const useThreadPresence = (isStartedHere: () => boolean) => {
  const [stored, setStored] = useState(() => !isStartedHere());
  const [gone, setGone] = useState(false);
  return {
    expected: () => expectedThreadOf({ startedHere: isStartedHere() }),
    gone,
    isStartedHere,
    /** The server holds the thread for good. */
    kept: () => {
      setStored(true);
    },
    /** A read sets out; whether the thread was started here counts from now:
     *  its first message may be accepted before the read lands without it. */
    watchRead: () => {
      const startedHere = isStartedHere();
      return {
        found: () => {
          setGone(false);
        },
        missed: (error: ApiError) => {
          if (isMissingThreadGone({ startedHere }) && isChatGone(error)) {
            setGone(true);
          }
        },
      };
    },
    stored,
  };
};
type ThreadPresence = ReturnType<typeof useThreadPresence>;

type ThreadLoad = Load<ChatMessagesPage> & {
  /** Whether the thread had no accepted message as the read set out. */
  startedHere: boolean;
};

const ThreadVisit = ({
  dictated,
  keptId,
  fresh,
  matterId,
  shareId,
  shareInHeader = false,
  soughtCommentId,
  source,
  threadId,
}: ThreadProps) => {
  const { end } = useSession();
  const [links] = useState(() =>
    createUserFileLinks({ fetch, now: epochMilliseconds, source }),
  );
  const startFileDocuments = () =>
    createChatFileDocuments({ fetch, source, threadId });
  const [fileDocuments, setFileDocuments] = useState(startFileDocuments);
  // In the change's transition, so the files keep what they show until the
  // new read settles. A matter that closed or was renamed changes it as well.
  useChangeListener(["documents", "matters"], () => {
    setFileDocuments(startFileDocuments());
  });
  const thread = { end, matterId, source, threadId };
  const session = source.session();
  const isStartedHere = () =>
    session !== undefined &&
    getChatDrafts().isStartedHere({ fresh, session, threadId });
  // Decided as the screen opens: the draft and what it was opened with stay
  // the same screen's once its first message is accepted.
  const [opensNew] = useState(isStartedHere);
  const loadThread = async (): Promise<ThreadLoad> => {
    const startedHere = isStartedHere();
    const result = await readThread(thread);
    return { loadedAt: epochMilliseconds(), result, startedHere };
  };
  const [load, setLoad] = useState(async (): Promise<ThreadLoad> =>
    opensNew
      ? {
          startedHere: true,
          loadedAt: epochMilliseconds(),
          result: Result.ok({
            ...EMPTY_PAGE,
            place: { type: "reading", start: readStart(thread) },
          }),
        }
      : await loadThread(),
  );
  // Kept over a reload, which reads a thread this phone just named as well.
  const presence = useThreadPresence(isStartedHere);
  const [refreshing, startRefresh] = useTransition();
  const reload = () => {
    startRefresh(() => {
      setFileDocuments(startFileDocuments());
      setLoad(loadThread());
    });
  };

  if (!session) {
    return null;
  }
  return (
    <ThreadDrafts
      commands={getChatCommands().of(session)}
      destination={{
        session: {
          signInId: session.signInId,
          userId: session.userId,
          serverUrl: session.serverUrl,
        },
        matterId,
        threadId,
        fresh: opensNew,
      }}
      dictated={opensNew ? dictated : undefined}
      keptId={keptId}
      refreshing={refreshing}
      shareId={opensNew ? shareId : undefined}
    >
      <ThreadMatter value={matterId}>
        <ThreadSteps
          value={{ source, threadId, links, fileDocuments, fresh: opensNew }}
        >
          <Suspense fallback={<Loader style={styles.fill} />}>
            <LoadedThread
              load={load}
              matterId={matterId}
              onReload={reload}
              presence={presence}
              refreshing={refreshing}
              shareInHeader={shareInHeader}
              soughtCommentId={soughtCommentId}
              source={source}
              threadId={threadId}
            />
          </Suspense>
        </ThreadSteps>
      </ThreadMatter>
    </ThreadDrafts>
  );
};

const LoadedThread = ({
  load,
  matterId,
  onReload,
  presence,
  refreshing,
  shareInHeader,
  soughtCommentId,
  source,
  threadId,
}: {
  load: Promise<ThreadLoad>;
  matterId: string | undefined;
  onReload: () => void;
  presence: ThreadPresence;
  refreshing: boolean;
  shareInHeader: boolean;
  soughtCommentId: string | undefined;
  source: AccessTokenSource;
  threadId: string;
}) => {
  const t = useTranslations();
  const { loadedAt, result, startedHere } = use(load);

  if (Result.isError(result)) {
    if (isMissingThreadGone({ startedHere }) && isChatGone(result.error)) {
      return <ChatThreadGone />;
    }
    // The session provider is already returning to sign-in.
    return result.error._tag === "SignedOutError" ? null : (
      <View style={styles.padded}>
        <EmptyCard
          description={t("chat.threadLoadFailed")}
          title={t("tabs.chat")}
        >
          <RetryButton label={t("chat.retry")} onPress={onReload} />
        </EmptyCard>
      </View>
    );
  }

  return (
    <ThreadMessages
      firstPage={result.value}
      // A refresh starts over from the thread's newest page.
      key={loadedAt}
      matterId={matterId}
      onReload={onReload}
      presence={presence}
      refreshing={refreshing}
      shareInHeader={shareInHeader}
      soughtCommentId={soughtCommentId}
      source={source}
      threadId={threadId}
    />
  );
};

/**
 * The thread newest at the bottom, as a chat reads, with the message box
 * under it. The list is inverted so it opens on the latest message;
 * scrolling up past the oldest loaded one fetches the page before it. A turn
 * answering now sits after the stored messages until it is over and the
 * stored thread is loaded again in its place. A turn that waits for the
 * person ends the thread with what it waits for, answered right there.
 */
/**
 * The stored message whose turn waits, when the page holds it: what the
 * waiting turn asks is its sender's to answer.
 */
const pausedEntryOf = (
  entries: readonly ChatEntry[],
  pending: PendingInput | null,
): ChatEntry | undefined =>
  pending === null || pending.type === "elsewhere"
    ? undefined
    : entries.find(({ id }) => id === pending.messageId);

/**
 * The question this phone just sent, named as the member in a shared chat,
 * as the web names a message on its way; the stored page names it next.
 */
const namedOwn = (
  entry: ChatEntry,
  self: ChatThreadPerson | undefined,
): ChatEntry =>
  self === undefined || entry.role !== "user" || entry.author !== undefined
    ? entry
    : { ...entry, author: self };

/**
 * Under the newest stored message: the turn answering now, what its run on
 * the person's computer asks, and what a paused turn waits for, answered
 * right there when the turn is the member's own.
 */
const ThreadEnd = ({
  answerable,
  entries,
  inputNotice,
  onAnswer,
  onRefresh,
  pending,
  self,
  source,
  storedTurnId,
  threadId,
  turn,
}: {
  answerable: boolean;
  entries: readonly ChatEntry[];
  /** In a shared chat, the member, who the question they just sent names. */
  self: ChatThreadPerson | undefined;
  inputNotice: InputNotice | undefined;
  onAnswer: AnswerPendingInput;
  onRefresh: () => Promise<boolean>;
  pending: PendingInput | null;
  source: AccessTokenSource;
  storedTurnId: string | null;
  threadId: string;
  turn: ReturnType<typeof useChatTurn>;
}) => {
  const { live } = turn;
  return (
    <View style={styles.live}>
      <ThreadCommentsStatus />
      {live === null ? null : (
        <LiveTurnView
          accepted={turn.accepted}
          continued={entries.find(({ id }) => id === live.continues)}
          self={self}
          turn={live}
        />
      )}
      {live?.answer.status === "streaming" ? (
        <LocalRunRequestCard
          onAnswer={turn.answerRequest}
          requests={live.answer.localRunRequests}
          source={source}
          threadId={threadId}
        />
      ) : null}
      {answerable &&
      showsPendingInput(
        live === null
          ? null
          : {
              streaming: live.answer.status === "streaming",
              continues: live.continues,
            },
      ) ? (
        <ChatInputCard
          busy={turn.busy}
          notice={inputNotice}
          onAnswer={onAnswer}
          onRefresh={onRefresh}
          pending={pending}
          source={source}
          threadId={threadId}
          turnId={storedTurnId}
        />
      ) : null}
    </View>
  );
};

/**
 * A conversation with nothing in it yet is the web's new chat: the mark, the
 * greeting and the message box together, centred, not a card over a box at
 * the bottom. A chat shared with the reader always holds what was shared, so
 * it never opens as one; nor does one the server stores, whose first message
 * may still wait in its queue.
 */
const opensAsNewChat = ({
  cursor,
  live,
  seat,
  shown,
  stored,
}: {
  cursor: string | null;
  live: LiveTurn | null;
  seat: ChatThreadSeat;
  shown: readonly ChatEntry[];
  stored: boolean;
}): boolean =>
  !stored &&
  shown.length === 0 &&
  live === null &&
  cursor === null &&
  seat.type === "owner";

/**
 * The stored messages shown beside the live turn. A turn that resumes a paused
 * message adds to it, so the stored message stays; any other live turn stands
 * in for its stored copy, and for the failed answer it replaces, an edit for
 * every message from the edited one.
 */
const shownBeside = (
  entries: readonly ChatEntry[],
  live: LiveTurn | null,
): readonly ChatEntry[] =>
  shownBeforeEdit(entries, live?.truncates).filter(
    (entry) =>
      entry.id === live?.continues ||
      (entry.id !== live?.answer.messageId &&
        entry.id !== live?.question?.id &&
        entry.id !== live?.replaces),
  );

/** Every message on screen: the live turn shows its own question. */
const messageIdsOf = (
  shown: readonly ChatEntry[],
  live: LiveTurn | null,
): string[] => {
  const question = live?.question;
  const ids = shown.map(({ id }) => id);
  return question === undefined ? ids : [...ids, question.id];
};

/** Brings a message into view, or with none the end of the chat. */
const revealMessage = (
  list: ReadingAnchoredListHandle | null,
  live: LiveTurn | null,
  messageId: string | null,
): void => {
  // The live turn, with its question, is below every row.
  if (messageId === null || messageId === live?.question?.id) {
    list?.scrollToStart();
  } else {
    list?.scrollToRow(messageId);
  }
};

type ThreadEntryProps = {
  entry: ChatEntry;
  onLongPress: (() => void) | undefined;
  onRetry: (() => void) | undefined;
};

/** A message, then the drafts it wrote, each opening its pages, and what was
 *  said about an answer replaced after it. */
const ThreadEntry = ({ entry, onLongPress, onRetry }: ThreadEntryProps) => {
  const message = (
    <ChatMessage entry={entry} onLongPress={onLongPress} onRetry={onRetry} />
  );
  return (
    <>
      {entry.drafts.length === 0 ? (
        message
      ) : (
        <View style={styles.live}>
          {message}
          <ChatDraftDocuments drafts={entry.drafts} />
        </View>
      )}
      <EarlierVersionComments afterMessageId={entry.id} />
    </>
  );
};

type ThreadMessagesProps = {
  firstPage: ChatMessagesPage;
  matterId: string | undefined;
  onReload: () => void;
  presence: ThreadPresence;
  refreshing: boolean;
  shareInHeader: boolean;
  soughtCommentId: string | undefined;
  source: AccessTokenSource;
  threadId: string;
};

const ThreadMessages = ({
  firstPage,
  matterId,
  onReload,
  presence,
  refreshing,
  shareInHeader,
  soughtCommentId,
  source,
  threadId,
}: ThreadMessagesProps) => {
  const t = useTranslations("chat");
  const { end } = useSession();
  const {
    access,
    actsOn,
    queuedRightsOf,
    read: readSeat,
    readOlder,
    seat,
    personOf,
    self,
    shared,
  } = useThreadSeat({ firstPage, source });
  const { accepted, commands } = useThreadDrafts();
  const keep = () => {
    presence.kept();
    accepted();
  };
  const messages = useLoadedMessages({
    commands,
    firstPage,
    matterId,
    onOlder: readOlder,
    source,
    threadId,
  });
  const { cursor, entries, loadOlder, older, place, setEntries, showLatest } =
    messages;
  const [anonymized, setAnonymized] = useState(firstPage.usedAnonymization);
  const { gone, stored } = presence;
  const [pending, setPending] = useState(firstPage.pendingInput);
  const [storedTurnId, setStoredTurnId] = useState(firstPage.activeTurnId);
  const [retry, setRetry] = useState(firstPage.retry);
  const [inputNotice, setInputNotice] = useState<InputNotice>();
  const startRead = useNewestRead();
  const turn = useChatTurn({
    commands,
    expectedThread: presence.expected,
    onDraftAccepted: keep,
    activeTurnId: firstPage.activeTurnId,
    activeTurnSteering: firstPage.activeTurnSteering,
    anonymized,
    matterId,
    onSettled: async () => {
      // Unread, the answer stays as it streamed until the next refresh.
      if ((await showStoredThread()) === null) {
        return false;
      }
      setInputNotice(undefined);
      return true;
    },
    onStartUnread: messages.readStartAgain,
    place,
    seat: seat.type,
    source,
    threadId,
  });
  const { live } = turn;
  const markFailure = useMarkChatReadWhileOpen({
    answer: live?.answer.status === "streaming" ? "streaming" : "settled",
    matterId,
    revision: entries.at(-1)?.id ?? null,
    source,
    threadId,
  });
  const shown = shownBeside(entries, live);
  const isNew = opensAsNewChat({ cursor, live, seat, shown, stored });
  useAppReturn(isNew ? messages.readStartAnew : null);
  // Only the thread's latest answer is answered again, and only while no
  // turn runs.
  const retryFor = (entry: ChatEntry) =>
    retry === null ||
    live !== null ||
    entry.id !== retry.answerId ||
    !actsOn(entry)
      ? undefined
      : () => {
          turn.regenerate(retry);
        };

  const readOlderPage = () => {
    void loadOlder();
  };

  /** Also how a first message whose answer was lost counts as accepted. A
   *  thread without one may still go with its refused message. */
  const keepIfAccepted = (page: ChatMessagesPage) => {
    if (page.entries.length > 0 && presence.isStartedHere()) {
      keep();
    }
  };
  useMountEffect(() => {
    keepIfAccepted(firstPage);
  });

  /**
   * Reads the thread again and shows it as stored; `null` when it could not
   * be read (a lost sign-in ends the session).
   */
  const showStoredThread = async () => {
    const newest = startRead();
    const { found, missed } = presence.watchRead();
    const latest = await readChatThread({ fetch, matterId, source, threadId });
    if (Result.isError(latest)) {
      if (latest.error._tag === "SignedOutError") {
        end(source);
      }
      missed(latest.error);
      return null;
    }
    if (!newest()) {
      return latest.value;
    }
    if (readSeat(latest.value)) {
      onReload();
      return latest.value;
    }
    showLatest(latest.value);
    found();
    keepIfAccepted(latest.value);
    setAnonymized(latest.value.usedAnonymization);
    setPending(latest.value.pendingInput);
    setStoredTurnId(latest.value.activeTurnId);
    setRetry(latest.value.retry);
    turn.steeringFromPage(latest.value.activeTurnSteering);
    return latest.value;
  };
  useChangeListener(["chatShares"], () => {
    void showStoredThread();
  });

  /**
   * The server did not take an answer to `asked`: a turn answered elsewhere is
   * followed, and one still waiting keeps its card, which says it failed.
   */
  const answerRefused = (
    asked: Exclude<PendingInput, { type: "elsewhere" }>,
  ) => {
    void (async () => {
      const latest = await showStoredThread();
      if (latest === null) {
        setInputNotice("failed");
        return;
      }
      const { activeTurnId, pendingInput } = latest;
      if (isSamePendingInput(asked, pendingInput)) {
        setInputNotice("failed");
        return;
      }
      setInputNotice("alreadyAnswered");
      if (activeTurnId !== null) {
        turn.follow(activeTurnId, asked.messageId);
      }
    })();
  };

  // Refresh only the transcript. Reloading the whole screen would discard
  // an unsent message when returning from the browser.
  const refreshPending = async () => {
    const latest = await showStoredThread();
    if (latest === null) {
      return false;
    }
    setInputNotice(undefined);
    if (latest.pendingInput === null && latest.activeTurnId !== null) {
      turn.follow(latest.activeTurnId, undefined);
    }
    return true;
  };

  const answer: AnswerPendingInput = (reply, onNotTaken) => {
    if (pending === null || pending.type === "elsewhere") {
      onNotTaken?.();
      return;
    }
    const asked = pending;
    setInputNotice(undefined);
    const sent = turn.answer(asked, reply, {
      onAccepted: () => {
        setPending(null);
      },
      onNotTaken,
      onRefused: () => {
        answerRefused(asked);
      },
    });
    if (!sent) {
      onNotTaken?.();
    }
  };

  /**
   * The server sent a queued message as a turn this phone did not start:
   * the thread is read again and that turn followed.
   */
  const followServerTurn = () => {
    void refreshPending();
  };

  const { placeholderKey, queue, send, steer, steerOffered } = sendRoutingOf({
    anonymized,
    answerable: actsOn(pausedEntryOf(entries, pending)),
    documentFailed: t("documentFailed"),
    answerRefused,
    pending,
    setInputNotice,
    setPending,
    turn,
  });

  const edits = useMessageEdit({
    onRefused: showStoredThread,
    setEntries,
    source,
    threadId,
    turn,
  });

  if (isNew && !gone) {
    return <EmptyThreadLanding place={place} turn={turn} />;
  }

  return (
    <ThreadCommentsProvider
      loaded={{
        hasOlder: cursor !== null,
        messageIds: messageIdsOf(shown, live),
      }}
      sought={soughtCommentId}
      source={source}
      stored={stored}
      threadId={threadId}
    >
      <View style={styles.fill}>
        {gone ? (
          <ChatThreadGone />
        ) : (
          <>
            <ChatThreadShareBar
              access={access}
              inHeader={shareInHeader}
              matterId={matterId}
              seat={seat}
              source={source}
              stored={entries.length > 0}
              threadId={threadId}
            />
            <ThreadTranscript
              end={
                <ThreadEnd
                  answerable={actsOn(pausedEntryOf(entries, pending))}
                  entries={entries}
                  inputNotice={inputNotice}
                  onAnswer={answer}
                  onRefresh={refreshPending}
                  pending={pending}
                  self={self}
                  source={source}
                  storedTurnId={storedTurnId}
                  threadId={threadId}
                  turn={turn}
                />
              }
              entries={shown}
              live={live}
              loadOlder={readOlderPage}
              older={older}
              // Remounting the transcript aborts the request. Wait until the
              // server has named a turn that the new view can rejoin.
              onRefresh={turn.busy && !turn.accepted ? undefined : onReload}
              refreshing={refreshing}
              renderEntry={(entry) => (
                <ThreadEntry
                  entry={entry}
                  onLongPress={
                    actsOn(entry) ? edits.longPressOf(entry) : undefined
                  }
                  onRetry={retryFor(entry)}
                />
              )}
            />
          </>
        )}
        <ThreadBottom
          editForm={edits.form}
          gone={gone}
          markFailure={markFailure}
          matterId={matterId}
          onQueue={queue}
          onSend={send}
          onSteer={steer}
          onSentByServer={followServerTurn}
          place={place}
          queuedRightsOf={queuedRightsOf}
          seat={seat}
          personOf={personOf}
          questionPlaceholder={placeholderKey && t(placeholderKey)}
          self={self}
          shared={shared}
          source={source}
          steerOffered={steerOffered}
          threadId={threadId}
          turn={turn}
          waiting={pending !== null}
        />
      </View>
    </ThreadCommentsProvider>
  );
};

type ThreadTranscriptProps = {
  /** What stands below the newest message. */
  end: ReactElement;
  entries: readonly ChatEntry[];
  live: ReturnType<typeof useChatTurn>["live"];
  loadOlder: () => void;
  older: PagingState;
  onRefresh: (() => void) | undefined;
  refreshing: boolean;
  renderEntry: (entry: ChatEntry) => ReactElement;
};

/** The thread's messages, newest at the bottom, with a way back down to it. */
const ThreadTranscript = ({
  end,
  entries,
  live,
  loadOlder,
  older,
  onRefresh,
  refreshing,
  renderEntry,
}: ThreadTranscriptProps) => {
  const t = useTranslations("chat");
  const colors = useAppColors();
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const listHandle = useRef<ReadingAnchoredListHandle>(null);
  return (
    <View style={styles.listFrame}>
      <SoughtComment
        loadOlder={loadOlder}
        older={older}
        reveal={(messageId) => {
          revealMessage(listHandle.current, live, messageId);
        }}
      />
      <ReadingAnchoredList
        contentContainerStyle={styles.content}
        data={entries.toReversed()}
        handle={listHandle}
        inverted
        keyExtractor={(entry) => entry.id}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        // Inverted, the footer sits above the oldest message.
        ListFooterComponent={
          <PagingFooter
            label={t("loadOlderFailed")}
            onRetry={loadOlder}
            state={older}
          />
        }
        // And the header below the newest.
        ListHeaderComponent={end}
        onAwayFromStartChange={setAwayFromLatest}
        onEndReached={loadOlder}
        onEndReachedThreshold={0.5}
        refreshControl={
          <RefreshControl
            onRefresh={onRefresh}
            refreshing={refreshing}
            tintColor={colors.muted}
          />
        }
        renderItem={({ item }) => renderEntry(item)}
      />
      {awayFromLatest ? (
        <ScrollToLatestButton
          onPress={() => {
            listHandle.current?.scrollToStart();
          }}
        />
      ) : null}
    </View>
  );
};

/**
 * Under the thread: for a viewer, the footer that says who sends here and
 * offers a chat of their own; for its owner or a co-worker, the queue and
 * the message box, with a shared chat's notices above them, or the form of
 * an edit in their place.
 */
const ThreadBottom = ({
  editForm,
  gone,
  markFailure,
  matterId,
  onQueue,
  onSend,
  onSteer,
  onSentByServer,
  place,
  queuedRightsOf,
  questionPlaceholder,
  seat,
  personOf,
  self,
  shared,
  source,
  steerOffered,
  threadId,
  turn,
  waiting,
}: {
  editForm: ReactNode;
  /** The thread can no longer be opened: only an edit left open stays, to
   *  copy what it holds. */
  gone: boolean;
  markFailure: ReturnType<typeof useMarkChatReadWhileOpen>;
  matterId: string | undefined;
  onQueue: ReturnType<typeof sendRoutingOf>["queue"];
  onSend: ReturnType<typeof sendRoutingOf>["send"];
  onSteer: ReturnType<typeof sendRoutingOf>["steer"];
  onSentByServer: () => void;
  place: ChatPlace;
  queuedRightsOf: (senderUserId: string) => QueuedMessageRights;
  /** What the box asks for while a message answers a question. */
  questionPlaceholder: string | undefined;
  seat: ChatThreadSeat;
  personOf: ((userId: string) => ChatThreadPerson | undefined) | undefined;
  self: ChatThreadPerson | undefined;
  shared: boolean;
  source: AccessTokenSource;
  steerOffered: boolean;
  threadId: string;
  turn: ReturnType<typeof useChatTurn>;
  waiting: boolean;
}) => {
  const t = useTranslations("chat");
  const tShare = useTranslations("chat.share");
  const { commands, drafts } = useThreadDrafts();
  const markFailureNotice =
    markFailure === null ? null : (
      <View style={styles.markFailure}>
        <WriteFailureNotice
          failure={markFailure}
          message={t("markReadFailed")}
        />
      </View>
    );
  if (seat.type === "view") {
    return gone ? null : (
      <View style={screenStyles.readable}>
        {markFailureNotice}
        <ChatThreadViewOnlyFooter
          matterId={matterId}
          owner={seat.access.owner}
          source={source}
          threadId={threadId}
        />
      </View>
    );
  }
  return (
    <View style={screenStyles.readable}>
      {editForm}
      <View style={editForm === null && !gone ? undefined : styles.hidden}>
        {markFailureNotice}
        {shared ? <SharedChatContextNotice seat={seat} self={self} /> : null}
        {scopeLockedFor(seat, turn.sendError) ? (
          <ContinueInOwnChatButton
            matterId={matterId}
            source={source}
            threadId={threadId}
          />
        ) : null}
        {seat.type === "owner" && !turn.busy && !waiting ? (
          <ChatBackgroundTasks source={source} threadId={threadId} />
        ) : null}
        <ChatQueueList
          commands={commands}
          onEdit={drafts.handBack}
          onSentByServer={onSentByServer}
          rightsOf={queuedRightsOf}
          senderOf={personOf}
          source={source}
          steerQueued={turn.steerQueued}
          thread={queueThreadOf({ busy: turn.busy, steerOffered, waiting })}
          threadId={threadId}
        />
        <ChatRunsOn place={place} seat={seat.type} />
        <ChatComposer
          busy={turn.busy}
          canStop={turn.canStop}
          onQueue={onQueue}
          onSend={onSend}
          onSteer={onSteer}
          onStop={turn.stop}
          // A co-worker writes to everyone in the chat, not to stella alone.
          placeholder={
            questionPlaceholder ??
            (seat.type === "cowork" ? tShare("coworkPlaceholder") : undefined)
          }
          sendError={turn.sendError}
        />
      </View>
    </View>
  );
};

/**
 * The thread's loaded messages, oldest first, the cursor of the page before
 * them, and where its next message runs. `loadOlder` puts that page in front; `showLatest` shows the
 * latest page read again as the server holds it now: a message it no
 * longer holds leaves, and paging starts again from the page's cursor when
 * nothing loaded is known to come before it.
 */
const useLoadedMessages = ({
  commands,
  firstPage,
  matterId,
  onOlder,
  source,
  threadId,
}: {
  /** Hears which messages the server stores. */
  commands: ChatCommandLedger;
  firstPage: ChatMessagesPage;
  matterId: string | undefined;
  /** Hears who each older page names. */
  onOlder: (authorship: ChatMessagesPage["authorship"]) => void;
  source: AccessTokenSource;
  threadId: string;
}) => {
  const { end } = useSession();
  const [entries, setEntries] = useState(firstPage.entries);
  const [cursor, setCursor] = useState(firstPage.olderCursor);
  const [older, setOlder] = useState<PagingState>("idle");
  const { place, readAgain, readAnew, setPlace } = useChatPlace({
    first: firstPage.place,
    readStart: async () => await readStart({ end, matterId, source, threadId }),
  });

  const hearStored = (page: Pick<ChatMessagesPage, "shown">) => {
    commands.stored(page.shown);
  };
  useMountEffect(() => {
    hearStored(firstPage);
  });

  const showLatest = (page: ChatMessagesPage) => {
    hearStored(page);
    // The entries' update runs before the cursor's, as its hook comes
    // first, so the cursor's reads whether the page stands alone.
    let standalone = false;
    setEntries((loaded) => {
      const next = withLatestPage(loaded, page.entries);
      standalone = next.standalone;
      return next.entries;
    });
    setCursor((current) => (standalone ? page.olderCursor : current));
    setPlace(page.place);
  };

  const loadOlder = async () => {
    if (cursor === null || older === "loading") {
      return;
    }
    setOlder("loading");
    const page = await readOlderChatMessages({
      before: cursor,
      fetch,
      matterId,
      source,
      threadId,
    });
    if (Result.isOk(page)) {
      hearStored(page.value);
      setEntries((loaded) => prependOlderPage(loaded, page.value.entries));
      onOlder(page.value.authorship);
      setCursor(page.value.olderCursor);
      setOlder("idle");
      return;
    }
    if (page.error._tag === "SignedOutError") {
      end(source);
      return;
    }
    setOlder("failed");
  };

  return {
    cursor,
    entries,
    loadOlder,
    older,
    place,
    readStartAgain: readAgain,
    readStartAnew: readAnew,
    setEntries,
    showLatest,
  };
};

/** What the thread is doing, as Send now on a queued message reads it. */
const queueThreadOf = ({
  busy,
  steerOffered,
  waiting,
}: {
  busy: boolean;
  steerOffered: boolean;
  waiting: boolean;
}): QueueThreadState => {
  if (busy) {
    return steerOffered ? "steerable" : "working";
  }
  return waiting ? "waiting" : "idle";
};

/**
 * Where a plain send goes, from whether the turn takes a message as the
 * server says (`chatSendIntent`): into the working turn (`steerOffered`), or
 * through `send`, which answers the question a waiting turn shows. Any other
 * wait takes no message, and only text sent raw answers or is steered.
 */
const sendRoutingOf = ({
  anonymized,
  answerable: mayAnswer,
  answerRefused,
  documentFailed,
  pending,
  setInputNotice,
  setPending,
  turn,
}: {
  anonymized: boolean;
  /** What the turn waits for is this person's to answer. */
  answerable: boolean;
  /** What a draft the phone could not compile says. */
  documentFailed: string;
  answerRefused: (asked: Exclude<PendingInput, { type: "elsewhere" }>) => void;
  pending: PendingInput | null;
  setInputNotice: (notice: InputNotice | undefined) => void;
  setPending: (pending: PendingInput | null) => void;
  turn: ReturnType<typeof useChatTurn>;
}) => {
  const answerable =
    pending === null || pending.type === "elsewhere" ? null : pending;
  const intent = chatSendIntent(
    sendStateOf({
      busy: turn.busy,
      steering: turn.steering,
      wait:
        pending === null
          ? null
          : messageWaitOf({ anonymized, mayAnswer, pending }),
    }),
    CHAT_MEMBER_SEND_ACTION.send,
  );
  const steers = intent === CHAT_SEND_INTENT.steer;
  const answersQuestion = intent === CHAT_SEND_INTENT.answerQuestion;
  /**
   * Sends the draft as the answer to the question shown; `null` when it
   * answers none, so it goes the ordinary way.
   */
  const reply = (
    draft: ChatDraft,
    onRefused: ReturnDraft,
  ): DraftTake | null => {
    if (!answersQuestion || answerable === null || !steersDraft(draft)) {
      return null;
    }
    const answer = pendingAnswerOfReply(
      answerable,
      draft.text,
      compiledDocuments(answerable.documents, documentFailed),
    );
    if (answer === null) {
      return "reply-too-long";
    }
    setInputNotice(undefined);
    const isAnswering = turn.answer(answerable, answer, {
      onAccepted: () => {
        setPending(null);
      },
      // Whatever became of the question, the words are not lost.
      onNotTaken: onRefused,
      onRefused: () => {
        answerRefused(answerable);
      },
    });
    return isAnswering ? DRAFT_TAKEN : null;
  };
  const send = (
    draft: ChatDraft,
    onRefused: ReturnDraft,
    mode: DraftSendMode,
  ): DraftTake => reply(draft, onRefused) ?? turn.send(draft, onRefused, mode);
  const steerOffered = turn.busy && steers;
  const live = liveReplyOf(turn, anonymized);
  const answering =
    live?.answering ??
    (answersQuestion && pending !== null ? askedQuestionsOf(pending) : null);
  return {
    /** What the box asks for while a message sent plainly answers a question. */
    placeholderKey:
      answering === null ? undefined : replyPlaceholderKey(answering),
    queue: live?.queue ?? turn.queue,
    send,
    steer: live?.reply ?? (steerOffered ? turn.steer : undefined),
    steerOffered,
  };
};

/**
 * What a draft does with the question the run asks beside its running turn;
 * `null` while it asks none that concerns a message. A secret asked for keeps
 * every draft in the box, also one the queue would take.
 */
const liveReplyOf = (
  turn: ReturnType<typeof useChatTurn>,
  anonymized: boolean,
) => {
  const question =
    turn.live?.answer.status === "streaming"
      ? liveQuestionOf(turn.live.answer.localRunRequests, turn.steering)
      : null;
  const asksSecret = question?.intent === CHAT_SEND_INTENT.enterInCard;
  // Only raw words answer.
  if (question === null || (anonymized && !asksSecret)) {
    return null;
  }
  const reply = (draft: ChatDraft, onRefused: ReturnDraft): DraftTake =>
    // The composer hands a running turn text only.
    asksSecret || steersDraft(draft)
      ? replyToLiveQuestion({
          answer: turn.answerRequest,
          onRefused,
          question,
          steer: () => turn.steer(draft, onRefused),
          words: draft.text,
        })
      : "failed";
  return {
    /** The questions a message answers; `null` when it answers none. */
    answering: asksSecret ? null : question.pause.questions,
    queue: asksSecret ? reply : undefined,
    reply,
  };
};

/**
 * What the thread is doing when the member sends, as the send routing reads
 * it: a turn that waits takes no message mid-turn.
 */
const sendStateOf = ({
  busy,
  steering,
  wait,
}: {
  busy: boolean;
  steering: ChatTurnSteering;
  /** What the turn waits for, or `null` when it does not. */
  wait: ChatSendWait | null;
}): ChatThreadSendState => {
  if (busy) {
    return { type: "working", steering };
  }
  if (wait !== null) {
    return {
      type: "waiting_on_member",
      wait,
      steering: CHAT_TURN_STEERING.notSteerable,
    };
  }
  return { type: "idle" };
};

/**
 * The turn answering now: the message sent from here, and the answer as it
 * arrives. Until the server has `accepted` the message, its files are still
 * going up.
 */
const LiveTurnView = ({
  accepted,
  continued,
  self,
  turn,
}: {
  accepted: boolean;
  /** The paused message the turn continues. */
  continued: ChatEntry | undefined;
  self: ChatThreadPerson | undefined;
  turn: LiveTurn;
}) => {
  const colors = useAppColors();
  const t = useTranslations("chat");
  const failureText = useChatFailureText();
  const failed =
    turn.answer.failure === undefined
      ? null
      : failureText({
          answerParts: turnParts(turn.answer, continued?.answerParts),
          failure: turn.answer.failure,
          harness: turn.answer.failureHarness,
          provider: turn.answer.failureProvider,
        });
  const answer: ChatEntry = answerEntry(turn.answer, turn.startedAt);
  const { status } = turn.answer;
  const note = {
    streaming: undefined,
    finished: undefined,
    stopped: t("answerStopped"),
    // The stored thread is read next, and says what the turn waits for.
    "needs-input": t("answerAwaitingInput"),
    failed: failed === null ? t("answerFailed") : failed.reason,
  }[status];
  const steps =
    status === "failed" && turn.answer.failure !== undefined
      ? chatFailureStepsKey(turn.answer.failure)
      : null;
  const whereToChange =
    status === "failed" && failed !== null ? failed.whereToChange : null;
  const uploading =
    !accepted &&
    status === "streaming" &&
    (turn.question?.files.length ?? 0) > 0;

  return (
    <View style={styles.live}>
      {turn.question === undefined ? null : (
        <>
          <ChatMessage
            entry={namedOwn(turn.question, self)}
            uploading={uploading}
          />
          <EarlierVersionComments afterMessageId={turn.question.id} />
        </>
      )}
      {/* A run that retries or goes silent before it writes anything still
          says so. */}
      {answer.blocks.length === 0 &&
      answer.localRunNotices === undefined &&
      answer.localRunSilent === undefined ? null : (
        <ChatMessage entry={answer} live={status === "streaming"} />
      )}
      {status === "streaming" ? (
        <View style={styles.working}>
          <Loader size="sm" />
          <Text style={[styles.notice, { color: colors.muted }]}>
            {uploading ? t("attachmentUploading") : t("answerWorking")}
          </Text>
        </View>
      ) : null}
      {note === undefined ? null : (
        <Text style={[styles.notice, { color: colors.muted }]}>{note}</Text>
      )}
      {steps === null ? null : (
        <Text style={[styles.notice, { color: colors.muted }]}>
          {t(`localRun.${steps}`)}
        </Text>
      )}
      {whereToChange === null ? null : (
        <Text style={[styles.notice, { color: colors.muted }]}>
          {whereToChange}
        </Text>
      )}
    </View>
  );
};

/** Centered greeting and composer for a brand-new conversation. */
const EmptyThreadLanding = ({
  place,
  turn,
}: {
  place: ChatPlace;
  turn: ReturnType<typeof useChatTurn>;
}) => {
  const t = useTranslations("chat");
  return (
    <View style={styles.fill}>
      <View style={[screenStyles.readable, styles.landing]}>
        <View style={styles.greeting}>
          <StellaMark size={28} />
          <Text className="text-center" variant="title">
            {t("greeting")}
          </Text>
          <Text className="text-center" variant="caption">
            {t("greetingSubtitle")}
          </Text>
        </View>
        <View>
          <ChatRunsOn place={place} seat="owner" />
          <ChatComposer
            busy={turn.busy}
            canStop={turn.canStop}
            onSend={turn.send}
            onSteer={undefined}
            onStop={turn.stop}
            sendError={turn.sendError}
          />
        </View>
      </View>
    </View>
  );
};

/** Floating glass pill to jump back to the latest message when scrolled up. */
const ScrollToLatestButton = ({ onPress }: { onPress: () => void }) => {
  const colors = useAppColors();
  const t = useTranslations("chat");
  const icon = <ArrowDownIcon color={colors.text} size={18} />;

  return (
    <View pointerEvents="box-none" style={styles.scrollToLatestDock}>
      <Button
        accessibilityLabel={t("queue.moveDown")}
        hitSlop={6}
        onPress={onPress}
        variant="plain"
      >
        {Platform.OS === "ios" ? (
          <GlassView
            glassEffectStyle="regular"
            isInteractive
            style={styles.scrollToLatestPill}
          >
            {icon}
          </GlassView>
        ) : (
          <View
            className="bg-card border-border border"
            style={styles.scrollToLatestPill}
          >
            {icon}
          </View>
        )}
      </Button>
    </View>
  );
};

const styles = StyleSheet.create({
  content: {
    ...screenStyles.readable,
    flexGrow: 1,
    gap: 16,
    paddingHorizontal: 20,
    paddingVertical: 16,
  },
  fill: {
    flex: 1,
  },
  hidden: {
    display: "none",
  },
  greeting: {
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 20,
  },
  landing: {
    flex: 1,
    gap: 24,
    justifyContent: "center",
  },
  listFrame: {
    flex: 1,
  },
  live: {
    gap: 16,
  },
  markFailure: {
    paddingHorizontal: 20,
    paddingTop: 8,
  },
  notice: {
    fontSize: 13,
    paddingVertical: 4,
  },
  padded: {
    flex: 1,
    padding: 20,
  },
  scrollToLatestDock: {
    alignItems: "center",
    bottom: 10,
    left: 0,
    position: "absolute",
    right: 0,
  },
  scrollToLatestPill: {
    alignItems: "center",
    borderRadius: 19,
    height: 38,
    justifyContent: "center",
    width: 38,
  },
  working: {
    alignItems: "center",
    flexDirection: "row",
    gap: 6,
  },
});
