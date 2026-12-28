import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { Result } from "better-result";

import type { HarnessLiveSession, HarnessTurn } from "./adapter";
import { type HarnessEvent, harnessSessionId } from "./events";
import { type HarnessExit, HarnessTurnLifecycle } from "./turn-lifecycle";

type FakeClient = {
  readonly exited: Promise<HarnessExit>;
  closeInput: () => void;
  kill: () => Promise<HarnessExit>;
};

type TurnState = {
  events: HarnessEvent[];
  streamClosed: boolean;
  handedInputs: string[];
  /** The inputs handed over when the harness's own turn last ended. */
  handedAtNativeEnd: string[];
  steerEndedErrors: number;
  keepCalls: number;
  keepReturnsSession: boolean;
  keptEndCalls: number;
  stopBgCalls: number;
  closeInputCalls: number;
  killCalls: number;
  releaseCount: number;
  releasedSessions: number;
  disposeCount: number;
  exited: boolean;
  resolveExit: ((exit: HarnessExit) => void) | null;
  resolveInterruptReq: ((accepted: boolean) => void) | null;
  detachedErrors: number;
  /** Text events without a word that opened a message or ended another one. */
  emptyMessages: number;
  trackedPromises: Promise<unknown>[];
};

type TurnHarness = {
  lifecycle: HarnessTurnLifecycle<FakeClient>;
  turn: HarnessTurn;
  state: TurnState;
};

type MessageId = "m1" | "m2" | "m3";

type Act =
  | { op: "steer"; inputId: "in-1" | "in-2" }
  | {
      op: "settleInput";
      inputId: "in-1" | "in-2";
      status: "accepted" | "rejected";
    }
  | { op: "nativeTurnEnds" }
  | { op: "emitDelta"; messageId: MessageId; delta: string }
  | { op: "emitText"; messageId: MessageId; text: string }
  | { op: "endMessage" }
  | { op: "emitComplete" }
  | { op: "emitFail" }
  | { op: "interrupt" }
  | { op: "answerInterrupt"; accepted: boolean }
  | { op: "processExit" }
  | { op: "release" }
  | { op: "dispose" };

/** What a harness says a message reads once it ended it itself. */
const WHOLE_TEXT = "whole";

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  ended: boolean;
  interrupting: boolean;
  events: HarnessEvent[];
  streamClosed: boolean;
  handedInputs: string[];
  handedAtNativeEnd: string[];
  steerEndedErrors: number;
  keepCalls: number;
  keptEndCalls: number;
  stopBgCalls: number;
  closeInputCalls: number;
  killCalls: number;
  releaseCount: number;
  releasedSessions: number;
  disposeCount: number;
  exited: boolean;
  interruptReqPending: boolean;
  detachedErrors: number;
  emptyMessages: number;
  openMessage: string | null;
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

const isTerminalEvent = (event: HarnessEvent): boolean =>
  event.type === "turn.completed" ||
  event.type === "turn.interrupted" ||
  event.type === "turn.failed";

