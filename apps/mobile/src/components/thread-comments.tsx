import { createContext, Suspense, use, useState } from "react";
import type { PropsWithChildren } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import {
  sharedByComment,
  threadCommentPlaces,
} from "@stll/api-contract/comments";
import type { CommentContent } from "@stll/api-contract/comments";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { useChanged, useRevisedLoad } from "@/components/changes";
import { CommentForm } from "@/components/comment-form";
import type {
  CommentConsequence,
  PeopleLoad,
  PeopleSource,
} from "@/components/comment-form";
import { CommentRow } from "@/components/comment-row";
import { useCan } from "@/components/role";
import { useSharedChatRefusalText } from "@/components/shared-chat-refusal";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { createPutIntent } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { sharedChatRefusalOf } from "@/state/chat-thread-shares";
import {
  createThreadComment,
  listThreadPeople,
  readThreadComments,
  threadCommentsPath,
} from "@/state/thread-comments";
import type { ThreadComment, ThreadPerson } from "@/state/thread-comments";

/** The chat as loaded: a comment further up waits for its page. */
type LoadedMessages = { hasOlder: boolean; messageIds: readonly string[] };

type ThreadComments = {
  canComment: boolean;
  comments: Promise<Result<ThreadComment[], ApiError>>;
  loaded: LoadedMessages;
  /** The message whose box is open, if any. */
  openOn: string | null;
  people: PeopleSource<ThreadPerson>;
  reload: () => void;
  setOpenOn: (messageId: string | null) => void;
  /** The comment the chat was opened at. */
  sought: string | undefined;
  source: AccessTokenSource;
  threadId: string;
};

const ThreadCommentsContext = createContext<ThreadComments | null>(null);

type ThreadCommentsProviderProps = PropsWithChildren<{
  loaded: LoadedMessages;
  sought: string | undefined;
  source: AccessTokenSource;
  /** Whether the server holds the chat yet; until then it has no comments. */
  stored: boolean;
  threadId: string;
}>;

/**
 * Gives a stored chat its people's comments. They are read apart from the
 * chat's messages, which never hold one.
 */
export const ThreadCommentsProvider = ({
  children,
  stored,
  ...thread
}: ThreadCommentsProviderProps) => {
  const canComment =
    useCan({ chat: ["create"], comment: ["create"] }) && stored;
  const changed = useChanged();
  const [openOn, setOpenOn] = useState<string | null>(null);
  const [storedAtOpen] = useState(stored);
  const target = { fetch, source: thread.source, threadId: thread.threadId };
  const [comments] = useRevisedLoad<Result<ThreadComment[], ApiError>>(
    async () => (stored ? await readThreadComments(target) : Result.ok([])),
    ["chatComments"],
  );
  const [people, setPeople] = useRevisedLoad<Awaited<PeopleLoad<ThreadPerson>>>(
    async () => (canComment ? await listThreadPeople(target) : Result.ok([])),
    ["chatComments", "chatShares"],
  );
  // Whether the member may comment is known only once their role is read.
  const [couldAtOpen] = useState(canComment);
  const readPeople = useLatestCallback(() => {
    setPeople(listThreadPeople(target));
  });
  useExternalSyncEffect(() => {
    if (canComment && !couldAtOpen) {
      readPeople();
    }
  }, [canComment, couldAtOpen, readPeople]);
  const readComments = useLatestCallback(() => {
    changed("chatComments");
  });
  // A chat started here can be commented on once its first message is kept.
  useExternalSyncEffect(() => {
    if (stored && !storedAtOpen) {
      readComments();
    }
  }, [readComments, stored, storedAtOpen]);
  return (
    <ThreadCommentsContext
      value={{
        ...thread,
        canComment,
        comments,
        openOn,
        people: { load: people, reload: readPeople },
        reload: readComments,
        setOpenOn,
      }}
    >
      {children}
    </ThreadCommentsContext>
  );
};

/** `Comment` in the row under an answer: opens the box right below it. */
export const MessageCommentButton = ({ messageId }: { messageId: string }) => {
  const t = useTranslations("tasks");
  const thread = use(ThreadCommentsContext);
  if (thread === null || !thread.canComment) {
    return null;
  }
  return (
    <Button
      onPress={() => {
        thread.setOpenOn(messageId);
      }}
      size="inline"
      variant="muted"
    >
      <Text variant="caption">{t("comments.comment")}</Text>
    </Button>
  );
};

