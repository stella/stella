import {
  createContext,
  use,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import type { ChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";

import { useKeptDictations } from "@/components/kept-dictations";
import { useChatAttachments } from "@/components/use-chat-attachments";
import { useSharedDraft } from "@/components/use-shared-draft";
import { getChatDrafts } from "@/native/chat-drafts";
import type { DraftSnapshot } from "@/state/chat-drafts";

const Context = createContext<
  | (DraftSnapshot & {
      commands: ChatCommandLedger;
      refreshing: boolean;
      files: ReturnType<typeof useChatAttachments>;
    })
  | undefined
>(undefined);

export const useThreadDrafts = () =>
  use(Context) ?? panic("Missing thread draft owner");

type Props = {
  children: ReactNode;
  /** The thread's sends and answers whose outcome is open. */
  commands: ChatCommandLedger;
  dictated: string | undefined;
  /** The kept dictation that text is, which goes once the draft is written. */
  keptId: string | undefined;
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
  return saved ? (
    <LoadedDrafts {...props} saved={saved} />
  ) : (
    <LoadingDrafts keptId={props.keptId} />
  );
};

/** A chat left before its draft is read gives the kept text back. */
const LoadingDrafts = ({ keptId }: Pick<Props, "keptId">) => {
  const kept = useKeptDictations();
  useExternalSyncEffect(
    () => (keptId === undefined ? undefined : kept?.showing(keptId)),
    [kept, keptId],
  );
  return <Loader />;
};

const LoadedDrafts = ({
  children,
  commands,
  dictated,
  keptId,
  refreshing,
  saved,
  shareId,
}: Props & { saved: DraftSnapshot }) => {
  const { drafts, written } = saved;
  const kept = useKeptDictations();
  const initialText = useRef(dictated);
  useExternalSyncEffect(() => {
    const text = initialText.current;
    initialText.current = undefined;
    if (!text) {
      return;
    }
    drafts.receiveShare({ text, attachments: [] });
    if (keptId !== undefined) {
      void kept?.draftedIn(keptId, written);
    }
  }, [drafts, kept, keptId, written]);
  const files = useChatAttachments(drafts);
  useSharedDraft({
    receiveShare: drafts.receiveShare,
    readFiles: files.readShared,
    importFiles: drafts.importFiles,
    onFailed: files.shareFailed,
    shareId,
  });
  return (
    <Context value={{ ...saved, commands, files, refreshing }}>
      {children}
    </Context>
  );
};
