import { create } from "zustand";

import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";

import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { getChatThreadKey } from "@/lib/chat-thread-ref";

type ChatConsultStore = {
  pendingByThread: Map<string, ChatConsultRequest>;
  setThreadConsult: (
    threadKey: string,
    consult: ChatConsultRequest | null,
  ) => void;
  takeThreadConsult: (threadKey: string) => ChatConsultRequest | null;
};

// One-shot per-thread consult selection: kept strictly in memory so a consult
// never persists across reloads or silently turns future turns into consults.
const useChatConsultStore = create<ChatConsultStore>((set, get) => ({
  pendingByThread: new Map(),
  setThreadConsult: (threadKey, consult) =>
    set((state) => {
      const next = new Map(state.pendingByThread);
      if (consult === null) {
        next.delete(threadKey);
      } else {
        next.set(threadKey, consult);
      }
      return { pendingByThread: next };
    }),
  takeThreadConsult: (threadKey) => {
    const existing = get().pendingByThread.get(threadKey) ?? null;
    if (existing !== null) {
      set((state) => {
        const next = new Map(state.pendingByThread);
        next.delete(threadKey);
        return { pendingByThread: next };
      });
    }
    return existing;
  },
}));

export const useChatConsult = (
  threadRef: ChatThreadRef,
): ChatConsultRequest | null => {
  const threadKey = getChatThreadKey(threadRef);
  return useChatConsultStore(
    (state) => state.pendingByThread.get(threadKey) ?? null,
  );
};

export const setChatConsult = (
  threadRef: ChatThreadRef,
  consult: ChatConsultRequest | null,
): void => {
  useChatConsultStore
    .getState()
    .setThreadConsult(getChatThreadKey(threadRef), consult);
};

export const takeChatConsult = (
  threadRef: ChatThreadRef,
): ChatConsultRequest | null =>
  useChatConsultStore.getState().takeThreadConsult(getChatThreadKey(threadRef));