const turnLifecycleHost = host<TurnHarness, Act, Reply, Snap>({
  open: () => {
    const exitResolvers = Promise.withResolvers<HarnessExit>();

    const state: TurnState = {
      events: [],
      streamClosed: false,
      handedInputs: [],
      handedAtNativeEnd: [],
      steerEndedErrors: 0,
      keepCalls: 0,
      keepReturnsSession: true,
      keptEndCalls: 0,
      stopBgCalls: 0,
      closeInputCalls: 0,
      killCalls: 0,
      releaseCount: 0,
      releasedSessions: 0,
      disposeCount: 0,
      exited: false,
      resolveExit: exitResolvers.resolve,
      resolveInterruptReq: null,
      detachedErrors: 0,
      emptyMessages: 0,
      trackedPromises: [],
    };

    const fakeKeptSession: HarnessLiveSession = {
      harness: "codex",
      sessionId: harnessSessionId("sess-turn-1"),
      status: "open",
      backgroundTasks: 1,
      watch: () => undefined,
      ended: exitResolvers.promise.then(() => undefined),
      end: async () => {
        state.keptEndCalls += 1;
        await Promise.resolve();
      },
      sessionLost: () => null,
    };

    const lifecycle = new HarnessTurnLifecycle<FakeClient>({
      gracePeriodMs: 60_000,
      retryStallMs: 60_000,
      silenceMs: 60_000,
      name: "tear-turn",
      detached: (op) => {
        if (op instanceof Promise) {
          state.trackedPromises.push(
            Result.tryPromise(async () => {
              await op;
            }).then((res) => {
              if (Result.isError(res)) {
                state.detachedErrors += 1;
              }
              return res;
            }),
          );
        }
      },
      background: {
        keep: async () => {
          state.keepCalls += 1;
          return await Promise.resolve(
            state.keepReturnsSession ? fakeKeptSession : null,
          );
        },
        stopBackground: async () => {
          state.stopBgCalls += 1;
          await Promise.resolve();
        },
      },
    });

    const client: FakeClient = {
      exited: exitResolvers.promise,
      closeInput: () => {
        state.closeInputCalls += 1;
        if (!state.exited && state.resolveExit !== null) {
          state.exited = true;
          const resolve = state.resolveExit;
          state.resolveExit = null;
          resolve({ exitCode: 0, signal: null });
        }
      },
      kill: async () => {
        state.killCalls += 1;
        if (!state.exited && state.resolveExit !== null) {
          state.exited = true;
          const resolve = state.resolveExit;
          state.resolveExit = null;
          resolve({ exitCode: null, signal: "SIGKILL" });
        }
        return await exitResolvers.promise;
      },
    };
    lifecycle.attach(client);

    const turn = lifecycle.turn({
      respond: () => Result.ok(),
      steer: (input) => {
        state.handedInputs.push(input.inputId);
      },
      interrupt: async () => {
        await lifecycle.interrupt(
          async () =>
            await new Promise<boolean>((resolve) => {
              state.resolveInterruptReq = (accepted) => {
                state.resolveInterruptReq = null;
                resolve(accepted);
              };
            }),
        );
      },
    });

    state.trackedPromises.push(
      (async () => {
        for await (const ev of turn.events) {
          state.events.push(ev);
        }
        state.streamClosed = true;
      })(),
    );

    return { lifecycle, turn, state };
  },
  act: async ({ lifecycle, turn, state }, a) => {
    if (a.op === "steer") {
      const res = await turn.steer({
        inputId: a.inputId,
        text: "follow-up",
      });
      if (Result.isError(res)) {
        state.steerEndedErrors += 1;
      }
      await flushMicrotasks();
      return { op: "steer", ok: true };
    }

    if (a.op === "settleInput") {
      lifecycle.settleInput(a.inputId, a.status);
      await flushMicrotasks();
      return { op: "settleInput", ok: true };
    }

    if (a.op === "nativeTurnEnds") {
      state.handedAtNativeEnd = [...state.handedInputs];
      lifecycle.rejectInputs();
      await flushMicrotasks();
      return { op: "nativeTurnEnds", ok: true };
    }

    if (a.op === "emitDelta") {
      const { messageId, delta } = a;
      const open = lifecycle.openMessage;
      lifecycle.emit({ type: "text.delta", messageId, delta });
      if (delta === "" && lifecycle.openMessage !== open) {
        state.emptyMessages += 1;
      }
      await flushMicrotasks();
      return { op: "emitDelta", ok: true };
    }

    if (a.op === "emitText") {
      const { messageId, text } = a;
      const open = lifecycle.openMessage;
      lifecycle.emit({ type: "text.completed", messageId, text });
      if (text === "" && open !== messageId && lifecycle.openMessage !== open) {
        state.emptyMessages += 1;
      }
      await flushMicrotasks();
      return { op: "emitText", ok: true };
    }

    if (a.op === "endMessage") {
      lifecycle.endMessage();
      await flushMicrotasks();
      return { op: "endMessage", ok: true };
    }

    if (a.op === "emitComplete") {
      lifecycle.emit({ type: "turn.completed", usage: null, boundary: null });
      await flushMicrotasks();
      return { op: "emitComplete", ok: true };
    }

    if (a.op === "emitFail") {
      lifecycle.emit({
        type: "turn.failed",
        failure: { type: "protocol_violation", message: "bad frame" },
      });
      await flushMicrotasks();
      return { op: "emitFail", ok: true };
    }

    if (a.op === "interrupt") {
      state.trackedPromises.push(turn.interrupt());
      await flushMicrotasks();
      return { op: "interrupt", ok: true };
    }

    if (a.op === "answerInterrupt") {
      if (state.resolveInterruptReq === null) {
        return { op: "answerInterrupt", ok: false };
      }
      state.resolveInterruptReq(a.accepted);
      await flushMicrotasks();
      return { op: "answerInterrupt", ok: true };
    }

    if (a.op === "processExit") {
      if (state.exited || state.resolveExit === null) {
        return { op: "processExit", ok: false };
      }
      state.exited = true;
      const resolve = state.resolveExit;
      state.resolveExit = null;
      const exit: HarnessExit = { exitCode: 1, signal: null };
      resolve(exit);
      lifecycle.exited(exit);
      await flushMicrotasks();
      return { op: "processExit", ok: true };
    }

    if (a.op === "release") {
      state.releaseCount += 1;
      state.trackedPromises.push(
        turn.release().then((sess) => {
          if (sess !== null) {
            state.releasedSessions += 1;
          }
          return true;
        }),
      );
      await flushMicrotasks();
      return { op: "release", ok: true };
    }

    state.disposeCount += 1;
    state.trackedPromises.push(turn.dispose());
    await flushMicrotasks();
    return { op: "dispose", ok: true };
  },
  observe: ({ lifecycle, state }) => ({
    ended: lifecycle.ended,
    interrupting: lifecycle.interrupting,
    events: [...state.events],
    streamClosed: state.streamClosed,
    handedInputs: [...state.handedInputs],
    handedAtNativeEnd: [...state.handedAtNativeEnd],
    steerEndedErrors: state.steerEndedErrors,
    keepCalls: state.keepCalls,
    keptEndCalls: state.keptEndCalls,
    stopBgCalls: state.stopBgCalls,
    closeInputCalls: state.closeInputCalls,
    killCalls: state.killCalls,
    releaseCount: state.releaseCount,
    releasedSessions: state.releasedSessions,
    disposeCount: state.disposeCount,
    exited: state.exited,
    interruptReqPending: state.resolveInterruptReq !== null,
    detachedErrors: state.detachedErrors,
    emptyMessages: state.emptyMessages,
    openMessage: lifecycle.openMessage,
  }),
  close: async ({ turn, state }) => {
    if (state.resolveInterruptReq !== null) {
      state.resolveInterruptReq(false);
    }
    await turn.dispose();
    if (!state.exited && state.resolveExit !== null) {
      state.exited = true;
      const resolve = state.resolveExit;
      state.resolveExit = null;
      resolve({ exitCode: 0, signal: null });
    }
    await flushMicrotasks();
  },
});

