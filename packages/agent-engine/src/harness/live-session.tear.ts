import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { Result } from "better-result";

import { harnessSessionId } from "./events";
import {
  BackgroundTasks,
  keepLiveSession,
  type KeptSession,
} from "./live-session";
import type { HarnessExit } from "./turn-lifecycle";

type LiveSessionHarness = {
  background: BackgroundTasks;
  kept: KeptSession;
  takenCount: number;
  notifications: number[];
  stopBgCalls: number;
  stopBgResolved: boolean;
  resolveStopBg: (() => void) | null;
  rejectStopBg: ((error: Error) => void) | null;
  closeInputCalls: number;
  closeInputBeforeStopBgDone: number;
  killCalls: number;
  exited: boolean;
  resolveExit: ((exit: HarnessExit) => void) | null;
  endedResolved: boolean;
  endCallCount: number;
  endResolvedCount: number;
  detachedErrors: number;
  trackedPromises: Promise<unknown>[];
};

type Act =
  | { op: "setBg"; count: 0 | 1 | 2; unread: 0 | 1 }
  | { op: "take" }
  | { op: "end" }
  | { op: "finishStopBg"; ok: boolean }
  | { op: "exitProcess" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  backgroundCount: number;
  backgroundDone: boolean;
  status: "open" | "ended";
  reportedTasks: number;
  takenCount: number;
  notifications: number[];
  stopBgCalls: number;
  stopBgPending: boolean;
  stopBgResolved: boolean;
  closeInputCalls: number;
  closeInputBeforeStopBgDone: number;
  killCalls: number;
  exited: boolean;
  endedResolved: boolean;
  endCallCount: number;
  endResolvedCount: number;
  detachedErrors: number;
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
};

