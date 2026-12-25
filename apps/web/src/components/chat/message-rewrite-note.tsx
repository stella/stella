import { type ReactNode, useState } from "react";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { threadPersonName } from "@stll/api-contract/chat-thread-seat";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  type ChatMessageRewriteMark,
} from "@stll/api-contract/chat-thread-shares";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { chatKeys } from "@/features/chat/chat-query-contract";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const readMessageRewrite = async ({
  messageId,
  rewriteId,
  signal,
  threadRef,
}: {
  messageId: string;
  rewriteId: string;
  signal: AbortSignal;
  threadRef: ChatThreadRef;
}) =>
  unwrapApiResponse(
    await api.chat
      .threads({ threadId: threadRef.threadId })
      .messages({ messageId })
      .rewrites({ rewriteId })
      .get({ fetch: { signal } }),
  );

/** A message one rewrite kept, as the server returns it. */
export type KeptMessage = Awaited<
  ReturnType<typeof readMessageRewrite>
>["replaced"]["message"];

const messageRewriteOptions = ({
  activeOrganizationId,
  messageId,
  rewriteId,
  threadRef,
  userId,
}: {
  activeOrganizationId: string;
  messageId: string;
  rewriteId: string;
  threadRef: ChatThreadRef;
  userId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.messageRewrite(
        activeOrganizationId,
        threadRef,
        messageId,
        rewriteId,
      ),
      queryFn: async ({ signal }) =>
        await readMessageRewrite({ messageId, rewriteId, signal, threadRef }),
      // A kept rewrite never changes.
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    }),
    {
      resources: [RESOURCE_TYPE.CHAT_MESSAGE],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
  );

/**
 * Under a message of a shared chat that someone other than its author
 * rewrote: who did it, and when, with the message as it stood before a tap
 * away, in the same popover the answer history uses. Older versions read one
 * at a time from there. Readers see it too: it only reads.
 */
export const MessageRewriteNote = ({
  className,
  messageId,
  note,
  renderMessage,
  threadRef,
}: {
  className?: string | undefined;
  messageId: string;
  note: ChatMessageRewriteMark;
  /** Draws a kept message as the transcript draws a message of its kind. */
  renderMessage: (message: KeptMessage) => ReactNode;
  threadRef: ChatThreadRef;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const editor =
    note.editor === null
      ? t("avt.history.formerMember")
      : (threadPersonName(note.editor) ?? t("avt.history.formerMember"));
  return (
    <div
      className={cn(
        "text-muted-foreground flex flex-wrap items-center gap-x-1 text-xs",
        className,
      )}
      data-chat-message-rewrite=""
    >
      <span>
        {note.kind === CHAT_MESSAGE_REWRITE_KIND.edit
          ? t("chat.share.editedBy", { name: editor })
          : t("chat.share.answeredAgainBy", { name: editor })}
        {" · "}
        {format.dateTime(
          new Date(note.editedAt),
          MEDIUM_DATE_SHORT_TIME_FORMAT,
        )}
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={<Button size="xs" variant="ghost" />}>
          {note.kind === CHAT_MESSAGE_REWRITE_KIND.edit
            ? t("chat.share.seeOriginalMessage")
            : t("chat.share.seeEarlierAnswer")}
        </PopoverTrigger>
        <PopoverPopup align="end" className="w-[min(28rem,calc(100vw-2rem))]">
          {open && (
            <RewriteVersions
              firstRewriteId={note.rewriteId}
              key={note.rewriteId}
              messageId={messageId}
              renderMessage={renderMessage}
              threadRef={threadRef}
            />
          )}
        </PopoverPopup>
      </Popover>
    </div>
  );
};

/** The kept versions, newest first, one more each time Earlier is pressed. */
const RewriteVersions = ({
  firstRewriteId,
  messageId,
  renderMessage,
  threadRef,
}: {
  firstRewriteId: string;
  messageId: string;
  renderMessage: (message: KeptMessage) => ReactNode;
  threadRef: ChatThreadRef;
}) => {
  const t = useTranslations();
  const [rewriteIds, setRewriteIds] = useState([firstRewriteId]);
  return (
    <div className="space-y-3">
      <Heading level={2} variant="label">
        {t("chat.share.earlierVersions")}
      </Heading>
      <ScrollArea className="max-h-96">
        <div className="space-y-3">
          {rewriteIds.map((rewriteId, index) => (
            <RewriteVersion
              isLast={index === rewriteIds.length - 1}
              key={rewriteId}
              messageId={messageId}
              onEarlier={(earlierId) => {
                setRewriteIds((shown) => [...shown, earlierId]);
              }}
              renderMessage={renderMessage}
              rewriteId={rewriteId}
              threadRef={threadRef}
            />
          ))}
        </div>
      </ScrollArea>
    </div>
  );
};

const RewriteVersion = ({
  isLast,
  messageId,
  onEarlier,
  renderMessage,
  rewriteId,
  threadRef,
}: {
  isLast: boolean;
  messageId: string;
  onEarlier: (rewriteId: string) => void;
  renderMessage: (message: KeptMessage) => ReactNode;
  rewriteId: string;
  threadRef: ChatThreadRef;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const user = useAuthenticatedUser();
  const query = useQuery(
    messageRewriteOptions({
      activeOrganizationId: user.activeOrganizationId,
      messageId,
      rewriteId,
      threadRef,
      userId: user.id,
    }),
  );
  if (query.isPending) {
    return <p role="status">{t("common.loading")}</p>;
  }
  if (query.isError) {
    return (
      <div className="space-y-2">
        <p role="alert">{t("errors.actionFailed")}</p>
        <Button
          onClick={() => {
            detached(query.refetch(), "message-rewrite.retry");
          }}
          size="sm"
          variant="outline"
        >
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  const rewrite = query.data;
  // An edit kept the message as written; answering again kept the answers.
  const shown =
    rewrite.kind === CHAT_MESSAGE_REWRITE_KIND.edit
      ? rewrite.replaced
      : (rewrite.removed.at(0) ?? rewrite.replaced);
  const authorName =
    shown.author === null
      ? t("avt.history.formerMember")
      : (threadPersonName(shown.author) ?? t("avt.history.formerMember"));
  return (
    <div className="space-y-2 border-b pb-3 last:border-b-0">
      <p className="text-muted-foreground text-xs">
        <bdi>{authorName}</bdi>
        {" · "}
        {format.dateTime(
          new Date(shown.message.createdAt),
          MEDIUM_DATE_SHORT_TIME_FORMAT,
        )}
      </p>
      <div className="flex flex-col">{renderMessage(shown.message)}</div>
      {isLast && rewrite.previousRewriteId !== null && (
        <Button
          onClick={() => {
            if (rewrite.previousRewriteId !== null) {
              onEarlier(rewrite.previousRewriteId);
            }
          }}
          size="sm"
          variant="ghost"
        >
          {t("chat.share.earlierVersion")}
        </Button>
      )}
    </div>
  );
};
