import { sleep } from "@stll/concurrency/sleep";

/**
 * What this page has on its way that a new document would cut off. Whoever
 * changes the session waits for it first (`hooks/settle-open-work.ts`).
 */
export type PageWorkKind =
  /** A request that changes something, until its answer begins. */
  | "write"
  /** Bytes on their way to the file storage. */
  | "upload"
  /** A file being prepared for the person's disk. */
  | "download";

type PageWork = {
  readonly kind: PageWorkKind;
  readonly done: Promise<undefined>;
};

const underWay = new Set<PageWork>();

let failures = 0;

/** How much ended so far without the result it was started for. */
export const pageWorkFailures = (): number => failures;

export type DuringPageWorkOptions<T> = {
  /** Whether what came back is what the work was for; anything by default. */
  isDone?: (result: T) => boolean;
};

/** Counts `work` as under way until it settles. */
export const duringPageWork = async <T>(
  kind: PageWorkKind,
  work: () => Promise<T>,
  { isDone = () => true }: DuringPageWorkOptions<T> = {},
): Promise<T> => {
  const { promise: done, resolve } = Promise.withResolvers<undefined>();
  const entry = { kind, done };
  underWay.add(entry);
  let succeeded = false;
  try {
    const result = await work();
    succeeded = isDone(result);
    return result;
  } finally {
    if (!succeeded) {
      failures += 1;
    }
    underWay.delete(entry);
    resolve(undefined);
  }
};

/** The kinds of work the page has under way now. */
export const pageWorkUnderWay = (): ReadonlySet<PageWorkKind> =>
  new Set([...underWay].map(({ kind }) => kind));

/** Resolves once nothing is under way, or when `signal` ends the wait. */
export const pageWorkSettled = async (signal: AbortSignal): Promise<void> => {
  const { promise: stopped, resolve } = Promise.withResolvers<undefined>();
  const stop = () => resolve(undefined);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) {
    stop();
  }
  // What starts meanwhile is waited for too.
  do {
    // oxlint-disable-next-line no-await-in-loop -- each round waits for what the one before it started
    await Promise.race([
      Promise.all([...underWay].map(async ({ done }) => await done)),
      stopped,
    ]);
    // A step that follows an answer begins meanwhile, and counts as well.
    // oxlint-disable-next-line no-await-in-loop -- each round waits for what the one before it started
    await sleep(0);
  } while (underWay.size > 0 && !signal.aborted);
  signal.removeEventListener("abort", stop);
};
