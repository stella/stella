import { afterEach, describe, expect, jest, test } from "bun:test";

import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { type HarnessEvent, harnessSessionId } from "./events";
import { HarnessTurnLifecycle } from "./turn-lifecycle";

/** A harness process that exits as soon as it is asked to. */
const process = () => {
  const exited = Promise.resolve({ exitCode: 0, signal: null });
  return {
    exited,
    closeInput: () => undefined,
    kill: async () => await exited,
  };
};

/** A lifecycle whose turn's events are collected as they come. */
const lifecycleWith = (
  retryStallMs: number,
  silenceMs?: number,
  silence: { silentNoticeMs?: number; clock?: () => number } = {},
) => {
  const lifecycle = new HarnessTurnLifecycle<ReturnType<typeof process>>({
    gracePeriodMs: 10,
    detached: () => undefined,
    name: "test-turn",
    retryStallMs,
    ...(silenceMs === undefined ? {} : { silenceMs }),
    ...silence,
  });
  lifecycle.attach(process());
  const turn = lifecycle.turn({
    respond: () => {
      throw new Error("no interaction in this test");
    },
    steer: () => {
      throw new Error("no interaction in this test");
    },
    interrupt: async () => {
      await Promise.resolve();
    },
  });
  const events: HarnessEvent[] = [];
  const done = (async () => {
    for await (const event of turn.events) {
      events.push(event);
    }
  })();
  return { lifecycle, events, done };
};

afterEach(() => {
  restoreRealTimers();
});

const RETRY: HarnessEvent = {
  type: "notice",
  notice: { kind: "retrying", attempt: 1, maxAttempts: 5 },
};

describe("a turn whose harness keeps retrying the provider", () => {
  test("ends as stalled when nothing else happens for the window", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(30_000);
    lifecycle.emit(RETRY);
    jest.advanceTimersByTime(20_000);
    lifecycle.emit(RETRY);
    jest.advanceTimersByTime(10_000);
    await done;
    expect(events.at(-1)).toEqual({
      type: "turn.failed",
      failure: {
        type: "retry_stalled",
        message: "The harness kept retrying the provider without progress.",
      },
    });
  });

  test("keeps going when the harness makes progress after a retry", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(30_000);
    lifecycle.emit(RETRY);
    lifecycle.emit({ type: "text.delta", messageId: "m", delta: "Back" });
    // Past the window, which the progress disarmed.
    jest.advanceTimersByTime(60_000);
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    await done;
    expect(events.map(({ type }) => type)).toEqual([
      "notice",
      "text.delta",
      "turn.completed",
    ]);
  });

  test("a config warning during a retry is no progress, and no retry of its own", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(30_000);
    lifecycle.emit(RETRY);
    jest.advanceTimersByTime(20_000);
    lifecycle.emit({ type: "notice", notice: { kind: "config_warning" } });
    jest.advanceTimersByTime(10_000);
    await done;
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      failure: { type: "retry_stalled" },
    });
  });

  test("a config warning alone arms no retry window", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(30_000);
    lifecycle.emit({ type: "notice", notice: { kind: "config_warning" } });
    jest.advanceTimersByTime(40_000);
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    await done;
    expect(events.at(-1)?.type).toBe("turn.completed");
  });
});

const SILENCE_MS = 60_000;

const UNANSWERED = {
  type: "turn.failed",
  failure: {
    type: "request_unanswered",
    message:
      "The model provider did not answer for too long. The connection or a proxy in front of it may be down.",
  },
} as const;

const toolCall = { id: "call-1", name: "Bash", input: {} };

