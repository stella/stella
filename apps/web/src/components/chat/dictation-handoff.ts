import { createContext, useState } from "react";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { registerUnsavedWork } from "@/hooks/unsaved-work-registry";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

import type { DictationSession } from "./dictation-session";

export type KeptTake = {
  phase: "failed";
  audio: Blob;
  reason: "silent" | "too-long" | "error";
  saved: boolean;
};

type Offer = {
  threadId: string;
  session: typeof DictationSession;
  take: KeptTake;
};

// The chat layout lives inside the signed-in person and organization boundary.
// Only the landing page sends a take. A detour must not consume another chat's.
export class DictationHandoff {
  private offered: Offer | undefined;
  private readonly pending = new Map<string, Offer>();

  offer(next: Offer) {
    this.offered = next;
    if (this.pending.get(next.threadId)?.take.audio === next.take.audio) {
      this.pending.set(next.threadId, next);
    }
    return () => {
      if (this.offered === next) {
        this.offered = undefined;
      }
    };
  }

  send(threadId: string) {
    if (this.offered?.threadId === threadId) {
      this.pending.set(threadId, this.offered);
    }
  }

  read(thread: ChatThreadRef | undefined) {
    return thread?.scope === "global"
      ? this.pending.get(thread.threadId)
      : undefined;
  }

  isCarrying() {
    return this.pending.size > 0;
  }

  clear(threadId: string, audio: Blob) {
    if (this.pending.get(threadId)?.take.audio === audio) {
      this.pending.delete(threadId);
    }
  }
}

export const ChatDictationHandoff = createContext<DictationHandoff | null>(
  null,
);

/** The chat layout's handoff. A take on its way to its thread has no session
 *  that tells of it. */
export const useDictationHandoff = (): DictationHandoff => {
  const [handoff] = useState(() => new DictationHandoff());
  useExternalSyncEffect(
    () => registerUnsavedWork(() => handoff.isCarrying()),
    [handoff],
  );
  return handoff;
};
