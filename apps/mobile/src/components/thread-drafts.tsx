import {
  createContext,
  use,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import { useExternalSyncEffect } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";

import { useChatAttachments } from "@/components/use-chat-attachments";
import { useSharedDraft } from "@/components/use-shared-draft";
import { getChatDrafts } from "@/native/chat-drafts";
import type { DraftSnapshot } from "@/state/chat-drafts";

const Context = createContext<
  | (DraftSnapshot & {
      refreshing: boolean;
      files: ReturnType<typeof useChatAttachments>;
    })
  | undefined
>(undefined);

export const useThreadDrafts = () =>
  use(Context) ?? panic("Missing thread draft owner");

type Props = {
  children: ReactNode;
  dictated: string | undefined;
  refreshing: boolean;
  shareId: string | undefined;
};

export const ThreadDrafts = ({
  destination,
  ...props
}: Props & {
  destination: Parameters<ReturnType<typeof getChatDrafts>["open"]>[0];
}) => {
  const [editor] = useState(() => getChatDrafts().open(destination));
  const saved = useSyncExternalStore(editor.subscribe, editor.snapshot);
  return saved ? <LoadedDrafts {...props} saved={saved} /> : <Loader />;
};

const LoadedDrafts = ({
  children,
  dictated,
  refreshing,
  saved,
  shareId,
}: Props & { saved: DraftSnapshot }) => {
  const { drafts } = saved;
  const initialText = useRef(dictated);
  useExternalSyncEffect(() => {
    const text = initialText.current;
    initialText.current = undefined;
    if (text) {
      drafts.receiveShare({ text, attachments: [] });
    }
  }, [drafts]);
  const files = useChatAttachments(drafts);
  useSharedDraft({
    receiveShare: drafts.receiveShare,
    readFiles: files.readShared,
    importFiles: drafts.importFiles,
    onFailed: files.shareFailed,
    shareId,
  });
  return <Context value={{ ...saved, files, refreshing }}>{children}</Context>;
};