describe("the messages of a turn", () => {
  const delta = (messageId: string, words: string): HarnessEvent => ({
    type: "text.delta",
    messageId,
    delta: words,
  });
  const whole = (messageId: string, text: string): HarnessEvent => ({
    type: "text.completed",
    messageId,
    text,
  });

  test("a message that comes whole ends the one still being written", async () => {
    const { lifecycle, events, done } = lifecycleWith(30_000);
    lifecycle.emit(delta("m-1", "Reading every lea"));
    lifecycle.emit(whole("m-2", "Only the garage."));
    expect(lifecycle.openMessage).toBeNull();
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    await done;
    expect(events.slice(0, -1)).toEqual([
      delta("m-1", "Reading every lea"),
      whole("m-1", "Reading every lea"),
      whole("m-2", "Only the garage."),
    ]);
  });

  test("an empty message is none: it opens nothing and ends nothing but itself", async () => {
    const { lifecycle, events, done } = lifecycleWith(30_000);
    lifecycle.emit(delta("m-1", ""));
    expect(lifecycle.openMessage).toBeNull();
    lifecycle.emit(delta("m-2", "Only "));
    lifecycle.emit(whole("m-1", ""));
    expect(lifecycle.openMessage).toBe("m-2");
    lifecycle.emit(whole("m-2", ""));
    expect(lifecycle.openMessage).toBeNull();
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    await done;
    expect(events.slice(0, -1)).toEqual([
      delta("m-2", "Only "),
      whole("m-2", "Only "),
    ]);
  });

  test("a message that ended says nothing more, and leaves the next one open", async () => {
    const { lifecycle, events, done } = lifecycleWith(30_000);
    lifecycle.emit(delta("m-1", "Reading every lea"));
    lifecycle.endMessage();
    lifecycle.emit(delta("m-2", "Only "));
    lifecycle.emit(delta("m-1", "se."));
    lifecycle.emit(whole("m-1", "Reading every lease."));
    expect(lifecycle.openMessage).toBe("m-2");
    lifecycle.emit(whole("m-2", "Only the garage."));
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    await done;
    expect(events.slice(0, -1)).toEqual([
      delta("m-1", "Reading every lea"),
      whole("m-1", "Reading every lea"),
      delta("m-2", "Only "),
      whole("m-2", "Only the garage."),
    ]);
  });
});

describe("a turn whose model request goes unanswered", () => {
  test("ends as unanswered once the harness is silent for the window", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(
      10 * SILENCE_MS,
      SILENCE_MS,
    );
    lifecycle.emit({
      type: "session.started",
      sessionId: harnessSessionId("session-1"),
      continuation: { type: "fresh" },
    });
    jest.advanceTimersByTime(SILENCE_MS);
    await done;
    expect(events.at(-1)).toEqual(UNANSWERED);
  });

  test("keeps going while the harness writes anything", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(
      10 * SILENCE_MS,
      SILENCE_MS,
    );
    lifecycle.heard();
    for (let step = 0; step < 5; step += 1) {
      jest.advanceTimersByTime(SILENCE_MS - 1);
      lifecycle.heard();
    }
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    jest.advanceTimersByTime(10 * SILENCE_MS);
    await done;
    expect(events.map(({ type }) => type)).toEqual(["turn.completed"]);
  });

  test("never counts the time a tool runs, and counts again once it ends", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(
      10 * SILENCE_MS,
      SILENCE_MS,
    );
    lifecycle.emit({ type: "tool.started", toolCall });
    jest.advanceTimersByTime(5 * SILENCE_MS);
    lifecycle.emit({
      type: "tool.completed",
      toolCall,
      result: { status: "succeeded", content: "" },
    });
    jest.advanceTimersByTime(SILENCE_MS);
    await done;
    // Silence while the tool ran would have ended the turn before its result.
    expect(events.map(({ type }) => type)).toEqual([
      "tool.started",
      "tool.completed",
      "turn.failed",
    ]);
    expect(events.at(-1)).toEqual(UNANSWERED);
  });

  test("never counts the time an approval waits on the member", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(
      10 * SILENCE_MS,
      SILENCE_MS,
    );
    lifecycle.emit({
      type: "approval.requested",
      request: {
        requestId: "approval-1",
        kind: "command",
        toolCall,
        paths: [],
        fields: [],
        grants: [],
        lasting: null,
        toolNamedBy: "harness",
        reason: null,
        options: [],
      },
    });
    jest.advanceTimersByTime(5 * SILENCE_MS);
    lifecycle.emit({ type: "interaction.resolved", requestId: "approval-1" });
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    await done;
    expect(events.map(({ type }) => type)).toEqual([
      "approval.requested",
      "interaction.resolved",
      "turn.completed",
    ]);
  });

  test("leaves a retrying harness to the retry window", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(
      3 * SILENCE_MS,
      SILENCE_MS,
    );
    lifecycle.heard();
    lifecycle.emit(RETRY);
    jest.advanceTimersByTime(3 * SILENCE_MS);
    await done;
    // The retry window, longer than the silence one, ended the turn.
    expect(events.map(({ type }) => type)).toEqual(["notice", "turn.failed"]);
    expect(events.at(-1)).toMatchObject({
      failure: { type: "retry_stalled" },
    });
  });

  test("a stop in progress ends the turn as interrupted, not unanswered", async () => {
    jest.useFakeTimers();
    const { lifecycle, events, done } = lifecycleWith(
      10 * SILENCE_MS,
      SILENCE_MS,
    );
    lifecycle.heard();
    const stopping = lifecycle.interrupt(async () => {
      await Promise.resolve();
      return true;
    });
    jest.advanceTimersByTime(2 * SILENCE_MS);
    lifecycle.exited({ exitCode: null, signal: "SIGTERM" });
    await stopping;
    await done;
    expect(events.map(({ type }) => type)).toEqual(["turn.interrupted"]);
  });
});

