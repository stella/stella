import { useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { ChatThreadAccess } from "@stll/api-contract/chat-thread-shares";
import { Button } from "@stll/ui/button";
import { DialogTrigger } from "@stll/ui/dialog";
import { UsersIcon } from "@stll/ui/icons";

import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { ChatThreadShareDialog } from "@/features/chat/thread-shares/chat-thread-share-dialog";
import {
  THREAD_SHARE_ENTRY,
  threadShareEntry,
} from "@/features/chat/thread-shares/thread-share-dialog.logic";

type ChatThreadShareButtonProps = {
  access: ChatThreadAccess;
  threadExists: boolean;
  threadRef: ChatThreadRef;
  /** Hides the label where the header is narrow, as its other buttons do. */
  labelClassName?: string | undefined;
};

/**
 * The thread header's share control: the owner opens the share dialog from
 * it; anyone reading someone else's thread gets nothing here.
 */
export const ChatThreadShareButton = ({
  access,
  threadExists,
  threadRef,
  labelClassName,
}: ChatThreadShareButtonProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const entry = threadShareEntry(access, threadExists);
  switch (entry) {
    case THREAD_SHARE_ENTRY.none:
      return null;
    case THREAD_SHARE_ENTRY.share:
      return (
        <ChatThreadShareDialog
          onOpenChange={setOpen}
          open={open}
          threadRef={threadRef}
        >
          <DialogTrigger
            render={
              <Button
                size="sm"
                tooltip={t("chat.share.title")}
                variant="ghost"
              />
            }
          >
            <UsersIcon />
            <span className={labelClassName}>{t("chat.share.action")}</span>
          </DialogTrigger>
        </ChatThreadShareDialog>
      );
    default:
      entry satisfies never;
      return panic("Unhandled thread share entry");
  }
};
