import { panic } from "better-result";
import { createRequire } from "node:module";

const { cache, resolve } = createRequire(import.meta.url);
const CHAT_TURN_RUN_MODULE = resolve("../../handlers/chat/chat-turn-run.ts");

/**
 * A test process runs many files, and its chat runs are the process's: a run
 * one file leaves open stops every later file that waits for all of them.
 * Called where a file gives up the shared test database, so the file that
 * left the run fails. A process that never loaded the runs has none, and is
 * not made to load them.
 */
export const assertNoOpenChatRuns = async (): Promise<void> => {
  if (cache[CHAT_TURN_RUN_MODULE] === undefined) {
    return;
  }
  const { processChatTurnOwnership } =
    await import("@/api/handlers/chat/chat-turn-run");
  const open = processChatTurnOwnership.runThreadIds();
  if (open.length > 0) {
    panic(
      `This file left chat runs open in threads ${open.join(", ")}; end them, or stub the stream with createChatStreamMock`,
    );
  }
};
