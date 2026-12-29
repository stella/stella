import { createContext, memo, use, useId, useRef } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  sharedByComment,
  threadCommentPlaces,
} from "@stll/api-contract/comments";
import type {
  CommentContent,
  ThreadCommentPlaces,
} from "@stll/api-contract/comments";
import { ActionRowButton } from "@stll/ui/action-row";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
} from "@stll/ui/effects";
import { MessageSquareIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { CommentBox } from "@/components/comments/comment-box";
import type { CommentConsequence } from "@/components/comments/comment-box";
import { CommentRow } from "@/components/comments/comment-row";
import type { CommentPeople } from "@/components/comments/people-list";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  threadCommentsOptions,
  threadPeopleOptions,
  useCreateThreadComment,
  useDeleteThreadComment,
  useUpdateThreadComment,
} from "@/features/chat/comments/thread-comments-queries";
import type { ThreadComment } from "@/features/chat/comments/thread-comments-queries";
import { usePermissions } from "@/hooks/use-permissions";
import { useMaybeStickToBottomContext } from "@/hooks/use-stick-to-bottom";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type ThreadComments = {
  canComment: boolean;
  /** The message whose box is open, if any. */
  openOn: string | null;
  setOpenOn: (messageId: string | null) => void;
  places: ThreadCommentPlaces<ThreadComment>;
  /** The comment the page was opened at. */
  sought: string | null;
  threadId: string;
};

const NO_COMMENTS: readonly ThreadComment[] = [];

const ThreadCommentsContext = createContext<ThreadComments | null>(null);

type ThreadCommentsProviderProps = {
  children: ReactNode;
  /** The comment to bring into view, from the link that opened the chat. */
  sought?: string | undefined;
  /** Whether the server holds the chat yet; until then it has no comments. */
  stored: boolean;
  threadId: string;
  /** The transcript as loaded, and how to load what is above it. */
  loaded: {
    messageIds: readonly string[];
    hasOlder: boolean;
    isLoadingOlder: boolean;
    loadOlder: () => void | PromiseLike<void>;
    loadOlderFailed: boolean;
  };
};

/** Gives a transcript its people's comments; without it there are none. */
export const ThreadCommentsProvider = ({
  children,
  loaded,
  sought,
  stored,
  threadId,
}: ThreadCommentsProviderProps) => {
  const t = useTranslations();
  const canComment =
    usePermissions({ chat: ["create"], comment: ["create"] }) && stored;
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const [openOn, setOpenOn] = useKeyedState<string | null>(threadId, null);
  const view: QueryView<ThreadComment[], unknown> = queryView(
    useQuery({
      ...threadCommentsOptions({ activeOrganizationId, threadId, userId }),
      enabled: stored,
    }),
  );
  useQueryViewError(view, "ThreadComments:query");
  const comments = view.type === "items" ? view.items : NO_COMMENTS;

  // A comment further up brings its page of the chat in.
  const soughtComment = comments.find(({ id }) => id === sought);
  const soughtOn =
    soughtComment?.messageId ?? soughtComment?.afterMessageId ?? null;
  const missing =
    soughtOn !== null &&
    !loaded.messageIds.includes(soughtOn) &&
    loaded.hasOlder &&
    !loaded.isLoadingOlder &&
    !loaded.loadOlderFailed;
  const { loadOlder } = loaded;
  useExternalSyncEffect(() => {
    if (missing) {
      detached(loadOlder(), "thread-comments.load-sought");
    }
  }, [missing, loadOlder]);

  // Streaming hands over a new list of the same ids with every chunk. Keyed by
  // the ids themselves, the places and all that reads them stay as they are.
  const messageKey = loaded.messageIds.join(" ");
  const places = threadCommentPlaces(comments, {
    hasOlder: loaded.hasOlder,
    messageIds: messageKey.split(" "),
  });
  const thread: ThreadComments = {
    canComment,
    openOn,
    places,
    setOpenOn,
    sought: sought ?? null,
    threadId,
  };

  return (
    <ThreadCommentsContext value={thread}>
      {children}
      {places.atEnd.length > 0 && (
        <EarlierVersionConversation comments={places.atEnd} thread={thread} />
      )}
      {view.type === "error" && (
        <div className="px-4" data-chat-copy-exclude>
          <QueryViewFeedback
            message={t("tasks.commentsLoadFailed")}
            view={view}
          />
        </div>
      )}
    </ThreadCommentsContext>
  );
};

