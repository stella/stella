import { useState } from "react";

import { Link, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  canLeaveThread,
  type ChatThreadReaderAccess,
  threadPersonName,
} from "@stll/api-contract/chat-thread-seat";
import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  type ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Badge } from "@stll/ui/badge";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { InfoIcon, LogOutIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { chatDraftDocPlainText } from "@/components/chat/chat-draft-text";
import { CopyControl } from "@/components/copy-control";
import Tooltip from "@/components/tooltip";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { ChatThreadPersonAvatar } from "@/features/chat/thread-shares/chat-thread-person";
import { ContinueInOwnChatButton } from "@/features/chat/thread-shares/continue-in-own-chat-button";
import { useLeaveChatThread } from "@/features/chat/thread-shares/thread-shares-queries";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";

/** "Shared by …" for a thread someone else shared with the reader. */
export const ChatThreadSharedBy = ({
  owner,
  className,
}: {
  owner: ChatThreadPerson;
  className?: string | undefined;
}) => {
  const t = useTranslations();
  const name = threadPersonName(owner);
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
      <ChatThreadPersonAvatar className="size-4 shrink-0" person={owner} />
      <TruncatedText render={<BidiText as="span" />}>
        {name === null
          ? t("chat.share.sharedByFormerMember")
          : t("chat.share.sharedBy", { name })}
      </TruncatedText>
    </span>
  );
};

/**
 * The thread header for a reader of someone else's chat: who shared it,
 * what their share lets them do (view only, or co-work), and Leave when a
 * share names the reader (a share through the matter ends only when its
 * owner ends it).
 */
export const ChatThreadReaderHeader = ({
  access,
  threadRef,
}: {
  access: ChatThreadReaderAccess;
  threadRef: ChatThreadRef;
}) => {
  const t = useTranslations();
  return (
    <>
      <ChatThreadSharedBy
        className="text-muted-foreground hidden text-xs md:flex"
        owner={access.owner}
      />
      <Badge size="sm" tone="neutral">
        {access.role === CHAT_THREAD_PARTICIPANT_ROLE.cowork
          ? t("chat.share.roleCowork")
          : t("folio.viewOnly")}
      </Badge>
      {canLeaveThread(access) ? (
        <LeaveChatThreadButton threadRef={threadRef} />
      ) : null}
    </>
  );
};

/**
 * Where the composer sits in a chat the reader can only read: what they can
 * do here, in place of every control that would send, stop or change it.
 */
export const ChatThreadReaderFooter = ({
  owner,
  threadRef,
}: {
  owner: ChatThreadPerson;
  threadRef: ChatThreadRef;
}) => {
  const t = useTranslations();
  const name = threadPersonName(owner);
  return (
    <div
      className="flex flex-wrap items-center justify-center gap-x-3 gap-y-2 px-3 py-2.5"
      data-chat-reader-footer=""
    >
      <p className="text-muted-foreground text-center text-sm text-pretty">
        {name === null
          ? t("chat.share.readerFooterFormerOwner")
          : t("chat.share.readerFooter", { name })}
      </p>
      <ContinueInOwnChatButton threadRef={threadRef} />
    </div>
  );
};

/**
 * Where a chat stood once its share ended while it was open: the reader can
 * no longer read it, so the page says so and leads back to their chats.
 */
export const ChatThreadShareEnded = ({
  threadRef,
}: {
  threadRef?: ChatThreadRef | undefined;
}) => {
  const t = useTranslations();
  const threadKey = threadRef ? getChatThreadKey(threadRef) : null;
  const draft = useChatDraftStore((state) =>
    threadKey === null ? null : (state.draftsByThreadKey[threadKey] ?? null),
  );
  const draftText = draft === null ? "" : chatDraftDocPlainText(draft.doc);

  return (
    <div
      className="m-auto flex max-w-md flex-col items-center gap-3 px-4 py-10 text-center"
      data-chat-share-ended=""
      role="status"
    >
      <p className="text-sm text-pretty">{t("chat.share.noLongerShared")}</p>
      {draftText.length > 0 && (
        <div className="bg-muted/50 w-full rounded-lg border p-3 text-start">
          <ScrollArea axis="vertical" className="max-h-40">
            <pre className="text-foreground font-sans text-sm wrap-break-word whitespace-pre-wrap select-text">
              {draftText}
            </pre>
          </ScrollArea>
          <div className="mt-2 flex justify-end">
            <CopyControl size="xs" text={draftText} variant="outline" />
          </div>
        </div>
      )}
      <Button render={<Link to="/chat/history" />} size="sm" variant="outline">
        {t("chat.switcher.allChats")}
      </Button>
    </div>
  );
};

