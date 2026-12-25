import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  chatMessageContentFromMessage,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { clientMessageFromPageRow } from "@/api/handlers/chat/message-page";
import { presentStoredHistory } from "@/api/handlers/chat/stream-message-identity";
import { releasedTurnHistory } from "@/api/handlers/chat/turns/released-history";
import type {
  ChatTurnOutcome,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { THREAD_ID, TURN_ID } from "@/api/tests/helpers/fake-local-computer";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const message = ({
  outcome,
  role,
  text,
}: {
  outcome?: ChatTurnOutcome;
  role: "assistant" | "user";
  text: string;
}) =>
  toPersistableChatMessage({
    id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    parts: [{ type: "text", content: text }],
    role,
    ...(outcome === undefined ? {} : { metadata: { turnOutcome: outcome } }),
  });

const historyOf = (
  messages: PersistableChatMessage[],
  answer: PersistableChatMessage,
) =>
  releasedTurnHistory({
    history: { existingIds: new Set(messages.map(({ id }) => id)), messages },
    member: {
      recordAuditEvent: async () => {},
      safeDb: createScopedDbMock({}).safeDb,
    },
    turn: {
      execution: { id: TURN_ID, executionId: "execution" },
      owningAssistantMessage: answer,
      sendMode: null,
      threadId: THREAD_ID,
      userId: toSafeId<"user">("user_bound"),
      workspaceId: null,
    },
  });

describe("releasedTurnHistory", () => {
  test("snapshots keep the answer the turn's question superseded, without opening with it again", async () => {
    const earlier = message({ role: "assistant", text: "Earlier." });
    const superseded = message({
      outcome: { reason: "superseded", type: "cancelled" },
      role: "assistant",
      text: "Asked first.",
    });
    const question = message({ role: "user", text: "Something else." });
    const answer = message({ role: "assistant", text: "So far" });
    const messages = [earlier, superseded, question, answer];
    const history = historyOf(messages, answer);

    const text: StreamChunk = {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: answer.id,
      delta: ".",
    };
    const shown: StreamChunk[] = [];
    for await (const chunk of presentStoredHistory({
      history: {
        ...history,
        loadServed: async () =>
          await Promise.resolve(
            Result.ok(
              new Map(
                [earlier, superseded, question].map((stored) => [
                  stored.id,
                  clientMessageFromPageRow(
                    {
                      content: chatMessageContentFromMessage(stored),
                      createdAt: new Date(0),
                      id: stored.id,
                      revision: 0,
                      role: stored.role,
                    },
                    new Map(),
                  ),
                ]),
              ),
            ),
          ),
      },
      source: (async function* (): AsyncIterable<StreamChunk> {
        yield text;
        yield {
          type: EventType.MESSAGES_SNAPSHOT,
          messages: messages.map((entry) => ({
            ...entry,
            content: "",
            role: "assistant" as const,
          })),
        };
      })(),
    })) {
      shown.push(chunk);
    }

    expect(shown.at(0)).toEqual(text);
    expect(shown).toHaveLength(2);
    const snapshot = shown.at(1);
    expect(
      snapshot?.type === EventType.MESSAGES_SNAPSHOT
        ? snapshot.messages.map(({ id }) => id)
        : [],
    ).toEqual([superseded.id, answer.id]);
  });

  test("names no message when the question superseded none", () => {
    const stopped = message({
      outcome: { reason: "user-stop", type: "cancelled" },
      role: "assistant",
      text: "Stopped.",
    });
    const question = message({ role: "user", text: "Something else." });
    const answer = message({ role: "assistant", text: "So far" });

    expect(
      historyOf([stopped, question, answer], answer).rewrittenBefore,
    ).toEqual([]);
  });
});
