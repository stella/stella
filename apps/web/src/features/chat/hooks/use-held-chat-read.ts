import { useState } from "react";

import { useChatThreadScopeKey } from "@/features/chat/hooks/use-chat-thread-scope-key";
import { nextHeldChatRead } from "@/features/chat/lib/held-chat-read.logic";
import type {
  ChatRead,
  HeldChatRead,
} from "@/features/chat/lib/held-chat-read.logic";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

/**
 * Keeps what a surface shows of a chat once it has shown it: a read that
 * waits again answers with the value last settled for the same chat. It is
 * `waiting` only until that chat's first value, so a surface that draws its
 * loading view for `waiting` never takes its content, or an editor open in
 * it, off the page for a later read.
 */
export const useHeldChatRead = <TValue, TView>(
  threadRef: ChatThreadRef,
  read: ChatRead<TValue, TView>,
): ChatRead<TValue, TView> => {
  const key = useChatThreadScopeKey(threadRef);
  const [held, setHeld] = useState<HeldChatRead<TValue> | null>(null);
  const next = nextHeldChatRead({ held, key, read });
  if (held !== next) {
    setHeld(next);
  }
  return read.type === "waiting" && next !== null
    ? { type: "settled", value: next.value }
    : read;
};
