import { Result } from "better-result";

import type { StoredSession } from "@/connection/session";
import type { BeforeSessionEnd } from "@/connection/session-end";

import {
  type ComposerDraft,
  type ComposerDrafts,
  createComposerDrafts,
} from "./composer-drafts";
import type { DraftContent } from "./draft-content";

export type Owner = Pick<StoredSession, "serverUrl" | "userId" | "signInId">;
type Destination = {
  owner: string;
  slot: string;
};

export type DraftStorage = {
  /**
   * `key-unavailable` and a failed read leave the draft as it is on the
   * phone, for it may be readable later. A `damaged` one never will be.
   */
  read: (
    destination: Destination,
  ) => Promise<DraftContent | { type: "key-unavailable" | "damaged" }>;
  write: (destination: Destination, text: DraftContent) => Promise<void>;
  forget: (owner: string) => Promise<void>;
};

// Each OAuth grant belongs to one organization. Rotation retains signInId,
// while even signing back into the same server and account replaces it.
export const ownerOf = ({ serverUrl, userId, signInId }: Owner) =>
  JSON.stringify([serverUrl, userId, signInId]);

export type DraftSnapshot = {
  drafts: ComposerDrafts;
  accepted: () => void;
  /** Whether the draft as it stands is on the phone, once its write is through. */
  written: () => Promise<boolean>;
  storage: "available" | "failed" | "unreadable";
};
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
  fresh?: boolean;
};

/** What a slot starts from; undefined while what it holds must stay as it is. */
const savedDraft = (content: Awaited<ReturnType<DraftStorage["read"]>>) => {
  if (typeof content === "string") {
    return { text: content, pending: [] };
  }
  if ("text" in content) {
    return content;
  }
  // Nothing can be restored from a damaged draft, so the next one replaces it.
  return content.type === "damaged" ? { text: "", pending: [] } : undefined;
};

/** One writer also orders a remount's read and session cleanup after a save. */
export const createChatDrafts = (storage: DraftStorage) => {
  const active = new Map<string, Map<string, Slot>>();
  const ended = new Set<string>();
  // New conversations of one matter share its scratch draft, and several can
  // be open at once: a share opens one over another. This holds which load's
  // text the scratch has, by the order of the loads. A conversation loaded
  // earlier has not seen that text, so it neither replaces nor clears it.
  const scratchHolders = new Map<string, number>();
  // Which load wrote the scratch last, even to clear it.
  const scratchWriters = new Map<string, number>();
  // The conversations started here whose first message the server took since.
  // The screen that opened one still calls it new, however often it mounts.
  const taken = new Map<string, Set<string>>();
  let loads = 0;
  let tail = Promise.resolve();
  const schedule = (operation: () => Promise<void>) => {
    tail = tail.then(operation);
  };

  const settled = async () => {
    let pending;
    do {
      pending = tail;
      await pending;
    } while (pending !== tail);
  };

  const forget: BeforeSessionEnd = async (_reason, session) => {
    const owner = ownerOf(session);
    ended.add(owner);
    taken.delete(owner);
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

  const open = ({ session, matterId, threadId, fresh }: OpenDraft) => {
    const owner = ownerOf(session);
    const slot = JSON.stringify([matterId, threadId]);
    const savedThread = { owner, slot };
    const scratch = { owner, slot: JSON.stringify([matterId, undefined]) };
    const scratchKey = JSON.stringify([scratch.owner, scratch.slot]);
    let destination = fresh ? scratch : savedThread;
    let loadedAs = 0;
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
        loads += 1;
        loadedAs = loads;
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
          const saved = Result.isError(read)
            ? undefined
            : savedDraft(read.value);
          const drafts = createComposerDrafts(
            saved?.text,
            saved?.pending,
            handBack,
          );
          drafts.subscribe(() => {
            if (current() === created) {
              save(created, "edit");
            }
          });
          publish(created, {
            drafts,
            accepted,
            written,
            storage: saved ? "available" : "unreadable",
          });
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

    // A refusal after navigation reopens only the original slot, preserving
    // both the message and anything entered since as separate drafts.
    const handBack = (draft: ComposerDraft) => {
      if (ended.has(owner)) {
        return;
      }
      const existing = current()?.snapshot;
      if (existing) {
        existing.drafts.keep(draft);
        return;
      }
      const release = subscribe(() => {
        const ready = current()?.snapshot;
        if (ready) {
          ready.drafts.keep(draft);
          release();
        }
      });
    };

    let newest = 0;
    let lastWritten = 0;
    const written = async () => {
      await settled();
      // Before its first message a new conversation is found again only by
      // the scratch, so a text another load replaced there counts as lost.
      const isFound =
        destination === savedThread ||
        scratchWriters.get(scratchKey) === loadedAs;
      return newest > 0 && lastWritten === newest && isFound;
    };
    const save = (entry: Slot, event: "edit" | "accepted") => {
      if (event === "accepted") {
        if (destination === savedThread) {
          return;
        }
        destination = savedThread;
      }
      const previous = entry.snapshot;
      if (!previous || previous.storage === "unreadable") {
        return;
      }
      const version = ++newest;
      // Reserve the destination before queuing I/O. Only the current holder
      // can retire a scratch draft, even while its write is still pending.
      const holder = scratchHolders.get(scratchKey) ?? loadedAs;
      const clearScratch = event === "accepted" && holder === loadedAs;
      const writeTo = holder > loadedAs ? savedThread : destination;
      const {
        active: { text },
        pending,
      } = previous.drafts.read();
      const waiting = pending
        .map((draft) => draft.text)
        .filter((message) => message !== "");
      const content = waiting.length === 0 ? text : { text, pending: waiting };
      if (clearScratch || (writeTo === scratch && content === "")) {
        scratchHolders.delete(scratchKey);
      } else if (writeTo === scratch) {
        scratchHolders.set(scratchKey, loadedAs);
      }
      if (clearScratch || writeTo === scratch) {
        scratchWriters.set(scratchKey, loadedAs);
      }
      schedule(async () => {
        if (ended.has(owner) || (version !== newest && !clearScratch)) {
          return;
        }
        const saved = await Result.tryPromise(async () => {
          await storage.write(writeTo, content);
          if (clearScratch) {
            await storage.write(scratch, "");
          }
        });
        if (saved.isOk()) {
          lastWritten = version;
        }
        if (current() !== entry || version !== newest) {
          return;
        }
        const status = Result.isError(saved) ? "failed" : "available";
        if (entry.snapshot?.storage !== status) {
          publish(entry, { ...previous, storage: status });
        }
      });
    };

    const accepted = () => {
      if (threadId !== undefined && !ended.has(owner)) {
        const threads = taken.get(owner) ?? new Set<string>();
        taken.set(owner, threads.add(threadId));
      }
      const entry = current();
      if (entry) {
        save(entry, "accepted");
      }
    };
    return { subscribe, snapshot: () => current()?.snapshot };
  };
  /** Whether a conversation opened as `fresh` still has no accepted message. */
  const isStartedHere = ({
    fresh,
    session,
    threadId,
  }: Pick<OpenDraft, "fresh" | "session"> & { threadId: string }): boolean =>
    fresh === true && taken.get(ownerOf(session))?.has(threadId) !== true;
  return { open, forget, isStartedHere, settled };
};