/** What people said about one message, with the box to answer in. */
export const MessageComments = ({ messageId }: { messageId: string }) => {
  const thread = use(ThreadCommentsContext);
  return thread === null ? null : (
    // The end of the chat says that the comments are loading, once for all.
    <Suspense fallback={null}>
      <MessageConversation messageId={messageId} thread={thread} />
    </Suspense>
  );
};

const MessageConversation = ({
  messageId,
  thread,
}: {
  messageId: string;
  thread: ThreadComments;
}) => {
  const t = useTranslations();
  const comments = useCommentPlaces(thread)?.onMessage.get(messageId) ?? [];
  const open = thread.openOn === messageId;
  if (comments.length === 0 && !open) {
    return null;
  }
  return (
    <CommentSection>
      <CommentList comments={comments} thread={thread} />
      {open ? (
        <Suspense fallback={<Loader />}>
          <NewThreadComment messageId={messageId} thread={thread} />
        </Suspense>
      ) : null}
      {!open && thread.canComment ? (
        <Button
          className="self-start"
          onPress={() => {
            thread.setOpenOn(messageId);
          }}
          size="inline"
          variant="muted"
        >
          <Text variant="caption">{t("chat.comments.reply")}</Text>
        </Button>
      ) : null}
    </CommentSection>
  );
};

/** Where each comment stands; null while they could not be read. */
const useCommentPlaces = ({ comments, loaded }: ThreadComments) => {
  const read = use(comments);
  return Result.isOk(read) ? threadCommentPlaces(read.value, loaded) : null;
};

const CommentSection = ({ children }: PropsWithChildren) => {
  const t = useTranslations("tasks");
  return (
    <View
      accessibilityLabel={t("comments.title")}
      className="border-border bg-card gap-1 rounded-xl border px-3 py-2"
    >
      {children}
    </View>
  );
};

const CommentList = ({
  comments,
  thread: { people, reload, sought, source, threadId },
}: {
  comments: readonly ThreadComment[];
  thread: ThreadComments;
}) => {
  const explain = useCommentRefusalText();
  return comments.map((comment) => (
    <View
      className={comment.id === sought ? "bg-accent rounded-lg" : ""}
      key={comment.id}
    >
      <CommentRow
        comment={comment}
        comments={{ fetch, path: threadCommentsPath(threadId), source }}
        explain={explain}
        onChanged={reload}
        // An edit shares nothing, so it names only who can open the chat.
        offers={({ readsThread }) => (readsThread ? {} : null)}
        people={people}
      />
    </View>
  ));
};

type EarlierVersionCommentsProps = {
  /** The message they stand after; without it, those at the chat's end. */
  afterMessageId?: string;
};

/**
 * What people said about an answer that a retry or an edit has replaced, right
 * after the last message kept before it. Its authors still edit and delete; a
 * new comment goes on a message.
 */
export const EarlierVersionComments = ({
  afterMessageId,
}: EarlierVersionCommentsProps) => {
  const thread = use(ThreadCommentsContext);
  return thread === null ? null : (
    <Suspense fallback={null}>
      <EarlierVersionConversation
        afterMessageId={afterMessageId}
        thread={thread}
      />
    </Suspense>
  );
};

const EarlierVersionConversation = ({
  afterMessageId,
  thread,
}: {
  afterMessageId: string | undefined;
  thread: ThreadComments;
}) => {
  const t = useTranslations("chat.comments");
  const places = useCommentPlaces(thread);
  const comments =
    (afterMessageId === undefined
      ? places?.atEnd
      : places?.afterMessage.get(afterMessageId)) ?? [];
  return comments.length === 0 ? null : (
    <CommentSection>
      <Text variant="caption">{t("earlierVersion")}</Text>
      <CommentList comments={comments} thread={thread} />
    </CommentSection>
  );
};

const NewThreadComment = ({
  messageId,
  thread,
}: {
  messageId: string;
  thread: ThreadComments;
}) => {
  const t = useTranslations("chat.comments");
  const tasks = useTranslations("tasks");
  const { source, threadId } = thread;
  const format = useFormatter();
  const explain = useCommentRefusalText();
  const loadedPeople = use(thread.people.load);
  // One key per comment, kept through failed tries, so a retry stores it once.
  const [intent] = useState(() => createPutIntent(randomUUID));
  const readerIds = new Set(
    Result.isOk(loadedPeople)
      ? loadedPeople.value
          .filter(({ readsThread }) => readsThread)
          .map(({ userId }) => userId)
      : [],
  );
  const consequence = (content: CommentContent): CommentConsequence | null => {
    const { names } = sharedByComment(content, readerIds);
    return names.length === 0
      ? null
      : {
          heading: t("cannotOpenYet", { names: format.list(names) }),
          explanation: t("shareExplained"),
          submitLabel: t("shareAndComment"),
        };
  };
  return (
    <CommentForm
      consequence={consequence}
      explain={explain}
      footnote={t("onlyPeople")}
      label={tasks("comments.add")}
      onCancel={() => {
        thread.setOpenOn(null);
      }}
      onSaved={() => {
        thread.setOpenOn(null);
        thread.reload();
      }}
      offers={({ readsThread }) =>
        readsThread ? {} : { note: t("notSharedYet") }
      }
      people={thread.people}
      save={async (content) =>
        await createThreadComment(
          { fetch, source, threadId },
          {
            content,
            intent,
            messageId,
            shareWith: sharedByComment(content, readerIds).userIds,
          },
        )
      }
      source={source}
      submitLabel={tasks("comments.comment")}
    />
  );
};

