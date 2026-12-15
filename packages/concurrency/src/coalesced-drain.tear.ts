import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import { createCoalescedDrain } from "./coalesced-drain";

type SimulatedDrainFailure = {
  readonly kind: "simulated-drain-failure";
  readonly runId: number;
};

const isSimulatedDrainFailure = (
  value: unknown,
): value is SimulatedDrainFailure =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  value.kind === "simulated-drain-failure";

type ActiveRun = {
  runId: number;
  resolve: () => void;
  reject: (err: SimulatedDrainFailure) => void;
};

type TrackedTicket = {
  ticketId: number;
  minExpectedRunCount: number;
  settled: "pending" | "fulfilled" | "rejected";
  settledAtRunCount: number | null;
};

type DrainHarness = {
  drain: () => { readonly completion: Promise<void> };
  activeRuns: ActiveRun[];
  maxConcurrentRuns: number;
  startedRunCount: number;
  completedRunCount: number;
  runOutcomes: ("fulfilled" | "rejected")[];
  nextTicketId: number;
  tickets: TrackedTicket[];
  settlementFailures: number;
};

type Act =
  { op: "request" } | { op: "finishRun"; outcome: "fulfilled" | "rejected" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  activeRunCount: number;
  maxConcurrentRuns: number;
  startedRunCount: number;
  completedRunCount: number;
  runOutcomes: ("fulfilled" | "rejected")[];
  settlementFailures: number;
  tickets: {
    ticketId: number;
    minExpectedRunCount: number;
    settled: "pending" | "fulfilled" | "rejected";
    settledAtRunCount: number | null;
  }[];
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

const drainHost = host<DrainHarness, Act, Reply, Snap>({
  open: () => {
    const h: DrainHarness = {
      drain: () => ({ completion: Promise.resolve() }),
      activeRuns: [],
      maxConcurrentRuns: 0,
      startedRunCount: 0,
      completedRunCount: 0,
      runOutcomes: [],
      nextTicketId: 1,
      tickets: [],
      settlementFailures: 0,
    };
    h.drain = createCoalescedDrain(
      async () => {
        const runId = ++h.startedRunCount;
        const { promise, resolve, reject } = Promise.withResolvers<undefined>();
        h.activeRuns.push({
          runId,
          resolve: () => resolve(undefined),
          reject,
        });
        if (h.activeRuns.length > h.maxConcurrentRuns) {
          h.maxConcurrentRuns = h.activeRuns.length;
        }
        await promise;
      },
      {
        onSettlementFailure: () => {
          h.settlementFailures += 1;
        },
      },
    );
    return h;
  },
  act: async (h, a) => {
    if (a.op === "request") {
      const ticketId = h.nextTicketId++;
      // If a run is already active, this request coalesces into the *next* run.
      const minExpectedRunCount =
        h.completedRunCount + (h.activeRuns.length > 0 ? 2 : 1);
      const rec: TrackedTicket = {
        ticketId,
        minExpectedRunCount,
        settled: "pending",
        settledAtRunCount: null,
      };
      h.tickets.push(rec);
      const ticket = h.drain();
      const observed = Promise.allSettled([ticket.completion]).then(
        ([outcome]) => {
          const error: unknown =
            outcome.status === "rejected" ? outcome.reason : undefined;
          rec.settled =
            outcome.status === "rejected" && isSimulatedDrainFailure(error)
              ? "rejected"
              : "fulfilled";
          rec.settledAtRunCount = h.completedRunCount;
          return undefined;
        },
      );
      await flushMicrotasks();
      await Promise.race([observed, Promise.resolve()]);
      return { op: "request", ok: true };
    }
    const run = h.activeRuns.shift();
    if (run === undefined) {
      return { op: "finishRun", ok: false };
    }
    h.completedRunCount += 1;
    h.runOutcomes.push(a.outcome);
    if (a.outcome === "fulfilled") {
      run.resolve();
    } else {
      run.reject({
        kind: "simulated-drain-failure",
        runId: run.runId,
      });
    }
    await flushMicrotasks();
    return { op: "finishRun", ok: true };
  },
  observe: (h) => ({
    activeRunCount: h.activeRuns.length,
    maxConcurrentRuns: h.maxConcurrentRuns,
    startedRunCount: h.startedRunCount,
    completedRunCount: h.completedRunCount,
    runOutcomes: [...h.runOutcomes],
    settlementFailures: h.settlementFailures,
    tickets: h.tickets.map((t) => ({ ...t })),
  }),
});

export default test<Act, Record<string, never>, { drain: typeof drainHost }>({
  id: "coalesced-drain",
  maxSteps: 16,
  concurrency: 3,
  hosts: { drain: drainHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const out: Choice<Act>[] = [choice<Act>({ op: "request" }, 3)];
    if (w.snapshots.drain.activeRunCount > 0) {
      out.push(choice<Act>({ op: "finishRun", outcome: "fulfilled" }, 3));
      out.push(choice<Act>({ op: "finishRun", outcome: "rejected" }, 2));
    }
    return out;
  },
  act(w, a) {
    w.hosts.drain.send(a);
  },
  check(w) {
    const snap = w.snapshots.drain;
    assert(
      snap.maxConcurrentRuns <= 1,
      "single-active-run",
      `saw ${snap.maxConcurrentRuns} concurrent runs`,
    );
    expect(snap.settlementFailures, "no-settlement-failures").toEqual(0);
    if (snap.activeRunCount === 0) {
      const pendingCount = snap.tickets.filter(
        (t) => t.settled === "pending",
      ).length;
      expect(pendingCount, "no-dangling-tickets-when-idle").toEqual(0);
    }
    for (const ticket of snap.tickets) {
      if (ticket.settledAtRunCount !== null) {
        assert(
          ticket.settledAtRunCount >= ticket.minExpectedRunCount,
          "ticket-waited-for-run",
          `ticket ${ticket.ticketId} settled at run ${ticket.settledAtRunCount} before expected run ${ticket.minExpectedRunCount}`,
        );
        const runOutcome = snap.runOutcomes.at(ticket.settledAtRunCount - 1);
        assert(
          runOutcome !== undefined,
          "ticket-settled-run-exists",
          `missing outcome for run ${ticket.settledAtRunCount}`,
        );
        expect(ticket.settled, "ticket-matches-run-outcome").toEqual(
          runOutcome,
        );
      }
    }
  },
});
