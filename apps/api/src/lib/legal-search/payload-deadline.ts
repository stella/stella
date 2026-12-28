import { Result, TaggedError } from "better-result";

import { contextStore } from "@/api/lib/async-context/context-stores";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { withTimeout } from "@/api/lib/with-timeout";

/** A question that may wait for hours was asked while a payload's seconds ran. */
export class PayloadDeadlineWaitError extends TaggedError(
  "PayloadDeadlineWaitError",
)<{ message: string }> {}

type RunningDeadline = {
  /** Work the deadline gave up on may run on; it is outside of it then. */
  active: boolean;
  refused: PayloadDeadlineWaitError | null;
};

const running = contextStore<RunningDeadline>("corpus.payload-deadline");

/**
 * The deadline of a payload read. What waits for the database load must not
 * run inside it: the wait would use the time up, and a stored payload would
 * read as one that cannot be read. `refusePayloadDeadlineWait` turns such a
 * wait away, and this door reports that refusal whatever the operation made of
 * it on the way.
 */
export const withPayloadDeadline = async <T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: Parameters<typeof withTimeout>[1],
): Promise<T> => {
  const deadline: RunningDeadline = { active: true, refused: null };
  const read = await Result.tryPromise({
    try: async () =>
      await running.run(
        deadline,
        async () => await withTimeout(operation, options),
      ),
    catch: (cause) => cause,
  });
  deadline.active = false;
  if (deadline.refused !== null) {
    throw deadline.refused;
  }
  if (read.isErr()) {
    throw read.error;
  }
  return read.value;
};

/** The refusal of a wait inside a payload's deadline; null outside of one. */
export const refusePayloadDeadlineWait =
  (): PayloadDeadlineWaitError | null => {
    const deadline = running.getStore();
    if (deadline === undefined || !deadline.active) {
      return null;
    }
    deadline.refused ??= new PayloadDeadlineWaitError({
      message:
        "This read may wait for the database load, and a payload's deadline is running: ask before the payload read (sessionTombstoneReader)",
    });
    return deadline.refused;
  };

/** `askAhead` for a reader that rejects: the refusal ends the run, not one read. */
export const askTombstonesAhead = async (
  askAhead: NonNullable<CorpusTombstoneReader["askAhead"]>,
  locations: readonly string[],
  signal?: AbortSignal,
): Promise<CorpusTombstoneReader> => {
  const ahead = await askAhead(locations, signal);
  if (ahead.isErr()) {
    throw ahead.error;
  }
  return ahead.value;
};

type TombstonesBeforeDeadlineOptions = {
  readTombstones: CorpusTombstoneReader;
  storedKey: string;
  /**
   * The read's own; one that is aborted already asks nothing, and an abort ends a wait
   * between two questions.
   */
  signal: AbortSignal | undefined;
};

/**
 * The reader to use inside a payload's deadline. One whose answers may wait is
 * asked now, before the deadline starts; any other is asked during the read.
 */
export const tombstonesBeforeDeadline = async ({
  readTombstones,
  storedKey,
  signal,
}: TombstonesBeforeDeadlineOptions): Promise<CorpusTombstoneReader> => {
  signal?.throwIfAborted();
  return readTombstones.askAhead === undefined
    ? readTombstones
    : await askTombstonesAhead(readTombstones.askAhead, [storedKey], signal);
};
