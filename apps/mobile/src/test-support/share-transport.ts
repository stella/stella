import { panic } from "better-result";

import { fetchWithTimeout } from "@/connection/http";
import { sendChatMessage } from "@/state/chat-stream";

/** Keep the real envelope, stream reader and turn callback. No session headers
 * or files cross into the fixture. The device reports the turn only after the
 * writes scheduled by its acceptance callback have drained. */
export const sendToFixture =
  (origin: string, settled: () => Promise<unknown>): typeof sendChatMessage =>
  async (input) => {
    if (
      input.text !== `Question ${input.threadId}` ||
      (input.files?.length ?? 0) > 0 ||
      input.matterId !== undefined
    ) {
      return panic("Use a fresh global draft and the journey's question");
    }
    let accepted: string | undefined;
    const result = await sendChatMessage({
      ...input,
      fetch: async (url, init) => {
        if (
          new URL(url).pathname !== "/v1/chat" ||
          init.method !== "POST" ||
          init.body === undefined
        ) {
          return panic("Expected a chat send");
        }
        return await input.fetch(`${origin}/v1/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: init.body,
          signal: init.signal,
        });
      },
      onTurn: (turn) => {
        input.onTurn(turn);
        accepted = turn;
      },
    });
    if (accepted !== undefined) {
      await settled();
      await fetchWithTimeout(
        fetch,
        `${origin}/settled`,
        {
          method: "POST",
          body: accepted,
        },
        5000,
      );
    }
    return result;
  };