const liveSessionHost = host<LiveSessionHarness, Act, Reply, Snap>({
  open: () => {
    const background = new BackgroundTasks();
    background.set(2);

    const exitResolvers = Promise.withResolvers<HarnessExit>();

    const state: Omit<LiveSessionHarness, "background" | "kept"> = {
      takenCount: 0,
      notifications: [],
      stopBgCalls: 0,
      stopBgResolved: false,
      resolveStopBg: null,
      rejectStopBg: null,
      closeInputCalls: 0,
      closeInputBeforeStopBgDone: 0,
      killCalls: 0,
      exited: false,
      resolveExit: exitResolvers.resolve,
      endedResolved: false,
      endCallCount: 0,
      endResolvedCount: 0,
      detachedErrors: 0,
      trackedPromises: [],
    };

    const kept = keepLiveSession({
      harness: "codex",
      sessionId: harnessSessionId("sess-1"),
      process: {
        exited: exitResolvers.promise,
        closeInput: () => {
          state.closeInputCalls += 1;
          if (!state.stopBgResolved) {
            state.closeInputBeforeStopBgDone += 1;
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
      },
      background,
      // Large deterministic grace period; stopBackground and exited are driven explicitly.
      gracePeriodMs: 60_000,
      stopBackground: async () => {
        state.stopBgCalls += 1;
        await new Promise<void>((resolve, reject) => {
          state.resolveStopBg = () => {
            state.stopBgResolved = true;
            state.resolveStopBg = null;
            state.rejectStopBg = null;
            resolve();
          };
          state.rejectStopBg = (err) => {
            state.stopBgResolved = true;
            state.resolveStopBg = null;
            state.rejectStopBg = null;
            reject(err);
          };
        });
      },
      sessionLost: () => null,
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
    });

    const h: LiveSessionHarness = {
      background,
      kept,
      get takenCount() {
        return state.takenCount;
      },
      set takenCount(v: number) {
        state.takenCount = v;
      },
      notifications: state.notifications,
      get stopBgCalls() {
        return state.stopBgCalls;
      },
      set stopBgCalls(v: number) {
        state.stopBgCalls = v;
      },
      get stopBgResolved() {
        return state.stopBgResolved;
      },
      set stopBgResolved(v: boolean) {
        state.stopBgResolved = v;
      },
      get resolveStopBg() {
        return state.resolveStopBg;
      },
      set resolveStopBg(v: (() => void) | null) {
        state.resolveStopBg = v;
      },
      get rejectStopBg() {
        return state.rejectStopBg;
      },
      set rejectStopBg(v: ((error: Error) => void) | null) {
        state.rejectStopBg = v;
      },
      get closeInputCalls() {
        return state.closeInputCalls;
      },
      set closeInputCalls(v: number) {
        state.closeInputCalls = v;
      },
      get closeInputBeforeStopBgDone() {
        return state.closeInputBeforeStopBgDone;
      },
      set closeInputBeforeStopBgDone(v: number) {
        state.closeInputBeforeStopBgDone = v;
      },
      get killCalls() {
        return state.killCalls;
      },
      set killCalls(v: number) {
        state.killCalls = v;
      },
      get exited() {
        return state.exited;
      },
      set exited(v: boolean) {
        state.exited = v;
      },
      get resolveExit() {
        return state.resolveExit;
      },
      set resolveExit(v: ((exit: HarnessExit) => void) | null) {
        state.resolveExit = v;
      },
      get endedResolved() {
        return state.endedResolved;
      },
      set endedResolved(v: boolean) {
        state.endedResolved = v;
      },
      get endCallCount() {
        return state.endCallCount;
      },
      set endCallCount(v: number) {
        state.endCallCount = v;
      },
      get endResolvedCount() {
        return state.endResolvedCount;
      },
      set endResolvedCount(v: number) {
        state.endResolvedCount = v;
      },
      get detachedErrors() {
        return state.detachedErrors;
      },
      set detachedErrors(v: number) {
        state.detachedErrors = v;
      },
      trackedPromises: state.trackedPromises,
    };

    kept.session.watch((count) => {
      state.notifications.push(count);
    });
    state.trackedPromises.push(
      kept.session.ended.then(() => {
        state.endedResolved = true;
        return true;
      }),
    );

    return h;
  },
  act: async (h, a) => {
    if (a.op === "setBg") {
      h.background.set(a.count, a.unread);
      await flushMicrotasks();
      return { op: "setBg", ok: true };
    }

    if (a.op === "take") {
      const ok = h.kept.take();
      if (ok) {
        h.takenCount += 1;
      }
      await flushMicrotasks();
      return { op: "take", ok };
    }

    if (a.op === "end") {
      h.endCallCount += 1;
      h.trackedPromises.push(
        h.kept.session.end().then(() => {
          h.endResolvedCount += 1;
          return true;
        }),
      );
      await flushMicrotasks();
      return { op: "end", ok: true };
    }

    if (a.op === "finishStopBg") {
      if (a.ok && h.resolveStopBg !== null) {
        h.resolveStopBg();
        await flushMicrotasks();
        return { op: "finishStopBg", ok: true };
      }
      if (!a.ok && h.rejectStopBg !== null) {
        h.rejectStopBg(new TypeError("stop-bg-failed"));
        await flushMicrotasks();
        return { op: "finishStopBg", ok: true };
      }
      return { op: "finishStopBg", ok: false };
    }

    if (!h.exited && h.resolveExit !== null) {
      h.exited = true;
      const resolve = h.resolveExit;
      h.resolveExit = null;
      resolve({ exitCode: 0, signal: null });
      await flushMicrotasks();
      return { op: "exitProcess", ok: true };
    }
    return { op: "exitProcess", ok: false };
  },
  observe: (h) => ({
    backgroundCount: h.background.count,
    backgroundDone: h.background.done,
    status: h.kept.session.status,
    reportedTasks: h.kept.session.backgroundTasks,
    takenCount: h.takenCount,
    notifications: [...h.notifications],
    stopBgCalls: h.stopBgCalls,
    stopBgPending: h.resolveStopBg !== null,
    stopBgResolved: h.stopBgResolved,
    closeInputCalls: h.closeInputCalls,
    closeInputBeforeStopBgDone: h.closeInputBeforeStopBgDone,
    killCalls: h.killCalls,
    exited: h.exited,
    endedResolved: h.endedResolved,
    endCallCount: h.endCallCount,
    endResolvedCount: h.endResolvedCount,
    detachedErrors: h.detachedErrors,
  }),
  close: async (h) => {
    if (h.resolveStopBg !== null) {
      h.resolveStopBg();
    }
    if (!h.exited && h.resolveExit !== null) {
      h.exited = true;
      const resolve = h.resolveExit;
      h.resolveExit = null;
      resolve({ exitCode: 0, signal: null });
    }
    await flushMicrotasks();
  },
});

export default test<
  Act,
  Record<string, never>,
  { live: typeof liveSessionHost }
>({
  id: "harness-live-session",
  maxSteps: 14,
  concurrency: 3,
  hosts: { live: liveSessionHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.live;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "setBg", count: 0, unread: 0 }, 2),
      choice<Act>({ op: "setBg", count: 0, unread: 1 }, 2),
      choice<Act>({ op: "setBg", count: 1, unread: 0 }, 2),
      choice<Act>({ op: "setBg", count: 1, unread: 1 }, 1),
      choice<Act>({ op: "setBg", count: 2, unread: 0 }, 1),
      choice<Act>({ op: "take" }, 3),
      choice<Act>({ op: "end" }, 3),
    ];
    if (snap.stopBgPending) {
      out.push(choice<Act>({ op: "finishStopBg", ok: true }, 4));
      out.push(choice<Act>({ op: "finishStopBg", ok: false }, 2));
    }
    if (!snap.exited) {
      out.push(choice<Act>({ op: "exitProcess" }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.live.send(a);
  },
  check(w) {
    const snap = w.snapshots.live;

    // Never leaks unhandled rejections into detached().
    expect(snap.detachedErrors, "no-detached-errors").toEqual(0);

    // At most one caller can take ownership of the live session.
    assert(
      snap.takenCount <= 1,
      "at-most-one-take",
      `take() succeeded ${snap.takenCount} times`,
    );

    // stopBackground and closeInput each run at most once.
    assert(
      snap.stopBgCalls <= 1,
      "stop-bg-at-most-once",
      `stopBackground called ${snap.stopBgCalls} times`,
    );
    assert(
      snap.closeInputCalls <= 1,
      "close-input-at-most-once",
      `closeInput called ${snap.closeInputCalls} times`,
    );

    // closeInput never runs before stopBackground settles.
    expect(
      snap.closeInputBeforeStopBgDone,
      "close-input-after-stop-bg",
    ).toEqual(0);

    // Once taken, the session never stops background tasks or closes/kills the process.
    if (snap.takenCount === 1) {
      expect(snap.stopBgCalls, "taken-never-stops-bg").toEqual(0);
      expect(snap.closeInputCalls, "taken-never-closes-input").toEqual(0);
      expect(snap.killCalls, "taken-never-kills").toEqual(0);
    }

    // Watchers never receive consecutive duplicate counts.
    for (let i = 1; i < snap.notifications.length; i += 1) {
      assert(
        snap.notifications[i] !== snap.notifications[i - 1],
        "no-duplicate-notifications",
        `duplicate consecutive notification ${String(snap.notifications[i])}`,
      );
    }

    // Once exited: ended resolves, reportedTasks is 0, and if not taken, final notification is 0.
    if (snap.exited) {
      expect(snap.endedResolved, "exited-resolves-ended").toEqual(true);
      expect(snap.reportedTasks, "exited-reports-zero-tasks").toEqual(0);
      if (snap.takenCount === 0) {
        const last = snap.notifications.at(-1);
        expect(last, "exited-notifies-zero").toEqual(0);
      }
    }

    // It ends when asked to, when its process exits, or when neither work nor
    // an unread result is left, and for nothing else.
    if (snap.takenCount === 0 && !snap.exited && snap.endCallCount === 0) {
      if (snap.backgroundDone) {
        expect(snap.status, "done-ends").toEqual("ended");
      }
      if (snap.status === "open") {
        expect(snap.stopBgCalls, "open-never-stops-bg").toEqual(0);
        expect(snap.reportedTasks, "open-reports-tasks").toEqual(
          snap.backgroundCount,
        );
      }
    }

    // Once ending has started, reportedTasks is 0.
    if (snap.stopBgCalls > 0) {
      expect(snap.reportedTasks, "ending-reports-zero-tasks").toEqual(0);
    }

    // Liveness: end() resolves immediately when taken, or once stopBackground + exit both settle.
    if (snap.takenCount === 1 || (snap.stopBgResolved && snap.exited)) {
      expect(snap.endResolvedCount, "end-calls-resolve").toEqual(
        snap.endCallCount,
      );
    }
  },
});
