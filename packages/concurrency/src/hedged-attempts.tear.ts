import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import { hedgedAttempts, type HedgedAttemptsFailure } from "./hedged-attempts";

const MAX_RETRIES = 2;

type SimulatedLostError = {
  readonly kind: "lost";
  readonly attemptId: number;
};

type SimulatedEndedError = {
  readonly kind: "ended";
  readonly attemptId: number;
};

const isSimulatedLost = (error: unknown): error is SimulatedLostError =>
  typeof error === "object" &&
  error !== null &&
  "kind" in error &&
  error.kind === "lost";

type PendingAttempt = {
  attemptId: number;
  resolve: (answer: string) => void;
  reject: (error: SimulatedLostError | SimulatedEndedError) => void;
};

type PendingHedgeWait = {
  waitId: number;
  aborted: boolean;
  resolve: () => void;
};

type SettlementEvent =
  | { kind: "answered"; value: string }
  | { kind: "ended"; attemptId: number }
  | { kind: "lost"; attemptId: number };

type HedgedHarness = {
  startedCount: number;
  nextWaitId: number;
  pendingAttempts: PendingAttempt[];
  pendingWaits: PendingHedgeWait[];
  answersDelivered: string[];
  lateAnswers: string[];
  settlementHistory: SettlementEvent[];
  settled: boolean;
  winner: string | null;
  failure: { type: "lost" | "ended"; errorAttemptId: number | null } | null;
  lastLostAttemptId: number | null;
  endedAttemptId: number | null;
};

type Act =
  | { op: "answer"; attemptId: number }
  | { op: "lose"; attemptId: number }
  | { op: "end"; attemptId: number }
  | { op: "fireHedge"; waitId: number };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  startedCount: number;
  pendingAttemptIds: number[];
  pendingWaitIds: number[];
  answersDelivered: string[];
  lateAnswers: string[];
  settlementHistory: SettlementEvent[];
  settled: boolean;
  winner: string | null;
  failure: { type: "lost" | "ended"; errorAttemptId: number | null } | null;
  lastLostAttemptId: number | null;
  endedAttemptId: number | null;
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
};

const extractAttemptId = (error: unknown): number | null =>
  typeof error === "object" &&
  error !== null &&
  "attemptId" in error &&
  typeof error.attemptId === "number"
    ? error.attemptId
    : null;

const hedgedHost = host<HedgedHarness, Act, Reply, Snap>({
  open: async () => {
    const h: HedgedHarness = {
      startedCount: 0,
      nextWaitId: 1,
      pendingAttempts: [],
      pendingWaits: [],
      answersDelivered: [],
      lateAnswers: [],
      settlementHistory: [],
      settled: false,
      winner: null,
      failure: null,
      lastLostAttemptId: null,
      endedAttemptId: null,
    };

    const runPromise = hedgedAttempts<string>({
      maxRetries: MAX_RETRIES,
      hedgeAfterMs: 100,
      isLost: isSimulatedLost,
      onLateAnswer: (late) => {
        h.lateAnswers.push(late);
      },
      wait: async (_ms, signal) => {
        if (signal.aborted) {
          return;
        }
        const waitId = h.nextWaitId++;
        const { promise, resolve } = Promise.withResolvers<undefined>();
        const entry: PendingHedgeWait = {
          waitId,
          aborted: false,
          resolve: () => resolve(undefined),
        };
        h.pendingWaits.push(entry);
        signal.addEventListener(
          "abort",
          () => {
            entry.aborted = true;
            const idx = h.pendingWaits.indexOf(entry);
            if (idx !== -1) {
              h.pendingWaits.splice(idx, 1);
            }
            resolve(undefined);
          },
          { once: true },
        );
        await promise;
      },
      attempt: async () => {
        const attemptId = ++h.startedCount;
        return await new Promise<string>((resolve, reject) => {
          h.pendingAttempts.push({ attemptId, resolve, reject });
        });
      },
    }).then((result) => {
      h.settled = true;
      if (result.isOk()) {
        h.winner = result.value;
      } else {
        const fail: HedgedAttemptsFailure = result.error;
        h.failure = {
          type: fail.type,
          errorAttemptId: extractAttemptId(fail.error),
        };
      }
      return undefined;
    });

    await flushMicrotasks();
    await Promise.race([runPromise, Promise.resolve()]);
    return h;
  },
  act: async (h, a) => {
    if (a.op === "fireHedge") {
      const idx = h.pendingWaits.findIndex((w) => w.waitId === a.waitId);
      if (idx === -1) {
        return { op: "fireHedge", ok: false };
      }
      const [entry] = h.pendingWaits.splice(idx, 1);
      entry?.resolve();
      await flushMicrotasks();
      return { op: "fireHedge", ok: true };
    }

    const idx = h.pendingAttempts.findIndex((p) => p.attemptId === a.attemptId);
    if (idx === -1) {
      return { op: a.op, ok: false };
    }
    const [attempt] = h.pendingAttempts.splice(idx, 1);
    if (attempt === undefined) {
      return { op: a.op, ok: false };
    }

    if (a.op === "answer") {
      const value = `ans-${attempt.attemptId}`;
      h.answersDelivered.push(value);
      h.settlementHistory.push({ kind: "answered", value });
      attempt.resolve(value);
    } else if (a.op === "lose") {
      h.lastLostAttemptId = attempt.attemptId;
      h.settlementHistory.push({ kind: "lost", attemptId: attempt.attemptId });
      attempt.reject({ kind: "lost", attemptId: attempt.attemptId });
    } else {
      h.endedAttemptId = attempt.attemptId;
      h.settlementHistory.push({ kind: "ended", attemptId: attempt.attemptId });
      attempt.reject({ kind: "ended", attemptId: attempt.attemptId });
    }
    await flushMicrotasks();
    return { op: a.op, ok: true };
  },
  observe: (h) => ({
    startedCount: h.startedCount,
    pendingAttemptIds: h.pendingAttempts.map((p) => p.attemptId),
    pendingWaitIds: h.pendingWaits
      .filter((w) => !w.aborted)
      .map((w) => w.waitId),
    answersDelivered: [...h.answersDelivered],
    lateAnswers: [...h.lateAnswers],
    settlementHistory: [...h.settlementHistory],
    settled: h.settled,
    winner: h.winner,
    failure: h.failure === null ? null : { ...h.failure },
    lastLostAttemptId: h.lastLostAttemptId,
    endedAttemptId: h.endedAttemptId,
  }),
  close: async (h) => {
    for (const w of [...h.pendingWaits]) {
      w.resolve();
    }
    h.pendingWaits.length = 0;
    for (const p of [...h.pendingAttempts]) {
      p.reject({ kind: "lost", attemptId: p.attemptId });
    }
    h.pendingAttempts.length = 0;
    await flushMicrotasks();
  },
});