const said = (status: "silent" | "over"): HarnessEvent => ({
  type: "notice",
  notice: { kind: "silent", status },
});

describe("a harness that goes silent", () => {
  const NOTICE_MS = SILENCE_MS / 5;
  const words: HarnessEvent = {
    type: "text.delta",
    messageId: "m-1",
    delta: "The lease",
  };
  const started: HarnessEvent = {
    type: "session.started",
    sessionId: harnessSessionId("session-1"),
    continuation: { type: "fresh" },
  };
  const silentTurn = (clock?: () => number) => {
    jest.useFakeTimers();
    return lifecycleWith(10 * SILENCE_MS, SILENCE_MS, {
      silentNoticeMs: NOTICE_MS,
      ...(clock === undefined ? {} : { clock }),
    });
  };

  test("says so once, and the turn still ends when it would have", async () => {
    const { lifecycle, events, done } = silentTurn();
    lifecycle.emit(started);
    jest.advanceTimersByTime(SILENCE_MS - 1);
    expect(lifecycle.ended).toBe(false);
    // The notice is no sign of life: it does not start the limit over.
    jest.advanceTimersByTime(1);
    expect(lifecycle.ended).toBe(true);
    await done;
    expect(events).toEqual([started, said("silent"), said("over"), UNANSWERED]);
  });

  test("is heard again before what it says next, and may go silent again", async () => {
    const { lifecycle, events, done } = silentTurn();
    lifecycle.emit(started);
    jest.advanceTimersByTime(NOTICE_MS);
    lifecycle.emit(words);
    jest.advanceTimersByTime(NOTICE_MS);
    // Something that makes no event of its own.
    lifecycle.heard();
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    await done;
    expect(events).toEqual([
      started,
      said("silent"),
      said("over"),
      words,
      said("silent"),
      said("over"),
      { type: "turn.completed", usage: null, boundary: null },
    ]);
  });

  test("is not called silent while a tool runs, a question waits, a retry is on or a stop is on its way", async () => {
    const holds: ((
      lifecycle: ReturnType<typeof silentTurn>["lifecycle"],
    ) => void)[] = [
      (lifecycle) => lifecycle.emit({ type: "tool.started", toolCall }),
      (lifecycle) =>
        lifecycle.emit({
          type: "approval.requested",
          request: {
            requestId: "approval-1",
            kind: "command",
            toolCall,
            paths: [],
            fields: [],
            grants: [],
            lasting: null,
            toolNamedBy: "harness",
            reason: null,
            options: [],
          },
        }),
      (lifecycle) => lifecycle.emit(RETRY),
      (lifecycle) => {
        // Bookkeeping and a warning during a retry leave it on.
        lifecycle.emit(RETRY);
        lifecycle.heard();
        lifecycle.emit({ type: "notice", notice: { kind: "config_warning" } });
      },
      (lifecycle) => {
        void lifecycle.interrupt(async () => await new Promise(() => {}));
      },
      (lifecycle) =>
        lifecycle.emit({ type: "turn.completed", usage: null, boundary: null }),
    ];
    for (const hold of holds) {
      const { lifecycle, events, done } = silentTurn();
      lifecycle.emit(started);
      hold(lifecycle);
      jest.advanceTimersByTime(2 * SILENCE_MS);
      lifecycle.emit({ type: "turn.interrupted" });
      await done;
      expect(events).not.toContainEqual(said("silent"));
      restoreRealTimers();
    }
  });

  test("a stop ends the silence at once", async () => {
    const { lifecycle, events, done } = silentTurn();
    lifecycle.emit(started);
    jest.advanceTimersByTime(NOTICE_MS);
    void lifecycle.interrupt(async () => await new Promise(() => {}));
    lifecycle.emit({ type: "turn.interrupted" });
    await done;
    expect(events).toEqual([
      started,
      said("silent"),
      said("over"),
      { type: "turn.interrupted" },
    ]);
  });

  test("a computer that slept neither calls it silent nor ends the turn as it wakes", async () => {
    let now = 0;
    const { lifecycle, events, done } = silentTurn(() => now);
    lifecycle.emit(started);
    jest.advanceTimersByTime(NOTICE_MS - 1);
    now = 100 * SILENCE_MS;
    jest.advanceTimersByTime(NOTICE_MS - 1);
    expect(lifecycle.ended).toBe(false);
    lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
    await done;
    expect(events).toEqual([
      started,
      { type: "turn.completed", usage: null, boundary: null },
    ]);
  });
});
