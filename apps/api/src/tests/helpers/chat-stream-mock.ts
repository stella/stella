import { panic } from "better-result";
import { afterEach, mock } from "bun:test";

import type { ChatTurnRun } from "@/api/handlers/chat/chat-turn-run";
import type { streamChat } from "@/api/handlers/chat/stream-chat";
import { sseResponse } from "@/api/lib/sse";
import { HELD_TEST_STREAM_BINDING } from "@/api/tests/helpers/sse-stream-binding";

/**
 * A dispatch-only stub still owns the handed-over run until teardown, or until
 * the test calls `settleRuns`: before it deletes the run's chat, say.
 */
export const createChatStreamMock = () => {
  const runs = new Set<ChatTurnRun>();
  const settleRuns = async () => {
    const handedOver = [...runs];
    // Forgotten first: a run that cannot settle fails its own test only.
    runs.clear();
    const settlements: Awaited<ChatTurnRun["settled"]>[] = [];
    for (const run of handedOver) {
      // No producer exists to observe cancellation and settle this run.
      await run.fail("provider-error", true);
      settlements.push(await run.settled);
    }
    if (settlements.some((settlement) => settlement !== "stored")) {
      panic("The chat stream mock could not settle its handed-over run");
    }
  };
  afterEach(settleRuns);
  const stream = mock(async ({ run }: Parameters<typeof streamChat>[0]) => {
    runs.add(run);
    const source = new ReadableStream<Uint8Array>({
      start: (controller) => controller.close(),
    });
    // Settle the source before handing reader ownership to the heartbeat.
    const reader = source.getReader();
    try {
      await reader.closed;
    } finally {
      reader.releaseLock();
    }
    return {
      type: "streaming",
      response: sseResponse(source, HELD_TEST_STREAM_BINDING),
    } as const;
  });
  return Object.assign(stream, { settleRuns });
};