/**
 * Leaves a chat shared with the reader by name, after one confirmation, and
 * takes them back to their chats: the thread is no longer theirs to open.
 */
const LeaveChatThreadButton = ({ threadRef }: { threadRef: ChatThreadRef }) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        onClick={() => setOpen(true)}
        size="sm"
        tooltip={t("chat.share.leaveTitle")}
        variant="ghost"
      >
        <LogOutIcon />
        <span className="sr-only md:not-sr-only">{t("chat.share.leave")}</span>
      </Button>
      <LeaveChatThreadDialog
        onLeft={() => {
          detached(navigate({ to: "/chat" }), "chat-thread-reader.leave");
        }}
        onOpenChange={setOpen}
        open={open}
        threadRef={threadRef}
      />
    </>
  );
};

type LeaveChatThreadDialogProps = {
  threadRef: ChatThreadRef;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After the share is gone, for the surface to move on from the thread. */
  onLeft?: (() => void) | undefined;
};

/** Asks once before the reader leaves a chat shared with them by name. */
export const LeaveChatThreadDialog = ({
  threadRef,
  open,
  onOpenChange,
  onLeft,
}: LeaveChatThreadDialogProps) => {
  const t = useTranslations();
  const leave = useLeaveChatThread();
  const threadKey = getChatThreadKey(threadRef);
  const draft = useChatDraftStore(
    (state) => state.draftsByThreadKey[threadKey] ?? null,
  );
  const draftText = draft === null ? "" : chatDraftDocPlainText(draft.doc);
  const confirm = () => {
    leave.mutate(threadRef, {
      onSuccess: () => {
        onOpenChange(false);
        stellaToast.add({ title: t("chat.share.left"), type: "success" });
        onLeft?.();
      },
      onError: (error) => {
        notifyUserError(error, t("errors.actionFailed"));
      },
    });
  };
  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (!next && !leave.isPending) {
          onOpenChange(false);
        }
      }}
      open={open}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("chat.share.leaveTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("chat.share.leaveDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {draftText.length > 0 && (
          <div className="bg-muted/50 mx-6 rounded-lg border p-3 text-start">
            <ScrollArea axis="vertical" className="max-h-32">
              <pre className="text-foreground font-sans text-sm wrap-break-word whitespace-pre-wrap select-text">
                {draftText}
              </pre>
            </ScrollArea>
            <div className="mt-2 flex justify-end">
              <CopyControl size="xs" text={draftText} variant="outline" />
            </div>
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogClose
            disabled={leave.isPending}
            render={
              <Button
                disabled={leave.isPending}
                disabledReason={t("chat.share.leaving")}
                variant="ghost"
              />
            }
          >
            {t("common.cancel")}
          </AlertDialogClose>
          <Button
            loading={leave.isPending}
            onClick={confirm}
            variant="destructive"
          >
            {t("chat.share.leave")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

/**
 * Under the composer of a shared chat, for everyone who sends into it, one
 * line: who the member sends as, and that answers here draw on no one's
 * personal context, with what that leaves out behind the info button. The
 * API switches each of these off in a shared chat, for its owner too
 * (`thread-context-mode.ts`). It sits in the composer's tray, in flow, so
 * the tray's veil backs it and the transcript's clearance counts it.
 */
export const ChatSharedContextNotice = ({
  sendsAs,
  shared,
}: {
  /** The co-worker's own name: their messages go in as them. */
  sendsAs: string | null;
  /** Whether the chat is shared; a private chat shows nothing. */
  shared: boolean;
}) => {
  const t = useTranslations();
  // The list opens under the line, as the review header's basis does: a
  // button's tooltip names the button, so it cannot also hold the list.
  const [detailsOpen, setDetailsOpen] = useState(false);
  if (!shared) {
    return null;
  }
  return (
    <div
      className="text-muted-foreground flex min-w-0 flex-wrap items-center justify-center gap-x-1 px-3 pt-1 text-xs"
      data-chat-shared-context-notice=""
    >
      <TruncatedText>
        {sendsAs === null
          ? t("chat.share.personalContextOffShort")
          : `${t("chat.share.sendsAs", { name: sendsAs })} ${t(
              "chat.share.personalContextOffShort",
            )}`}
      </TruncatedText>
      <Tooltip
        content={t("chat.share.personalContextDetails")}
        render={
          <Button
            aria-expanded={detailsOpen}
            aria-label={t("chat.share.personalContextDetails")}
            className="shrink-0"
            onClick={() => setDetailsOpen((open) => !open)}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <InfoIcon className="size-3.5" />
      </Tooltip>
      {detailsOpen ? (
        <p className="basis-full text-center text-pretty">
          {t("chat.share.personalContextOff")}
        </p>
      ) : null}
    </div>
  );
};