export default test<
  Act,
  Record<string, never>,
  { turn: typeof turnLifecycleHost }
>({
  id: "harness-turn-lifecycle",
  maxSteps: 14,
  concurrency: 3,
  hosts: { turn: turnLifecycleHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.turn;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "steer", inputId: "in-1" }, 3),
      choice<Act>({ op: "steer", inputId: "in-2" }, 2),
      choice<Act>(
        { op: "settleInput", inputId: "in-1", status: "accepted" },
        2,
      ),
      choice<Act>(
        { op: "settleInput", inputId: "in-2", status: "rejected" },
        2,
      ),
      choice<Act>({ op: "nativeTurnEnds" }, 1),
      choice<Act>({ op: "emitDelta", messageId: "m1", delta: "a" }, 2),
      choice<Act>({ op: "emitDelta", messageId: "m1", delta: "b" }, 2),
      choice<Act>({ op: "emitDelta", messageId: "m2", delta: "c" }, 2),
      choice<Act>({ op: "emitDelta", messageId: "m3", delta: "d" }, 1),
      choice<Act>({ op: "emitText", messageId: "m1", text: WHOLE_TEXT }, 1),
      choice<Act>({ op: "emitText", messageId: "m2", text: WHOLE_TEXT }, 1),
      choice<Act>({ op: "emitText", messageId: "m3", text: WHOLE_TEXT }, 1),
      choice<Act>({ op: "emitDelta", messageId: "m2", delta: "" }, 1),
      choice<Act>({ op: "emitText", messageId: "m1", text: "" }, 1),
      choice<Act>({ op: "emitText", messageId: "m2", text: "" }, 1),
      choice<Act>({ op: "endMessage" }, 2),
      choice<Act>({ op: "emitComplete" }, 2),
      choice<Act>({ op: "emitFail" }, 1),
      choice<Act>({ op: "interrupt" }, 2),
      choice<Act>({ op: "release" }, 2),
      choice<Act>({ op: "dispose" }, 2),
    ];
    if (snap.interruptReqPending) {
      out.push(choice<Act>({ op: "answerInterrupt", accepted: true }, 2));
      out.push(choice<Act>({ op: "answerInterrupt", accepted: false }, 3));
    }
    if (!snap.exited) {
      out.push(choice<Act>({ op: "processExit" }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.turn.send(a);
  },
  check(w) {
    const snap = w.snapshots.turn;

    // Never leaks detached promise errors.
    expect(snap.detachedErrors, "no-detached-errors").toEqual(0);

    // At most one terminal event is ever emitted, and it must be the last event.
    const terminalIndices: number[] = [];
    for (let i = 0; i < snap.events.length; i += 1) {
      const ev = snap.events.at(i);
      if (ev !== undefined && isTerminalEvent(ev)) {
        terminalIndices.push(i);
      }
    }
    assert(
      terminalIndices.length <= 1,
      "at-most-one-terminal-event",
      `saw ${terminalIndices.length} terminal events`,
    );
    if (terminalIndices.length === 1) {
      expect(terminalIndices.at(0), "terminal-event-is-last").toEqual(
        snap.events.length - 1,
      );
      expect(snap.streamClosed, "terminal-closes-stream").toEqual(true);
    }

    // Every inputId is handed to the session at most once (idempotent steer).
    const uniqueHanded = new Set(snap.handedInputs);
    expect(uniqueHanded.size, "steer-handed-at-most-once").toEqual(
      snap.handedInputs.length,
    );

    // Every settled input appears at most once in input.settled events.
    const settledIds: string[] = [];
    for (const ev of snap.events) {
      if (ev.type === "input.settled") {
        settledIds.push(ev.inputId);
      }
    }
    expect(new Set(settledIds).size, "input-settled-at-most-once").toEqual(
      settledIds.length,
    );

    // An input the harness had not read when its own turn ended is handed back then.
    for (const id of snap.handedAtNativeEnd) {
      assert(
        settledIds.includes(id),
        "unread-input-settled-with-its-turn",
        `input ${id} outlived the harness's turn`,
      );
    }

    // Once the turn has ended, every handed input has been settled before the terminal event.
    if (snap.ended) {
      for (const id of snap.handedInputs) {
        assert(
          settledIds.includes(id),
          "handed-input-settled-before-end",
          `handed input ${id} was never settled before turn ended`,
        );
      }
    }

    // An empty message is none: it opens nothing and ends nothing but itself.
    expect(snap.emptyMessages, "empty-message-is-none").toEqual(0);

    // One message is written at a time: it ends once, before the next one
    // begins or comes whole, with the harness's own text or exactly the words
    // that streamed.
    let openId: string | null = null;
    let streamed = "";
    const endedIds = new Set<string>();
    for (const ev of snap.events) {
      if (ev.type !== "text.delta" && ev.type !== "text.completed") {
        continue;
      }
      expect(endedIds.has(ev.messageId), "message-ends-once").toEqual(false);
      openId ??= ev.messageId;
      expect(ev.messageId, "message-ends-before-the-next").toEqual(openId);
      if (ev.type === "text.delta") {
        streamed += ev.delta;
        continue;
      }
      assert(
        (ev.text === streamed && streamed !== "") || ev.text === WHOLE_TEXT,
        "message-ends-with-its-words",
        `streamed ${streamed}, ended ${ev.text}`,
      );
      endedIds.add(ev.messageId);
      openId = null;
      streamed = "";
    }
    if (!snap.ended) {
      expect(snap.openMessage, "open-message-is-the-unended-one").toEqual(
        openId,
      );
    }

    // A kept live session is handed out by release() at most once, and never both released and ended by dispose().
    assert(
      snap.releasedSessions <= 1,
      "at-most-one-release",
      `release() returned a kept session ${snap.releasedSessions} times`,
    );
    assert(
      snap.keptEndCalls <= 1,
      "kept-session-ended-at-most-once",
      `kept.end() called ${snap.keptEndCalls} times`,
    );
    assert(
      snap.releasedSessions + snap.keptEndCalls <= 1,
      "release-and-dispose-mutually-exclusive",
      `both released (${snap.releasedSessions}) and disposed (${snap.keptEndCalls}) the kept session`,
    );

    // Interrupted turns never keep a background live session.
    if (snap.interrupting) {
      expect(snap.keepCalls, "interrupted-never-keeps-background").toEqual(0);
    }
  },
});