export const useMessageCommentCount = (messageId: string) =>
  use(ThreadCommentsContext)?.places.onMessage.get(messageId)?.length ?? 0;

/** `Comment` beside Copy and Retry: opens the box right under the message. */
export const MessageCommentButton = ({ messageId }: { messageId: string }) => {
  const t = useTranslations();
  const thread = use(ThreadCommentsContext);
  const count = useMessageCommentCount(messageId);
  const format = useFormatter();
  const id = useId();
  if (thread !== null && !thread.canComment && count > 0) {
    return (
      <span className="text-muted-foreground inline-flex items-center gap-1.5 px-2">
        <MessageSquareIcon className="size-4" />
        <span className="sr-only">{t("folio.comments.visibility")}</span>
        {format.number(count)}
      </span>
    );
  }
  if (thread === null || !thread.canComment) {
    return null;
  }
  return (
    <ActionRowButton
      aria-describedby={count ? id : undefined}
      aria-expanded={thread.openOn === messageId}
      aria-label={t("folio.comment")}
      onClick={() => thread.setOpenOn(messageId)}
    >
      <MessageSquareIcon />
      {count ? <span id={id}>{format.number(count)}</span> : t("folio.comment")}
    </ActionRowButton>
  );
};

/** What people said about one message, with the box to answer in. */
export const MessageComments = ({ messageId }: { messageId: string }) => {
  const thread = use(ThreadCommentsContext);
  const comments = thread?.places.onMessage.get(messageId);
  if (
    thread === null ||
    (comments === undefined && thread.openOn !== messageId)
  ) {
    return null;
  }
  return (
    <MessageConversation
      comments={comments}
      messageId={messageId}
      thread={thread}
    />
  );
};

/**
 * What people said about an answer that a retry or an edit has replaced, right
 * after the last message kept before it.
 */
export const EarlierVersionComments = memo(
  ({ afterMessageId }: { afterMessageId: string }) => {
    const thread = use(ThreadCommentsContext);
    const comments = thread?.places.afterMessage.get(afterMessageId);
    return thread === null || comments === undefined ? null : (
      <EarlierVersionConversation comments={comments} thread={thread} />
    );
  },
);
EarlierVersionComments.displayName = "EarlierVersionComments";

/** Its authors still edit and delete; a new comment goes on a message. */
const EarlierVersionConversation = ({
  comments,
  thread,
}: {
  comments: readonly ThreadComment[];
  thread: ThreadComments;
}) => {
  const t = useTranslations();
  const { readers } = useThreadPeople(thread);
  return (
    <CommentSection>
      <p className="text-muted-foreground px-3 pt-1 text-xs">
        {t("chat.comments.earlierVersion")}
      </p>
      <CommentList comments={comments} people={readers} thread={thread} />
    </CommentSection>
  );
};

/** Whom an edit can name, and whom a new comment can. */
const useThreadPeople = ({ canComment, threadId }: ThreadComments) => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const people = useQuery({
    ...threadPeopleOptions({ activeOrganizationId, threadId, userId }),
    enabled: canComment,
  });
  const peopleView = queryView(people);
  useQueryViewError(peopleView, "ThreadComments:people-query");
  const listed = peopleView.type === "items" ? peopleView.items.people : [];
  const reading = listed.filter(({ readsThread }) => readsThread);
  // An edit shares nothing, so it names only who can open the chat already.
  const readers: CommentPeople =
    peopleView.type === "items"
      ? { ...peopleView, items: { people: reading } }
      : peopleView;
  const everyone: CommentPeople =
    peopleView.type === "items"
      ? {
          ...peopleView,
          items: {
            people: listed.map((person) => ({
              ...person,
              note: person.readsThread
                ? undefined
                : t("chat.comments.notSharedYet"),
            })),
          },
        }
      : peopleView;
  return {
    everyone,
    readerIds: new Set(reading.map((person) => person.userId)),
    readers,
  };
};

