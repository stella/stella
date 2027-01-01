import { Result, TaggedError } from "better-result";
import { rm } from "node:fs/promises";

import { backoffDelay } from "./backoff-delay";
import { sleep } from "./sleep";

/**
 * What a system answers while something still holds a file or folder; the codes
 * Node's own `rm` tries again on. Windows lets go of an ended program's files
 * a moment after the program.
 */
const HELD_CODES: ReadonlySet<string> = new Set([
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "ENOTEMPTY",
  "EPERM",
]);

const FIRST_WAIT_MS = 50;
const LONGEST_WAIT_MS = 1000;
const DEFAULT_LIMIT_MS = 10_000;

/** The folder, or a part of it, is still there. */
export class FolderNotRemovedError extends TaggedError(
  "FolderNotRemovedError",
)<{
  message: string;
  /** The system's code for the last try; `null` when it gave none. */
  code: string | null;
  cause: unknown;
}> {}

type RemoveFolderOptions = {
  /**
   * How long to go on trying while the folder is held. `0` tries once. A try
   * that is under way is not cut short.
   */
  limitMs?: number;
  /** Tests stand in for the disk and the clock. */
  system?: Partial<typeof SYSTEM>;
};

const SYSTEM = {
  remove: async (folder: string) => {
    await rm(folder, { recursive: true, force: true });
  },
  now: () => performance.now(),
  wait: async (milliseconds: number) => {
    await sleep(milliseconds);
  },
};

const codeOf = (cause: unknown): string | null =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : null;

/**
 * Remove a folder and all in it, trying again while the system says it is held
 * and the limit allows. A folder that is not there is removed. Any other
 * refusal ends at once.
 *
 * The retries are here because Bun's `rm` takes `maxRetries` and `retryDelay`
 * and does not use them.
 */
export const removeFolder = async (
  folder: string,
  { limitMs = DEFAULT_LIMIT_MS, system: standIns }: RemoveFolderOptions = {},
): Promise<Result<void, FolderNotRemovedError>> => {
  const system = { ...SYSTEM, ...standIns };
  const deadline = system.now() + limitMs;
  for (let attempt = 0; ; attempt += 1) {
    const removed = await Result.tryPromise({
      try: async () => {
        await system.remove(folder);
      },
      catch: (cause) =>
        new FolderNotRemovedError({
          message: "The folder could not be removed.",
          code: codeOf(cause),
          cause,
        }),
    });
    if (Result.isOk(removed)) {
      return Result.ok();
    }
    const { code } = removed.error;
    const left = deadline - system.now();
    if (code === null || !HELD_CODES.has(code) || left <= 0) {
      return Result.err(removed.error);
    }
    await system.wait(
      Math.min(
        left,
        backoffDelay(attempt, {
          baseMs: FIRST_WAIT_MS,
          maxMs: LONGEST_WAIT_MS,
        }),
      ),
    );
  }
};
