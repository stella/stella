import { EventType } from "@tanstack/ai";
import type { StreamChunk, TokenUsage } from "@tanstack/ai";
import { describe, expect, jest, mock, test } from "bun:test";

import { useFakeTimers } from "@stll/test-kit";

import { runEvalModelTurn } from "./model-turn";

type TextMessageContentChunk = Extract<
  StreamChunk,
  { type: "TEXT_MESSAGE_CONTENT" }
>;
type RunErrorChunk = Extract<StreamChunk, { type: "RUN_ERROR" }>;
type RunFinishedChunk = Extract<StreamChunk, { type: "RUN_FINISHED" }>;

const textChunk = (delta: string) =>
  ({
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: "msg-1",
    delta,
  }) satisfies TextMessageContentChunk;

const runErrorChunk = (message: string) =>
  ({ type: EventType.RUN_ERROR, message }) satisfies RunErrorChunk;

const runFinishedChunk = (usage: TokenUsage) =>
  ({
    type: EventType.RUN_FINISHED,
    runId: "run-1",
    threadId: "thread-1",
    usage,
  }) satisfies RunFinishedChunk;

describe("runEvalModelTurn", () => {
  test("a stream that yields partial text then throws: error is set, the partial text was delivered, and the timer was cleared", async () => {
    using _timers = useFakeTimers();
    const clearTimer = mock(clearTimeout);
    let finalText = "";

    async function* partialThenThrow() {
      yield textChunk("Hello ");
      yield textChunk("world");
      throw new Error("stream dropped mid-turn");
    }

    const result = await runEvalModelTurn({
      chat: () => partialThenThrow(),
      timeoutMs: 30_000,
      onChunk: (chunk) => {
        if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
          finalText += chunk.delta;
        }
      },
      clearTimer,
    });

    expect(result.error).toBe("stream dropped mid-turn");
    expect(finalText).toBe("Hello world");
    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a stream that completes: error is null and usage is captured", async () => {
    using _timers = useFakeTimers();
    const clearTimer = mock(clearTimeout);
    let finalText = "";
    const usage: TokenUsage = {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    };

    async function* completes() {
      yield textChunk("Hello");
      yield runFinishedChunk(usage);
    }

    const result = await runEvalModelTurn({
      chat: () => completes(),
      timeoutMs: 30_000,
      onChunk: (chunk) => {
        if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
          finalText += chunk.delta;
        }
      },
      clearTimer,
    });

    expect(result.error).toBeNull();
    expect(finalText).toBe("Hello");
    expect(result.usage).toEqual(usage);
    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a turn with tool round trips: usage sums every model step", async () => {
    using _timers = useFakeTimers();
    const clearTimer = mock(clearTimeout);

    async function* twoSteps() {
      yield runFinishedChunk({
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      });
      yield runFinishedChunk({
        promptTokens: 30,
        completionTokens: 2,
        totalTokens: 32,
      });
    }

    const result = await runEvalModelTurn({
      chat: () => twoSteps(),
      timeoutMs: 30_000,
      onChunk: () => {
        // Only the usage is under test.
      },
      clearTimer,
    });

    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(result.usage).toMatchObject({
      promptTokens: 40,
      completionTokens: 7,
      totalTokens: 47,
    });
  });

  test("a RUN_ERROR chunk: error is set from its message", async () => {
    using _timers = useFakeTimers();
    const clearTimer = mock(clearTimeout);

    async function* runErrors() {
      yield runErrorChunk("provider refused the request");
    }

    const result = await runEvalModelTurn({
      chat: () => runErrors(),
      timeoutMs: 30_000,
      onChunk: () => {
        // This eval scores nothing else on this turn.
      },
      clearTimer,
    });

    expect(result.error).toBe("provider refused the request");
    expect(result.usage).toBeNull();
    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  /**
   * The failure that reads as success: an adapter honouring the abort signal
   * ends its stream without throwing and without a RUN_ERROR, so a turn the
   * deadline killed used to come back with `error: null` and score as a model
   * that simply stopped calling tools.
   */
  test("a turn the deadline aborts reports the deadline, not silence", async () => {
    using _timers = useFakeTimers();
    const clearTimer = mock(clearTimeout);

    async function* neverFinishes(abortController: AbortController) {
      yield textChunk("thinking");
      await new Promise<void>((resolve) => {
        // The deadline can fire before the generator resumes; a listener
        // registered on an already-aborted signal never runs and the test
        // would hang instead of failing.
        if (abortController.signal.aborted) {
          resolve();
          return;
        }
        abortController.signal.addEventListener("abort", () => {
          resolve();
        });
      });
    }

    const pending = runEvalModelTurn({
      chat: (abortController) => neverFinishes(abortController),
      timeoutMs: 10, // timeout under test
      onChunk: () => {
        // The text is scored by the caller; this test is about the deadline.
      },
      clearTimer,
    });
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(10);
    const result = await pending;

    expect(result.error).toBe("model turn exceeded 10 ms and was aborted");
    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
