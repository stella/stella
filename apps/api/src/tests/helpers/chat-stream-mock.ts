import { panic } from "better-result";
import { afterEach, mock } from "bun:test";

import { chatSafePromptText } from "@/api/handlers/chat/chat-prompt";
import { processChatTurnOwnership } from "@/api/handlers/chat/chat-turn-run";
import type { ChatTurnRun } from "@/api/handlers/chat/chat-turn-run";
import type { streamChat } from "@/api/handlers/chat/stream-chat";
import {
  guardModelSystemPrompt,
  matterIdsWithheldFrom,
} from "@/api/lib/chat/model-ingress-guard";
import { sseResponse } from "@/api/lib/sse";
import { HELD_TEST_STREAM_BINDING } from "@/api/tests/helpers/sse-stream-binding";

type StreamChat = typeof streamChat;

/** An open response whose generation has already ended. */
const respondWithClosedStream: StreamChat = async () => {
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
  };
};

/**
 * A dispatch-only stub still owns the handed-over run until teardown, or until
 * the test calls `settleRuns`: before it deletes the run's chat, say. A test
 * that scripts the generation passes its own `respond`; the run is this
 * stub's to end either way.
 */
export const createChatStreamMock = (
  respond: StreamChat = respondWithClosedStream,
) => {
  const runs = new Set<ChatTurnRun>();
  const settleRuns = async () => {
    const handedOver = [...runs];
    // Forgotten first: a run that cannot settle fails its own test only.
    runs.clear();
    const settlements: Awaited<ChatTurnRun["settled"]>[] = [];
    for (const run of handedOver) {
      // A scripted generation may have failed its run, which ended it.
      if (processChatTurnOwnership.run(run.execution.executionId) === run) {
        // No producer exists to observe cancellation and settle this run.
        await run.fail("provider-error", true);
      }
      settlements.push(await run.settled);
    }
    if (settlements.some((settlement) => settlement !== "stored")) {
      panic("The chat stream mock could not settle its handed-over run");
    }
  };
  afterEach(settleRuns);
  const stream = mock<StreamChat>(async (props) => {
    runs.add(props.run);
    // The stub replaces the module the guard runs in, so it applies it: a send
    // the real stream refuses is refused here too.
    guardModelSystemPrompt({
      system: `${chatSafePromptText(props.systemSafe)}${props.systemUntrusted}`,
      workspaceIds: matterIdsWithheldFrom(
        props.place.type === "computer"
          ? { type: "local_run", scopedMatterIds: props.scopedMatterIds }
          : { type: "cloud" },
        props.tenantWorkspaceIds,
      ),
    });
    return await respond(props);
  });
  return Object.assign(stream, { settleRuns });
};
