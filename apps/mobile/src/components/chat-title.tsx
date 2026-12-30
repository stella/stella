import { Suspense, use, useState } from "react";

import { useRevisedLoad } from "@/components/changes";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { listChatThreads } from "@/state/chat-threads";
import { createChatTitle } from "@/state/chat-title";

type TitleProps = {
  /** The title the chat was opened with. */
  readonly fallback: string;
  /** Begun here, so the server has yet to name it. */
  readonly fresh: boolean;
  readonly threadId: string;
  readonly children: (title: string) => React.JSX.Element | string;
};

/**
 * A chat's title: the one its list opened it with, or, for a chat begun
 * here, the server's as soon as it has one.
 */
export const ChatTitle = ({
  children,
  fallback,
  fresh,
  threadId,
}: TitleProps) => {
  const { state } = useSession();
  return fresh && state.status === "signed-in" ? (
    <NewChatTitle
      fallback={fallback}
      // Another chat is another title.
      key={threadId}
      source={state.source}
      threadId={threadId}
    >
      {children}
    </NewChatTitle>
  ) : (
    children(fallback)
  );
};

const NewChatTitle = ({
  children,
  fallback,
  source,
  threadId,
}: Omit<TitleProps, "fresh"> & { readonly source: AccessTokenSource }) => {
  const [title] = useState(() =>
    createChatTitle({
      fallback,
      readNewest: async () =>
        await listChatThreads({ fetch, pinState: undefined, source }),
      threadId,
    }),
  );
  const [load] = useRevisedLoad(title.read, ["chats"], title.known);
  return (
    <Suspense fallback={children(fallback)}>
      <TitleOf load={load}>{children}</TitleOf>
    </Suspense>
  );
};

const TitleOf = ({
  children,
  load,
}: Pick<TitleProps, "children"> & { readonly load: Promise<string> }) =>
  children(use(load));
