import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import { panic, Result } from "better-result";

import { toSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { withMcpPublicReadAdmission } from "@/api/lib/rate-limit/mcp-public-read-admission";
import {
  createFakePublicReadSlots,
  createManualTiming,
} from "@/api/tests/helpers/fake-public-read-slots";

/**
 * Reads of one caller arriving, finishing and being cancelled in any order,
 * over two slots, on a clock the model moves.
 */
const LIMIT = 2;
const LINE_LENGTH = LIMIT * 4;
const WAIT_MS = 3000;
/**
 * Two of the longest polls: one for the first waiter to learn of a slot that
 * came free, and one for the next, should the first reach its deadline before
 * it asks.
 */
const OFFER_MS = 2 * 125;

type ReadStatus = "waiting" | "running" | "answered" | "refused" | "failed";

type Read = {
  status: ReadStatus;
  bounded: boolean;
  waitedMs: number | null;
  finish: () => void;
  cancel: () => void;
};

type Act =
  | { op: "arrive"; wait: "bounded" | "until_aborted" }
  | { op: "finish"; read: number }
  /** A read arrives at the free slot another has just left. */
  | { op: "follow"; read: number }
  | { op: "cancel"; read: number }
  | { op: "pass"; ms: number };

type Reply = { op: Act["op"] };

type Snap = {
  reads: { status: ReadStatus; bounded: boolean; waitedMs: number | null }[];
  mostRunning: number;
  leased: number;
  waiting: number;
};

type App = {
  clock: ReturnType<typeof createManualTiming>;
  slots: ReturnType<typeof createFakePublicReadSlots>;
  reads: Read[];
  /** One per read; the model decides when each settles, so none is awaited. */
  outcomes: Promise<undefined>[];
  mostRunning: number;
};

const caller = {
  organizationId: toSafeId<"organization">("org_model"),
  userId: toSafeId<"user">("user_model"),
  clientId: null,
};

const running = (app: App) =>
  app.reads.filter(({ status }) => status === "running").length;

const arrive = (app: App, wait: "bounded" | "until_aborted") => {
  const finished = Promise.withResolvers<undefined>();
  const controller = new AbortController();
  const read: Read = {
    status: "waiting",
    bounded: wait === "bounded",
    waitedMs: null,
    finish: () => {
      finished.resolve(undefined);
    },
    cancel: () => {
      controller.abort();
    },
  };
  app.reads.push(read);
  const outcome = withMcpPublicReadAdmission({
    caller,
    limit: LIMIT,
    signal: controller.signal,
    // Spread over the whole range, and the same in every replay.
    random: () => ((app.reads.indexOf(read) + 1) * 0.37) % 1,
    timing: app.clock.timing,
    redis: app.slots.redis,
    wait:
      wait === "bounded"
        ? { type: "bounded", maxMs: WAIT_MS }
        : { type: "until_aborted" },
    onWaited: (waitedMs) => {
      read.waitedMs = waitedMs;
    },
    run: async () => {
      read.status = "running";
      app.mostRunning = Math.max(app.mostRunning, running(app));
      await finished.promise;
    },
  }).then((admitted) => {
    if (Result.isOk(admitted)) {
      read.status = "answered";
    } else {
      read.status =
        ActionAdmissionError.is(admitted.error) &&
        admitted.error.reason === "busy"
          ? "refused"
          : "failed";
    }
    return undefined;
  });
  app.outcomes.push(outcome);
};

const slotsHost = host<App, Act, Reply, Snap>({
  open: () => {
    const clock = createManualTiming();
    return {
      clock,
      slots: createFakePublicReadSlots(clock.timing.now),
      reads: [],
      outcomes: [],
      mostRunning: 0,
    };
  },
  act: async (app, action) => {
    switch (action.op) {
      case "arrive":
        arrive(app, action.wait);
        break;
      case "finish":
        app.reads.at(action.read)?.finish();
        break;
      case "follow":
        app.reads.at(action.read)?.finish();
        await app.clock.settle();
        arrive(app, "bounded");
        break;
      case "cancel":
        app.reads.at(action.read)?.cancel();
        break;
      case "pass":
        await app.clock.advance(action.ms);
        break;
      default:
        action satisfies never;
        return panic("Unhandled model action");
    }
    // Every step ends once what it freed has been offered.
    await app.clock.advance(OFFER_MS);
    return { op: action.op };
  },
  observe: (app) => ({
    reads: app.reads.map(({ status, bounded, waitedMs }) => ({
      status,
      bounded,
      waitedMs,
    })),
    mostRunning: app.mostRunning,
    leased: app.slots.leased(),
    waiting: app.slots.waiting(),
  }),
});

const indexesOf = (reads: Snap["reads"], status: ReadStatus) =>
  reads.flatMap((read, index) => (read.status === status ? [index] : []));

export default test<Act, Record<string, never>, { slots: typeof slotsHost }>({
  id: "mcp-public-read-slots",
  maxSteps: 24,
  concurrency: 3,
  hosts: { slots: slotsHost },
  state: () => ({}),
  choices: (w): Choice<Act>[] => {
    const { reads } = w.snapshots.slots;
    return [
      choice<Act>({ op: "arrive", wait: "bounded" }, 9),
      choice<Act>({ op: "arrive", wait: "until_aborted" }, 2),
      choice<Act>({ op: "pass", ms: WAIT_MS }, 1),
      ...indexesOf(reads, "running").map((read) =>
        choice<Act>({ op: "finish", read }, 2),
      ),
      ...indexesOf(reads, "running").map((read) =>
        choice<Act>({ op: "follow", read }, 2),
      ),
      ...indexesOf(reads, "waiting").map((read) =>
        choice<Act>({ op: "cancel", read }, 1),
      ),
    ];
  },
  act: (w, action) => {
    w.hosts.slots.send(action);
  },
  check: (w) => {
    const { reads, mostRunning, leased, waiting } = w.snapshots.slots;
    const waitingReads = indexesOf(reads, "waiting");
    const runningReads = indexesOf(reads, "running");
    assert(
      mostRunning <= LIMIT && leased === runningReads.length,
      "slots-bound",
      "more reads ran than there are slots, or a slot leaked",
    );
    assert(
      waiting === waitingReads.length,
      "places-match",
      "the line holds a place no read waits in, or a read waits without one",
    );
    assert(
      waitingReads.filter((read) => reads[read]?.bounded).length <= LINE_LENGTH,
      "line-bound",
      "more request-held reads wait than the line admits",
    );
    assert(
      waitingReads.length === 0 || runningReads.length === LIMIT,
      "no-idle-slot",
      "a slot stayed free while a read waited",
    );
    assert(
      Math.min(...waitingReads) > Math.max(...runningReads) ||
        waitingReads.length === 0,
      "arrival-order",
      "a later read runs while an earlier one waits",
    );
    assert(
      reads.every(
        ({ bounded, waitedMs }) => !bounded || (waitedMs ?? 0) <= WAIT_MS,
      ),
      "wait-bound",
      "a request-held read waited past its bound",
    );
    assert(
      indexesOf(reads, "failed").length === 0,
      "typed-refusal",
      "a read ended in something other than an answer or a busy refusal",
    );
  },
});
