import { beginEditCheckpoint, saveEditCheckpoint } from "@/state/edit-session";
import type { EditSession } from "@/state/edit-session";

/** What the phone knows of the working copy the server holds. */
export type EditDraft = {
  readonly session: { current: EditSession | null };
  /** A save the server may hold without its reply having reached us. */
  readonly unanswered: { current: Uint8Array | null };
};

type RunCheckpointOptions = {
  readonly draft: EditDraft;
  /** Without bytes only the unanswered save is settled. */
  readonly bytes: Uint8Array | null;
  readonly alive: () => boolean;
  readonly send: Parameters<typeof saveEditCheckpoint>[0]["send"];
};

/** Sends one checkpoint; null when the draft it belongs to is gone. */
export const runEditCheckpoint = async ({
  draft: { session, unanswered },
  bytes,
  alive,
  send,
}: RunCheckpointOptions) => {
  if (session.current === null) {
    return null;
  }
  const pending = beginEditCheckpoint(session.current);
  session.current = pending;
  const stored = await saveEditCheckpoint({
    session: pending,
    unanswered: unanswered.current,
    bytes,
    send,
  });
  if (session.current !== pending || !alive()) {
    return null;
  }
  if (stored.outcome !== "takenOver") {
    session.current = stored.session;
    unanswered.current = stored.outcome === "stored" ? null : stored.unanswered;
  }
  return stored;
};

export type CheckpointOutcome =
  "stored" | "takenOver" | "storageFull" | "failed";
type CheckpointStep = (bytes: Uint8Array | null) => Promise<CheckpointOutcome>;

/** Runs one checkpoint at a time. */
export const createEditCheckpointQueue = ({
  unanswered,
}: Pick<EditDraft, "unanswered">) => {
  let writes: Promise<unknown> = Promise.resolve();
  const enqueue = async <T>(write: () => Promise<T>): Promise<T> => {
    const written = writes.then(write);
    writes = Promise.allSettled([written]);
    return await written;
  };
  return {
    save: async (bytes: Uint8Array, checkpoint: CheckpointStep) =>
      await enqueue(async () => await checkpoint(bytes)),
    /**
     * Learns what became of an unanswered save. A save queued earlier may
     * settle it first; starting a checkpoint then would only make the stored
     * draft uncertain again.
     */
    settle: async (checkpoint: CheckpointStep) =>
      await enqueue(async () =>
        unanswered.current === null ? "stored" : await checkpoint(null),
      ),
  };
};
