import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import type { ClientMessage } from "@/api/handlers/chat/message-page";
import {
  readerStreamChunk,
  readerVisibleMessages,
} from "@/api/handlers/chat/thread-shares/reader-view";
import { createSafeId } from "@/api/lib/branded-types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

describe("what a reader of a shared thread receives", () => {
  test("an event kind the reader view does not know is dropped, not passed", () => {
    // A log written by a newer producer can hold a kind this build has no
    // entry for: it never reaches a reader.
    const unknown = asTestRaw<StreamChunk>({
      type: "OWNER_SESSION_STATE",
      value: { pendingApproval: "approval-1" },
    });
    expect(readerStreamChunk(unknown)).toBeNull();
  });

  test("named events and application state never reach a reader; the answer's text does", () => {
    const text: StreamChunk = {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "answer",
      delta: "Nájem trvá do roku 2031.",
    };
    expect(readerStreamChunk(text)).toBe(text);
    expect(
      readerStreamChunk({
        type: EventType.CUSTOM,
        name: "approval-requested",
        value: { toolCallId: "call-1" },
      }),
    ).toBeNull();
    expect(
      readerStreamChunk({
        type: EventType.STATE_SNAPSHOT,
        snapshot: { queue: ["Další otázka"] },
      }),
    ).toBeNull();
  });

  test("a run's end reaches a reader as its identity alone", () => {
    expect(
      readerStreamChunk(
        asTestRaw<StreamChunk>({
          type: EventType.RUN_FINISHED,
          threadId: "thread",
          runId: "run",
          outcome: {
            type: "interrupt",
            interrupts: [{ id: "approval-1", reason: "tool_approval" }],
          },
          usage: {
            promptTokens: 1200,
            completionTokens: 80,
            totalTokens: 1280,
          },
        }),
      ),
    ).toEqual({
      type: EventType.RUN_FINISHED,
      threadId: "thread",
      runId: "run",
    });
  });

  test("a reader's message keeps only the metadata picked for readers", () => {
    const message = {
      createdAt: "2026-11-02T08:31:00.000Z",
      edited: false,
      id: createSafeId<"chatMessage">(),
      metadata: {
        turnOutcome: { type: "awaiting-user" },
        turnTiming: null,
        resumeSnapshot: {
          resumeState: { threadId: "thread", runId: "run" },
        },
        turnSpend: { costMicros: 1200 },
        usage: { inputTokens: 1200, outputTokens: 80 },
        localRunFilesNotShared: ["smlouvy/najem.docx"],
      },
      parts: [{ type: "text", content: "Nájem trvá do roku 2031." }],
      revision: 0,
      role: "assistant",
    };
    const [seen] = readerVisibleMessages([asTestRaw<ClientMessage>(message)]);
    expect(seen).toEqual(
      asTestRaw<ClientMessage>({
        ...message,
        metadata: { turnOutcome: { type: "awaiting-user" }, turnTiming: null },
      }),
    );
  });
});