const CommentSection = ({ children }: { children: ReactNode }) => {
  const t = useTranslations();
  return (
    <section
      aria-label={t("folio.comments.visibility")}
      className="bg-card mt-2 w-full rounded-lg border py-1"
      data-chat-copy-exclude
      data-chat-message-comments
    >
      {children}
    </section>
  );
};

const CommentList = ({
  comments,
  people,
  thread: { sought, threadId },
}: {
  comments: readonly ThreadComment[];
  people: CommentPeople;
  thread: ThreadComments;
}) => {
  const update = useUpdateThreadComment(threadId);
  const remove = useDeleteThreadComment(threadId);
  return (
    <ul>
      {comments.map((comment) => (
        <SoughtComment key={comment.id} sought={sought === comment.id}>
          <CommentRow
            comment={comment}
            onDelete={remove}
            onSave={update}
            people={people}
          />
        </SoughtComment>
      ))}
    </ul>
  );
};

const MessageConversation = ({
  comments,
  messageId,
  thread,
}: {
  /** None yet when only the box is open. */
  comments: readonly ThreadComment[] | undefined;
  messageId: string;
  thread: ThreadComments;
}) => {
  const { everyone, readerIds, readers } = useThreadPeople(thread);
  return (
    <CommentSection>
      {comments !== undefined && (
        <CommentList comments={comments} people={readers} thread={thread} />
      )}
      {thread.canComment && (
        <NewThreadComment
          kind={comments === undefined ? "first" : "reply"}
          messageId={messageId}
          onDone={() => thread.setOpenOn(null)}
          open={thread.openOn === messageId}
          people={everyone}
          readerIds={readerIds}
          threadId={thread.threadId}
        />
      )}
    </CommentSection>
  );
};

/** One comment's place; the one a link names comes into view, marked. */
const SoughtComment = ({
  children,
  sought,
}: {
  children: ReactNode;
  sought: boolean;
}) => {
  const place = useRef<HTMLLIElement>(null);
  const transcript = useMaybeStickToBottomContext();
  const show = useLatestCallback((element: HTMLElement) => {
    if (transcript === null) {
      element.scrollIntoView({ block: "center" });
    } else {
      transcript.holdAt(element);
    }
  });
  useExternalSyncEffect(() => {
    if (sought && place.current !== null) {
      show(place.current);
    }
  }, [show, sought]);
  return (
    <li
      className={cn(sought && "bg-accent")}
      data-chat-comment-sought={sought || undefined}
      ref={place}
    >
      {children}
    </li>
  );
};

const NewThreadComment = ({
  kind,
  messageId,
  onDone,
  open,
  people,
  readerIds,
  threadId,
}: {
  kind: "first" | "reply";
  messageId: string;
  onDone: () => void;
  /** Opened by the message's own Comment button, so it takes the focus. */
  open: boolean;
  people: CommentPeople;
  readerIds: ReadonlySet<string>;
  threadId: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const create = useCreateThreadComment(threadId);
  const consequence = (content: CommentContent): CommentConsequence | null => {
    const { names } = sharedByComment(content, readerIds);
    return names.length === 0
      ? null
      : {
          heading: t("chat.comments.cannotOpenYet", {
            names: format.list(names),
          }),
          explanation: t("chat.comments.shareExplained"),
          submitLabel: t("chat.comments.shareAndComment"),
        };
  };
  const send = async (content: CommentContent) => {
    const sent = await Result.tryPromise(
      async () =>
        await create.mutateAsync({
          content,
          messageId,
          shareWith: sharedByComment(content, readerIds).userIds,
        }),
    );
    if (Result.isOk(sent)) {
      onDone();
    }
    return sent.map(() => undefined);
  };
  return (
    <div className="px-3 py-2">
      <CommentBox
        consequence={consequence}
        footnote={t("chat.comments.onlyPeople")}
        asked={open}
        label={t(
          kind === "first"
            ? "folio.comments.addPlaceholder"
            : "folio.comments.reply",
        )}
        onCancel={open ? onDone : undefined}
        onSubmit={send}
        people={people}
        submitLabel={t(
          kind === "first" ? "folio.comment" : "folio.comments.reply",
        )}
      />
    </div>
  );
};
