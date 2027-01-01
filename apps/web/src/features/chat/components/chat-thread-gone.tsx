import type { ReactNode } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { DownloadIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { chatDraftDocPlainText } from "@/components/chat/chat-draft-text";
import { DockedComposer } from "@/components/chat/docked-composer";
import { CopyControl } from "@/components/copy-control";
import { endChatThreadOnDevice } from "@/features/chat/chat-runtime-registry";
import { useChatThreadGone } from "@/features/chat/chat-thread-presence";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { chatThreadOptions } from "@/features/chat/queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import { downloadFile } from "@/lib/utils";

type ChatThreadGoneProps = {
  threadRef: ChatThreadRef;
  /** Starts a new chat where this one stood; without it, the notice leads to
   *  the member's chats. */
  onNewChat?: (() => void) | undefined;
};

/**
 * Where a chat stood that the member can no longer open. It says the same for
 * a deleted chat and for one they lost access to. What they had not sent yet
 * stays: the text to copy, and the files they attached to save.
 */
const ChatThreadGone = ({ onNewChat, threadRef }: ChatThreadGoneProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const { activeOrganizationId } = useAuthenticatedUser();
  // The chat may be theirs to open again since: a read that finds it opens it.
  useQuery(
    chatThreadOptions({
      activeOrganizationId,
      context: { allowMissingThread: true },
      key: threadRef,
    }),
  );
  const threadKey = getChatThreadKey(threadRef);
  const draft = useChatDraftStore(
    (state) => state.draftsByThreadKey[threadKey] ?? null,
  );
  const draftText = draft === null ? "" : chatDraftDocPlainText(draft.doc);
  const files =
    draft === null
      ? []
      : draft.attachments.flatMap((attachment) =>
          attachment.type === "file" ? [attachment] : [],
        );
  useMountEffect(() => {
    endChatThreadOnDevice({
      activeOrganizationId,
      keepMainQuery: true,
      queryClient,
      threadRef,
    });
  });

  return (
    <div
      className="m-auto flex max-w-md flex-col items-center gap-3 px-4 py-10 text-center"
      data-chat-thread-gone=""
      role="status"
    >
      <p className="text-sm text-pretty">{t("chat.noLongerAvailable")}</p>
      {draftText.length > 0 && (
        <div className="bg-muted-subtle w-full rounded-lg border p-3 text-start">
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
      {files.map(({ file, filename, id }) => (
        <Button
          className="max-w-full"
          key={id}
          onClick={() => downloadFile(file, filename, "user-attachment")}
          size="xs"
          variant="outline"
        >
          <DownloadIcon />
          <TruncatedText>
            {t("inspector.fileParts.download", { fileName: filename })}
          </TruncatedText>
        </Button>
      ))}
      {onNewChat === undefined ? (
        <Button
          render={<Link to="/chat/history" />}
          size="sm"
          variant="outline"
        >
          {t("chat.switcher.allChats")}
        </Button>
      ) : (
        <Button onClick={onNewChat} size="sm" variant="outline">
          {t("chat.newChat")}
        </Button>
      )}
    </div>
  );
};

const unframed = (notice: ReactNode): ReactNode => notice;

/**
 * Shows a chat surface while its chat can be opened, and the notice in its
 * place once it cannot. Every surface that opens a chat renders inside one, so
 * none keeps a composer that writes to a chat that is gone.
 */
export const ChatThreadGate = ({
  children,
  frame = unframed,
  ...gone
}: ChatThreadGoneProps & {
  children: ReactNode;
  /** The surface's own frame around the notice. */
  frame?: ((notice: ReactNode) => ReactNode) | undefined;
}): ReactNode =>
  useChatThreadGone(gone.threadRef.threadId)
    ? frame(<ChatThreadGone key={getChatThreadKey(gone.threadRef)} {...gone} />)
    : children;

/** The notice where a chat is docked over the page it is about. */
export const dockedChatThreadNotice = (notice: ReactNode) => (
  <DockedComposer
    bar={
      <div className="bg-popover text-popover-foreground flex rounded-xl border shadow-lg">
        {notice}
      </div>
    }
  />
);
