import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import { panic, Result } from "better-result";

import { toSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { ADMISSION_COMMAND_TIMEOUT_MS } from "@/api/lib/rate-limit/concurrency-lease";
import {
  WAITING_READS_PER_SLOT,
  withMcpPublicReadAdmission,
} from "@/api/lib/rate-limit/mcp-public-read-admission";
import { createPublicReadLines } from "@/api/lib/rate-limit/mcp-public-read-lines";
import {
  createFakePublicReadSlots,
  createManualTiming,
} from "@/api/tests/helpers/fake-public-read-slots";

/**
 * Reads of one caller arriving, finishing and being cancelled in any order,
 * over two slots and a store that stalls, on a clock the model moves.
 */
const LIMIT = 2;
const LINE_LENGTH = LIMIT * WAITING_READS_PER_SLOT;
const WAIT_MS = 3000;
/** A wait that ends while the first attempt is still out, if the store stalls. */
const BRIEF_WAIT_MS = 100;
const REPLY_STALL_MS = 300;
/** Long enough for attempts to be given up, and cleaned up after. */
const ATTEMPT_STALL_MS = ADMISSION_COMMAND_TIMEOUT_MS + 100;
// Allow a remote poll after a stalled attempt.
const OFFER_MS = 250;

type ReadStatus =
  "waiting" | "running" | "answered" | "cancelled" | "refused" | "failed";

type Wait = "bounded" | "brief";

const MAX_WAIT_MS = {
  bounded: WAIT_MS,
  brief: BRIEF_WAIT_MS,
} as const satisfies Record<Wait, number>;

type ReadView = {
  status: ReadStatus;
  wait: Wait;
  /** Its attempt was given up on, so it runs without a slot. */
  unleased: boolean;
  waitedMs: number | null;
};

type Read = {
  status: ReadStatus;
  wait: Wait;
  unleased: boolean;
  waitedMs: number | null;
  finish: () => void;
  cancel: () => void;
};

type Act =
  | { op: "arrive"; wait: Wait }
  | { op: "finish"; read: number }
  /** A read arrives at the free slot another has just left. */
  | { op: "follow"; read: number }
  | { op: "cancel"; read: number }
  /** A read arrives while attempts, or the store's replies, are held up. */
  | { op: "stall"; held: "attempts" | "replies"; wait: Wait }
  | { op: "pass"; ms: number };

type Reply = { op: Act["op"] };

type Snap = {
  reads: ReadView[];
  mostRunning: number;
  leased: number;
  waiting: number;
};

type App = {
  lines: ReturnType<typeof createPublicReadLines>;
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

const arrive = (app: App, wait: Wait) => {
  const finished = Promise.withResolvers<undefined>();
  const controller = new AbortController();
  const read: Read = {
    status: "waiting",
    wait,
    unleased: false,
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
    lines: app.lines,
    signal: controller.signal,
    // Spread over the whole range, and the same in every replay.
    random: () => ((app.reads.indexOf(read) + 1) * 0.37) % 1,
    timing: app.clock.timing,
    redis: app.slots.redis,
    scheduleTimeout: (run, delayMs) =>
      app.clock.timing.schedule(() => {
        // Only attempts are ever held up for this long.
        read.unleased = true;
        run();
      }, delayMs),
    wait: { type: "bounded", maxMs: MAX_WAIT_MS[wait] },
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
    } else if (
      controller.signal.aborted &&
      admitted.error === controller.signal.reason
    ) {
      read.status = "cancelled";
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
      lines: createPublicReadLines(),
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
      case "stall": {
        const resume =
          action.held === "attempts"
            ? app.slots.holdAttempts()
            : app.slots.holdReplies();
        arrive(app, action.wait);
        await app.clock.advance(
          action.held === "attempts" ? ATTEMPT_STALL_MS : REPLY_STALL_MS,
        );
        resume();
        break;
      }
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
    reads: app.reads.map(({ status, wait, unleased, waitedMs }) => ({
      status,
      wait,
      unleased,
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
      choice<Act>({ op: "stall", held: "attempts", wait: "bounded" }, 1),
      choice<Act>({ op: "stall", held: "attempts", wait: "brief" }, 1),
      choice<Act>({ op: "stall", held: "replies", wait: "brief" }, 2),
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
    const held = runningReads.filter((read) => reads[read]?.unleased === false);
    assert(
      mostRunning <= LIMIT && leased === held.length,
      "slots-bound",
      "more reads ran than there are slots, or a slot leaked",
    );
    assert(waiting === 0, "places-match", "local waits reached the store");
    assert(
      waitingReads.length <= LINE_LENGTH,
      "line-bound",
      "more request-held reads wait than the line admits",
    );
    assert(
      waitingReads.length === 0 || runningReads.length === LIMIT,
      "no-idle-slot",
      "a slot stayed free while a read waited",
    );
    assert(
      waitingReads.every(
        (id) =>
          reads
            .slice(id + 1)
            .filter(
              ({ status }) => status === "running" || status === "answered",
            ).length < LIMIT,
      ),
      "bounded-overtakes",
      "too many later reads passed a waiting read",
    );
    assert(
      reads.every(({ wait, waitedMs }) => (waitedMs ?? 0) <= MAX_WAIT_MS[wait]),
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
