import { useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";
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
import { LogOutIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { UserIdentityAvatar } from "@/components/user-avatar";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import {
  canLeaveThread,
  type ChatThreadReaderAccess,
  threadPersonName,
} from "@/features/chat/thread-shares/thread-share-reader.logic";
import { useLeaveChatThread } from "@/features/chat/thread-shares/thread-shares-queries";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";

/** A person a shared thread names, as an avatar: their face, or a former member's. */
export const ChatThreadPersonAvatar = ({
  person,
  className,
}: {
  person: ChatThreadPerson;
  className?: string | undefined;
}) =>
  person.type === "member" ? (
    <UserIdentityAvatar
      className={className}
      image={person.image}
      name={person.name}
    />
  ) : (
    <UserIdentityAvatar className={className} deleted />
  );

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
 * that it is view only, and Leave when a share names the reader (a share
 * through the matter ends only when its owner ends it).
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
        {t("folio.viewOnly")}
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
}: {
  owner: ChatThreadPerson;
}) => {
  const t = useTranslations();
  const name = threadPersonName(owner);
  return (
    <p
      className="text-muted-foreground px-3 py-2.5 text-center text-sm text-pretty"
      data-chat-reader-footer=""
    >
      {name === null
        ? t("chat.share.readerFooterFormerOwner")
        : t("chat.share.readerFooter", { name })}
    </p>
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
