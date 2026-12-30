import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import type { ClientMessage } from "@/api/handlers/chat/message-page";
import {
  callerVisibleMessages,
  readerReplayChunk,
  readerStreamChunk,
  readerVisibleMessages,
} from "@/api/handlers/chat/thread-shares/reader-view";
import { createSafeId } from "@/api/lib/branded-types";
import { buildWireSnapshot } from "@/api/tests/helpers/chat-fixtures";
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

  test("a shared replay keeps the notice without the sender's review link", async () => {
    const notice = {
      signalId: createSafeId<"signal">(),
      provision: "§ 204",
      inForce: null,
      review: {
        skillId: createSafeId<"agentSkill">(),
        proposalId: createSafeId<"agentSkillProposal">(),
      },
    };
    const event = {
      type: EventType.TEXT_MESSAGE_END,
      messageId: "answer",
      metadata: { skillLawNotices: [notice] },
    } as const;
    expect(
      await readerReplayChunk(event, async (ids) => {
        expect(ids).toEqual([notice.signalId]);
        return await Promise.resolve([{ ...notice, review: null }]);
      }),
    ).toEqual({
      ...event,
      metadata: { skillLawNotices: [{ ...notice, review: null }] },
    });
    expect(
      await readerReplayChunk(event, async () => await Promise.resolve([])),
    ).toEqual({
      ...event,
      metadata: { skillLawNotices: undefined },
    });
    const snapshot = buildWireSnapshot([
      {
        id: "answer",
        role: "assistant",
        parts: [{ type: "text", content: "Answer" }],
        metadata: { skillLawNotices: [notice] },
      },
    ]);
    expect(snapshot.messages.at(0)?.metadata?.["skillLawNotices"]).toEqual([
      notice,
    ]);
    const projected = await readerReplayChunk(
      snapshot,
      async () => await Promise.resolve([]),
    );
    expect(projected).toEqual({
      ...snapshot,
      messages: snapshot.messages.map((message) => ({
        ...message,
        metadata: { ...message.metadata, skillLawNotices: undefined },
      })),
    });
    expect(notice.review.proposalId).toBeDefined();
  });

  test("what a run asked its sender stays out of a reader's stream and its snapshot", async () => {
    const metadata = {
      localRunRequests: [{ requestId: "request-1", ask: { paths: ["/x"] } }],
      localRunNotices: [{ kind: "agent_notice" }],
      localRunSilence: "silent",
      unknownToThisReader: true,
      turnTiming: null,
      tanstack: { model: "model" },
    };
    const shown = { turnTiming: null, tanstack: { model: "model" } };
    const none = async () => await Promise.resolve([]);
    for (const type of [
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_END,
      EventType.REASONING_MESSAGE_END,
    ] as const) {
      const event = asTestRaw<StreamChunk>({
        type,
        messageId: "answer",
        metadata,
      });
      expect(await readerReplayChunk(event, none)).toEqual(
        asTestRaw<StreamChunk>({ type, messageId: "answer", metadata: shown }),
      );
    }
    const snapshot = buildWireSnapshot([
      {
        id: "answer",
        role: "assistant",
        parts: [{ type: "text", content: "Answer" }],
        metadata,
      },
    ]);
    const read = await readerReplayChunk(snapshot, none);
    expect(JSON.stringify(read)).not.toMatch(
      /localRunRequests|localRunNotices|localRunSilence|unknownToThisReader/u,
    );
    expect(JSON.stringify(read)).toContain("Answer");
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

  test("a reader learns the number of the version an answer rests on, not the version a question was asked on", async () => {
    const versionId = createSafeId<"entityVersion">();
    const question = {
      id: createSafeId<"chatMessage">(),
      role: "user",
      metadata: { askedOnVersion: { versionId, versionNumber: 2 } },
      parts: [{ type: "text", content: "Kdo opravuje střechu?" }],
    };
    const answer = {
      id: createSafeId<"chatMessage">(),
      role: "assistant",
      metadata: { answeredFromVersion: 2 },
      parts: [{ type: "text", content: "Nájemce." }],
    };
    const seen = readerVisibleMessages([
      asTestRaw<ClientMessage>(question),
      asTestRaw<ClientMessage>(answer),
    ]);
    expect(seen.map(({ metadata }) => metadata)).toEqual([
      {},
      { answeredFromVersion: 2 },
    ]);

    const live = asTestRaw<StreamChunk>({
      type: EventType.TEXT_MESSAGE_END,
      messageId: answer.id,
      metadata: { ...answer.metadata, ...question.metadata },
    });
    expect(await readerReplayChunk(live, async () => [])).toEqual(
      asTestRaw<StreamChunk>({
        type: EventType.TEXT_MESSAGE_END,
        messageId: answer.id,
        metadata: answer.metadata,
      }),
    );
  });

  test("in a shared thread a turn's approval prompt reaches only its sender, the owner included among the others", () => {
    const answerTo = (sender: string) => ({
      createdAt: "2026-11-02T08:31:00.000Z",
      edited: false,
      id: createSafeId<"chatMessage">(),
      metadata: {
        turnOutcome: { type: "awaiting-user" },
        resumeSnapshot: { resumeState: { threadId: "thread", runId: sender } },
      },
      parts: [{ type: "text", content: "Smím smazat koncept?" }],
      revision: 0,
      role: "assistant",
    });
    const owners = answerTo("owner");
    const coworkers = answerTo("coworker");
    const messages = [owners, coworkers].map((message) =>
      asTestRaw<ClientMessage>(message),
    );
    const person = (id: string) => ({
      type: "member" as const,
      id,
      name: id,
      image: null,
    });
    const authorship = {
      type: "members" as const,
      owner: person("owner"),
      authors: [
        {
          messageId: owners.id,
          author: person("owner"),
          edit: null,
          rewrite: null,
        },
        {
          messageId: coworkers.id,
          author: person("coworker"),
          edit: null,
          rewrite: null,
        },
      ],
    };
    const promptsSeenBy = (callerId: string) =>
      callerVisibleMessages({ authorship, callerId, messages }).map(
        ({ metadata }) => metadata?.resumeSnapshot !== undefined,
      );

    expect(promptsSeenBy("owner")).toEqual([true, false]);
    expect(promptsSeenBy("coworker")).toEqual([false, true]);
    expect(promptsSeenBy("reader")).toEqual([false, false]);
    // A thread shared with no one is its owner's alone, whole: the page is
    // the very messages it was read as, byte for byte.
    const privatePage = callerVisibleMessages({
      authorship: { type: "owner" },
      callerId: "owner",
      messages,
    });
    expect(
      privatePage.every((message, index) => message === messages[index]),
    ).toBe(true);
    expect(JSON.stringify(privatePage)).toBe(JSON.stringify(messages));
    // In the shared thread the owner's own answer is as whole as before.
    expect(
      callerVisibleMessages({ authorship, callerId: "owner", messages }).at(0),
    ).toBe(messages.at(0));
  });
});
