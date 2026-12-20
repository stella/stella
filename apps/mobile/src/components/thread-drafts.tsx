import { createContext, use, useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import { useChatAttachments } from "@/components/use-chat-attachments";
import { useSharedDraft } from "@/components/use-shared-draft";
import { createComposerDrafts } from "@/state/composer-drafts";
import type { ComposerDrafts } from "@/state/composer-drafts";

const Context = createContext<
  | {
      drafts: ComposerDrafts;
      refreshing: boolean;
      files: ReturnType<typeof useChatAttachments>;
    }
  | undefined
>(undefined);

export const useThreadDrafts = () =>
  use(Context) ?? panic("Missing thread draft owner");

export const ThreadDrafts = ({
  children,
  dictated,
  refreshing,
  shareId,
}: {
  children: ReactNode;
  dictated: string | undefined;
  refreshing: boolean;
  shareId: string | undefined;
}) => {
  const [drafts] = useState(() => createComposerDrafts(dictated));
  const files = useChatAttachments(drafts);
  useSharedDraft({
    addFiles: files.addFiles,
    importFiles: drafts.importFiles,
    onFailed: files.shareFailed,
    onText: (text) => {
      const typed = drafts.read().active.text;
      drafts.setText(typed === "" ? text : `${typed}\n\n${text}`);
    },
    shareId,
  });
  return <Context value={{ drafts, files, refreshing }}>{children}</Context>;
};
