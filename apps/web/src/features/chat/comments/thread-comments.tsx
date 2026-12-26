import { createContext, use, useRef } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  sharedByComment,
  threadCommentsByMessage,
} from "@stll/api-contract/comments";
import type { CommentContent } from "@stll/api-contract/comments";
import { ActionRowButton } from "@stll/ui/action-row";
import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";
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
import { revealTranscriptElement } from "@/hooks/use-stick-to-bottom";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type ThreadComments = {
  byMessage: ReadonlyMap<string, readonly ThreadComment[]>;
  canComment: boolean;
  /** The message whose box is open, if any. */
  openOn: string | null;
  setOpenOn: (messageId: string | null) => void;
  /** The comment the page was opened at. */
  sought: string | null;
  threadId: string;
};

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
  const canComment = usePermissions({ comment: ["create"] }) && stored;
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const [openOn, setOpenOn] = useKeyedState<string | null>(threadId, null);
  const view: QueryView<ThreadComment[], unknown> = queryView(
    useQuery({
      ...threadCommentsOptions({ activeOrganizationId, threadId, userId }),
      enabled: stored,
    }),
  );
  useQueryViewError(view, "ThreadComments:query");
  const comments = view.type === "items" ? view.items : [];

  // A comment on a message further up brings its page of the chat in.
  const soughtOn = comments.find(({ id }) => id === sought)?.messageId ?? null;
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

  return (
    <ThreadCommentsContext
      value={{
        byMessage: threadCommentsByMessage(comments),
        canComment,
        openOn,
        setOpenOn,
        sought: sought ?? null,
        threadId,
      }}
    >
      {children}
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

/** `Comment` beside Copy and Retry: opens the box right under the message. */
export const MessageCommentButton = ({ messageId }: { messageId: string }) => {
  const t = useTranslations();
  const thread = use(ThreadCommentsContext);
  if (thread === null || !thread.canComment) {
    return null;
  }
  return (
    <ActionRowButton
      aria-expanded={thread.openOn === messageId}
      aria-label={t("folio.comment")}
      onClick={() => thread.setOpenOn(messageId)}
    >
      <MessageSquareIcon />
      {t("folio.comment")}
    </ActionRowButton>
  );
};

/** What people said about one message, with the box to answer in. */
export const MessageComments = ({ messageId }: { messageId: string }) => {
  const thread = use(ThreadCommentsContext);
  const comments = thread?.byMessage.get(messageId) ?? [];
  if (
    thread === null ||
    (comments.length === 0 && thread.openOn !== messageId)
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

const MessageConversation = ({
  comments,
  messageId,
  thread,
}: {
  comments: readonly ThreadComment[];
  messageId: string;
  thread: ThreadComments;
}) => {
  const t = useTranslations();
  const { threadId } = thread;
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const people = useQuery({
    ...threadPeopleOptions({ activeOrganizationId, threadId, userId }),
    enabled: thread.canComment,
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
  const update = useUpdateThreadComment(threadId);
  const remove = useDeleteThreadComment(threadId);
  return (
    <section
      aria-label={t("folio.comments.visibility")}
      className="bg-card mt-2 w-full rounded-lg border py-1"
      data-chat-copy-exclude
      data-chat-message-comments
    >
      {comments.length > 0 && (
        <ul>
          {comments.map((comment) => (
            <SoughtComment
              key={comment.id}
              sought={thread.sought === comment.id}
            >
              <CommentRow
                comment={comment}
                onDelete={async () => await remove(comment.id)}
                onSave={async (content) =>
                  await update({ commentId: comment.id, content })
                }
                people={readers}
              />
            </SoughtComment>
          ))}
        </ul>
      )}
      {thread.canComment && (
        <NewThreadComment
          kind={comments.length === 0 ? "first" : "reply"}
          messageId={messageId}
          onDone={() => thread.setOpenOn(null)}
          open={thread.openOn === messageId}
          people={everyone}
          readerIds={new Set(reading.map((person) => person.userId))}
          threadId={threadId}
        />
      )}
    </section>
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
  useExternalSyncEffect(() => {
    if (sought && place.current !== null) {
      revealTranscriptElement(place.current);
    }
  }, [sought]);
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
