import { Result } from "better-result";

import type { StoredSession } from "@/connection/session";
import type { BeforeSessionEnd } from "@/connection/session-end";

type Owner = Pick<StoredSession, "serverUrl" | "userId" | "signInId">;
type Destination = {
  owner: string;
  slot: string;
};

export type DraftStorage = {
  read: (
    destination: Destination,
  ) => Promise<string | { type: "key-unavailable" }>;
  write: (destination: Destination, text: string) => Promise<void>;
  forget: (owner: string) => Promise<void>;
};

// Each OAuth grant belongs to one organization. Rotation retains signInId,
// while even signing back into the same server and account replaces it.
const ownerOf = ({ serverUrl, userId, signInId }: Owner) =>
  JSON.stringify([serverUrl, userId, signInId]);

export type DraftSnapshot = {
  text: string;
  storage: "available" | "failed" | "unreadable";
};
type Change = string | ((text: string) => string);
type Slot = {
  snapshot: DraftSnapshot | undefined;
  listeners: Set<() => void>;
};

const publish = (slot: Slot, snapshot: DraftSnapshot | undefined) => {
  slot.snapshot = snapshot;
  for (const listener of slot.listeners) {
    listener();
  }
};

type OpenDraft = {
  session: Owner;
  matterId: string | undefined;
  // A new conversation gets another random id on each launch. Until the
  // first send it has one scratch draft per matter.
  threadId: string | undefined;
};

/** One writer also orders a remount's read and session cleanup after a save. */
export const createChatDrafts = (storage: DraftStorage) => {
  const active = new Map<string, Map<string, Slot>>();
  const ended = new Set<string>();
  let tail = Promise.resolve();
  const schedule = (operation: () => Promise<void>) => {
    tail = tail.then(operation);
  };

  const forget: BeforeSessionEnd = async (_reason, session) => {
    const owner = ownerOf(session);
    ended.add(owner);
    const slots = active.get(owner);
    active.delete(owner);
    if (slots) {
      for (const slot of slots.values()) {
        publish(slot, undefined);
      }
    }
    const removal = tail.then(async () => await storage.forget(owner));
    tail = Promise.allSettled([removal]).then(() => undefined);
    await removal;
  };

  const open = ({ session, matterId, threadId }: OpenDraft) => {
    const owner = ownerOf(session);
    const slot = JSON.stringify([matterId, threadId]);
    const destination = { owner, slot };
    const current = () => active.get(owner)?.get(slot);
    const subscribe = (listener: () => void) => {
      if (ended.has(owner)) {
        return () => undefined;
      }
      const slots = active.get(owner) ?? new Map<string, Slot>();
      active.set(owner, slots);
      let entry = slots.get(slot);
      if (!entry) {
        const created: Slot = { listeners: new Set(), snapshot: undefined };
        slots.set(slot, created);
        entry = created;
        schedule(async () => {
          if (current() !== created) {
            return;
          }
          const read = await Result.tryPromise(
            async () => await storage.read(destination),
          );
          if (current() !== created) {
            return;
          }
          publish(
            created,
            Result.isError(read) || typeof read.value !== "string"
              ? { text: "", storage: "unreadable" }
              : { text: read.value, storage: "available" },
          );
        });
      }
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) {
          slots.delete(slot);
          if (slots.size === 0) {
            active.delete(owner);
          }
        }
      };
    };

    const change = (update: Change) => {
      if (ended.has(owner)) {
        return;
      }
      const entry = current();
      const previous = entry?.snapshot;
      if (!entry || !previous) {
        // A send may be refused after navigation. Reopen the original slot
        // before merging the returned text with any edits made since.
        if (typeof update === "function") {
          let handled = false;
          const release = subscribe(() => {
            if (handled || !current()?.snapshot) {
              return;
            }
            handled = true;
            change(update);
            release();
          });
        }
        return;
      }
      const text =
        typeof update === "function" ? update(previous.text) : update;
      const next = { text, storage: previous.storage };
      publish(entry, next);
      // A share or dictation can arrive before recovery succeeds. Never
      // overwrite a draft the device could not read, even with a clear.
      if (previous.storage === "unreadable") {
        return;
      }
      schedule(async () => {
        if (ended.has(owner) || entry.snapshot !== next) {
          return;
        }
        const saved = await Result.tryPromise(
          async () => await storage.write(destination, text),
        );
        if (current() !== entry || entry.snapshot !== next) {
          return;
        }
        const status = Result.isError(saved) ? "failed" : "available";
        if (next.storage !== status) {
          publish(entry, { text, storage: status });
        }
      });
    };
    return { subscribe, snapshot: () => current()?.snapshot, change };
  };
  const settled = async () => {
    let pending;
    do {
      pending = tail;
      await pending;
    } while (pending !== tail);
  };
  return { open, forget, settled };
};
