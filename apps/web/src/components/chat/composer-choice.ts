import { Result, TaggedError } from "better-result";

import type { ReasoningEffort } from "@stll/ai-catalog";
import {
  type ChatRunTarget,
  sameChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import { detached } from "@/lib/detached";

/** A composer's whole choice: its model and effort, and where turns run. */
export type ComposerChoice = {
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  runTarget: ChatRunTarget;
};

/** The choice made or shown gave way to another one the server stores. */
export class ComposerChoiceSuperseded extends TaggedError(
  "ComposerChoiceSuperseded",
)<{ message: string }> {}

const isSameChoice = (
  left: ComposerChoice | null,
  right: ComposerChoice | null,
): boolean =>
  left === null || right === null
    ? left === right
    : left.model === right.model &&
      left.reasoningEffort === right.reasoningEffort &&
      sameChatRunTarget(left.runTarget, right.runTarget);

type ComposerChoiceDeps<E> = {
  /** Stores one whole choice on the server. */
  write: (choice: ComposerChoice) => Promise<Result<void, E>>;
  /** A write was stored: the stored choice is now `choice`. */
  stored: (choice: ComposerChoice) => void;
  /** A write failed: read the stored choice from the server again. */
  refetch: () => Promise<Result<void, E>>;
  /** A write failed, after the stored choice was read again, or a send
   *  found that it still cannot be. */
  failed: (error: E | ComposerChoiceSuperseded) => void;
  /** The stored choice as shown while nothing is picked; `null` before its
   *  first read. */
  shown: () => ComposerChoice | null;
};

/**
 * The one owner of what a composer's member chose. A pick sets the desired
 * choice at once, composed on the previous desired one, or on the stored
 * one when nothing is pending, so the menus and a send read what the member
 * picked last. Writes go out one at a time, each carrying the whole choice,
 * and every one that is stored is applied to the stored choice in order.
 * A failed write drops the picks queued behind it, reads the stored choice
 * from the server again and shows that, so the composer never shows a
 * choice the server does not hold. The sends waiting for that write are
 * refused with it; a later one goes, as soon as the stored choice is read and
 * is the one its member saw.
 */
export const createComposerChoice = <E>(deps: ComposerChoiceDeps<E>) => {
  /** The member's newest pick not yet stored; `null` shows the stored one. */
  let desired: ComposerChoice | null = null;
  let tail: Promise<Result<void, E | ComposerChoiceSuperseded>> | null = null;
  /** What the server stores is not known: a write failed, and so did the read
   *  after it. */
  let isUnread = false;
  /** Bumped by a failed write; a pick queued before it is dropped. */
  let epoch = 0;
  /** Picks made so far, to tell whether one came after a reset began. */
  let picks = 0;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const setDesired = (next: ComposerChoice | null) => {
    desired = next;
    changed();
  };

  /** Makes `outcome` the newest write until it ends; the sends that wait for
   *  it keep it, and those after it start anew. */
  const track = async (
    outcome: Promise<Result<void, E | ComposerChoiceSuperseded>>,
  ) => {
    tail = outcome;
    const ended = await outcome;
    if (tail === outcome) {
      tail = null;
    }
    return ended;
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** The desired choice, or `null` while it is the stored one. */
    desired: () => desired,
    /** Pick part of the choice on top of `stored`, the stored choice now. */
    pick: (stored: ComposerChoice, change: Partial<ComposerChoice>) => {
      const next = { ...(desired ?? stored), ...change };
      picks += 1;
      setDesired(next);
      const queuedIn = epoch;
      const previous = tail;
      const store = async (): Promise<
        Result<void, E | ComposerChoiceSuperseded>
      > => {
        // One write at a time. A failure drops the picks queued before it, but
        // not one made while the stored choice was read again.
        const earlier = await previous;
        if (earlier !== null && Result.isError(earlier) && epoch !== queuedIn) {
          return Result.err(
            new ComposerChoiceSuperseded({
              message: "An earlier choice failed and the stored one is shown",
            }),
          );
        }
        const written = await deps.write(next);
        if (Result.isError(written)) {
          epoch += 1;
          const resetAt = picks;
          // While it cannot be read, the next send reads it again, and is
          // refused with the reason if it still cannot (`settled`).
          isUnread = Result.isError(await deps.refetch());
          // A pick made while the stored choice was read again stands.
          if (picks === resetAt) {
            setDesired(null);
          }
          deps.failed(written.error);
          return written;
        }
        isUnread = false;
        deps.stored(next);
        if (desired === next) {
          setDesired(null);
        }
        return written;
      };
      detached(track(store()), "composer-choice.store");
    },
    /**
     * Resolves once every pick so far was stored or failed, and the stored
     * choice is known: one that could not be read is read again here, and
     * refuses the send when it is another one than was shown.
     */
    settled: async (): Promise<Result<void, E | ComposerChoiceSuperseded>> => {
      const settled = (await tail) ?? Result.ok(undefined);
      if (Result.isError(settled) || !isUnread) {
        return settled;
      }
      const seen = deps.shown();
      const read = await deps.refetch();
      isUnread = Result.isError(read);
      if (Result.isError(read)) {
        deps.failed(read.error);
        return read;
      }
      // A pick made meanwhile is the member's own, and is waited for.
      if (desired !== null || isSameChoice(seen, deps.shown())) {
        return read;
      }
      const superseded = new ComposerChoiceSuperseded({
        message: "The stored choice is another one than was shown",
      });
      deps.failed(superseded);
      return Result.err(superseded);
    },
  };
};

export type ComposerChoiceOwner<E> = ReturnType<typeof createComposerChoice<E>>;
