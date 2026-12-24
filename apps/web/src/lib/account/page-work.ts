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

let underWay: readonly PageWork[] = [];

let unstored = 0;

/** Whether the work holds something of the person's that is not stored yet. A
 *  file being prepared for their disk can be asked for again. */
const isStoring = (kind: PageWorkKind): boolean => kind !== "download";

/** How many saves and uploads ended so far without storing anything. */
export const pageWorkFailures = (): number => unstored;

/** Whether a save or an upload is under way now. */
export const isPageStoring = (): boolean =>
  underWay.some(({ kind }) => isStoring(kind));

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
  underWay = [...underWay, entry];
  let succeeded = false;
  try {
    const result = await work();
    succeeded = isDone(result);
    return result;
  } finally {
    if (!succeeded && isStoring(kind)) {
      unstored += 1;
    }
    underWay = underWay.filter((other) => other !== entry);
    resolve(undefined);
  }
};

/** The kinds of work the page has under way now. */
export const pageWorkUnderWay = (): ReadonlySet<PageWorkKind> =>
  new Set(underWay.map(({ kind }) => kind));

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
    await Promise.race([
      Promise.all(underWay.map(async ({ done }) => await done)),
      stopped,
    ]);
    // A step that follows an answer begins meanwhile, and counts as well.
    await sleep(0);
  } while (underWay.length > 0 && !signal.aborted);
  signal.removeEventListener("abort", stop);
};