export default test<Act, Record<string, never>, { hedged: typeof hedgedHost }>({
  id: "hedged-attempts",
  maxSteps: 14,
  concurrency: 3,
  hosts: { hedged: hedgedHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.hedged;
    const out: Choice<Act>[] = [];
    for (const attemptId of snap.pendingAttemptIds) {
      out.push(choice<Act>({ op: "answer", attemptId }, 3));
      out.push(choice<Act>({ op: "lose", attemptId }, 3));
      out.push(choice<Act>({ op: "end", attemptId }, 2));
    }
    for (const waitId of snap.pendingWaitIds) {
      out.push(choice<Act>({ op: "fireHedge", waitId }, 3));
    }
    return out;
  },
  act(w, a) {
    w.hosts.hedged.send(a);
  },
  check(w) {
    const snap = w.snapshots.hedged;

    // Attempt budget: never more than 1 + maxRetries attempts started.
    assert(
      snap.startedCount <= 1 + MAX_RETRIES,
      "attempt-budget",
      `started ${snap.startedCount} attempts, exceeding budget ${1 + MAX_RETRIES}`,
    );

    if (snap.settled) {
      // No leaked hedge wait timers after settlement.
      expect(snap.pendingWaitIds.length, "no-leaked-hedge-waits").toEqual(0);

      // Every delivered answer is accounted for exactly once: either the winner or in lateAnswers.
      const accounted = [
        ...(snap.winner === null ? [] : [snap.winner]),
        ...snap.lateAnswers,
      ].toSorted();
      expect(accounted, "all-answers-accounted-once").toEqual(
        [...snap.answersDelivered].toSorted(),
      );

      const firstDecisive = snap.settlementHistory.find(
        (ev) => ev.kind === "answered" || ev.kind === "ended",
      );
      if (firstDecisive?.kind === "answered") {
        expect(snap.winner, "first-decisive-answer-wins").toEqual(
          firstDecisive.value,
        );
        expect(snap.failure, "no-failure-with-winner").toEqual(null);
      } else if (firstDecisive?.kind === "ended") {
        expect(snap.winner, "no-winner-when-ended").toEqual(null);
        expect(snap.failure?.type, "first-decisive-end-wins").toEqual("ended");
        expect(snap.failure?.errorAttemptId, "ended-error-identity").toEqual(
          firstDecisive.attemptId,
        );
      } else {
        expect(snap.winner, "no-winner-when-all-lost").toEqual(null);
        expect(snap.failure?.type, "all-lost-failure-type").toEqual("lost");
        expect(snap.failure?.errorAttemptId, "last-loss-identity").toEqual(
          snap.lastLostAttemptId,
        );
        expect(snap.startedCount, "lost-exhausted-retries").toEqual(
          1 + MAX_RETRIES,
        );
        expect(
          snap.pendingAttemptIds.length,
          "lost-waited-all-pending",
        ).toEqual(0);
      }
    }
  },
});