const NOT_READER = "chat_comment_mention_not_reader" satisfies ApiRefusalCode;
const MESSAGE_GONE = "chat_message_not_found" satisfies ApiRefusalCode;

/** Why a chat refused a comment, in the words the web uses. */
const useCommentRefusalText = () => {
  const t = useTranslations("chat.comments");
  const refusalText = useSharedChatRefusalText();
  return (error: ApiError): string | null => {
    const shared = sharedChatRefusalOf(error);
    if (shared !== null) {
      return refusalText(shared);
    }
    if (error._tag !== "ApiRequestError") {
      return null;
    }
    switch (error.code) {
      case NOT_READER:
        return t("mentionNotReader");
      case MESSAGE_GONE:
        return t("messageGone");
      case undefined:
        return null;
      default:
        return null;
    }
  };
};

/** At the chat's end: that its comments are loading, or did not load, and
 *  those with no other place left. */
export const ThreadCommentsStatus = () => {
  const thread = use(ThreadCommentsContext);
  return thread === null ? null : (
    <Suspense fallback={<Loader />}>
      <CommentsFailure thread={thread} />
      <EarlierVersionConversation afterMessageId={undefined} thread={thread} />
    </Suspense>
  );
};

const CommentsFailure = ({ thread }: { thread: ThreadComments }) => {
  const t = useTranslations("tasks");
  const { end } = useSession();
  const loaded = use(thread.comments);
  if (Result.isOk(loaded)) {
    return null;
  }
  if (loaded.error._tag === "SignedOutError") {
    end(thread.source);
    return null;
  }
  return (
    <View className="items-start gap-2">
      <Text variant="error">{t("comments.loadFailed")}</Text>
      <Button onPress={thread.reload} size="sm" variant="outline">
        {t("retry")}
      </Button>
    </View>
  );
};

type SoughtCommentProps = {
  loadOlder: () => void;
  older: "failed" | "idle" | "loading";
  /** Brings a message into view; null, the end of the chat. */
  reveal: (messageId: string | null) => void;
};

/**
 * Brings the comment the chat was opened at into view, once: a message
 * further up has its page loaded first.
 */
export const SoughtComment = (props: SoughtCommentProps) => {
  const thread = use(ThreadCommentsContext);
  return thread?.sought !== undefined ? (
    <Suspense fallback={null}>
      <SoughtMessage
        {...props}
        comments={thread.comments}
        loaded={thread.loaded}
        sought={thread.sought}
      />
    </Suspense>
  ) : null;
};

const SoughtMessage = ({
  comments,
  loaded: { hasOlder, messageIds },
  loadOlder,
  older,
  reveal,
  sought,
}: SoughtCommentProps & {
  comments: ThreadComments["comments"];
  loaded: LoadedMessages;
  sought: string;
}) => {
  const read = use(comments);
  const comment = Result.isOk(read)
    ? read.value.find(({ id }) => id === sought)
    : undefined;
  const at = comment?.messageId ?? comment?.afterMessageId ?? null;
  const above = at !== null && !messageIds.includes(at);
  const missing = above && hasOlder && older === "idle";
  const shown = comment !== undefined && !(above && hasOlder);
  // A place that is not in the chat at all leaves the comment at its end.
  const target = above ? null : at;
  const readOlder = useLatestCallback(loadOlder);
  const show = useLatestCallback(reveal);
  useExternalSyncEffect(() => {
    if (missing) {
      readOlder();
    }
    // The page that lands changes `messageIds`, which asks again.
  }, [missing, messageIds.length, readOlder]);
  useExternalSyncEffect(() => {
    if (shown) {
      show(target);
    }
  }, [show, shown, target]);
  return null;
};
