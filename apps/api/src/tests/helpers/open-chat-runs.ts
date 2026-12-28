import { TaggedError } from "better-result";
import { createRequire } from "node:module";

import type {
  ChatTurnOwnership,
  ChatTurnRun,
} from "@/api/handlers/chat/chat-turn-run";

const { cache, resolve } = createRequire(import.meta.url);
const CHAT_TURN_RUN_MODULE = resolve("../../handlers/chat/chat-turn-run.ts");

/** Below the 5 s a test hook has by default. */
const SETTLE_LIMIT_MS = 2000;

/**
 * The process's chat runs, or none in a process that never loaded them: it is
 * not made to load them.
 */
const loadedOwnership = async (): Promise<ChatTurnOwnership | undefined> => {
  if (cache[CHAT_TURN_RUN_MODULE] === undefined) {
    return undefined;
  }
  const { processChatTurnOwnership } =
    await import("@/api/handlers/chat/chat-turn-run");
  return processChatTurnOwnership;
};

class OpenChatRunsError extends TaggedError("OpenChatRunsError")<{
  message: string;
}> {}

/**
 * A test process runs many files, and its chat runs are the process's: a run
 * one file leaves open stops every later file that waits for all of them.
 * `start` when a file takes the shared test database and `end` when it gives
 * it up: a run started in between that is still open once it had its time to
 * settle is reported and no longer tracked, so only its own file fails.
 */
export const createOpenChatRunWatch = () => {
  let earlier: ReadonlySet<ChatTurnRun> = new Set();

  const start = async (): Promise<void> => {
    const ownership = await loadedOwnership();
    earlier = new Set(ownership?.openRuns());
  };

  const end = async (): Promise<void> => {
    const ownership = await loadedOwnership();
    if (ownership === undefined) {
      return;
    }
    const ownOpenRuns = () =>
      ownership.openRuns().filter((run) => !earlier.has(run));
    const settling = ownOpenRuns();
    if (settling.length === 0) {
      return;
    }
    const limit = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => limit.resolve(undefined), SETTLE_LIMIT_MS);
    await Promise.race([
      Promise.allSettled(settling.map(async (run) => await run.settled)),
      limit.promise,
    ]);
    clearTimeout(timer);

    const open = ownOpenRuns();
    if (open.length === 0) {
      return;
    }
    for (const run of open) {
      ownership.release(run);
    }
    const threads = open.map(({ threadId }) => threadId).join(", ");
    // Fails the file beside whatever else failed. A throw would replace the
    // failure of a test that releases its database in a `finally`.
    reportError(
      new OpenChatRunsError({
        message: `This file left chat runs open in threads ${threads}; end them, or stub the stream with createChatStreamMock`,
      }),
    );
  };

  return { start, end };
};
