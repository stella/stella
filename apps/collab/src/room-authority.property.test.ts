import { describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import * as Y from "yjs";

import {
  createDocx,
  createEmptyDocument,
  FolioDocxReviewer,
} from "@stll/folio-core/server";
import { assertProperty } from "@stll/property-testing";
import { createTestClock } from "@stll/test-kit";

import { createRoomAuthorities } from "./room-authority";

/*
 * Several collab instances share one Redis and one room. Each history below
 * starts, stops and replaces the room on its instances, moves one virtual
 * clock, and runs, answers or drops the lease scripts they send. A model kept
 * here, apart from the code under test, says what Redis holds and what each
 * instance may do; the laws compare the two after every step.
 *
 * Transport: an instance sends every lease script on one Redis connection,
 * so Redis runs them in the order they were sent and answers them in that
 * order. A script runs at some moment between its request and its reply: when
 * the history runs it, or when the reply is delivered if nothing ran it
 * sooner. A dropped reply either ran first (the answer was lost) or never
 * ran. Scripts of different instances interleave freely.
 */

type Law = {
  id: string;
  /** What must always hold. */
  law: string;
  /** Where the code under test states it. */
  authority: string;
  /** What this property does not verify. */
  limits: string;
};

const SHARED_LIMITS =
  "Not verified: Redis running each Lua script atomically, clock drift between hosts (one virtual clock stands in for every host and Redis), failover losing a write, and folio-core's Yjs authority itself (only that one is started or stopped).";

const LAWS = [
  {
    id: "mutual-exclusion",
    law: "At any virtual instant at most one instance serves the room.",
    authority:
      "room-authority.ts, header comment: 'so two authorities never write one journal'",
    limits: SHARED_LIMITS,
  },
  {
    id: "serve-only-within-lease",
    law: "An instance serves only while its last grant is valid (now < requestedAt + TTL - drift) and Redis names it as the lease holder.",
    authority:
      "room-authority.ts, header comment: 'An instance serves only while its lease is valid'",
    limits: SHARED_LIMITS,
  },
  {
    id: "late-grant-never-serves",
    law: "A grant whose reply arrives at or after requestedAt + TTL - drift never moves an instance to serving.",
    authority:
      "room-authority.ts, header comment: 'A grant that arrives after that never starts serving'",
    limits: SHARED_LIMITS,
  },
  {
    id: "role-follows-lease",
    law: "A running room serves after a valid grant, relays after a refused, failed or late answer, and relays once its deadline passes; it opens until its first answer.",
    authority:
      "room-authority.ts, keepLease: 'serve while it is valid, relay while another instance has it'",
    limits: `${SHARED_LIMITS} A start that is still giving back the room it replaces may report the room as absent or opening.`,
  },
  {
    id: "clean-retirement",
    law: "After stop or stopAll the instance reports no role, and a stopped or replaced room never asks for the lease again: a running room asks once as it starts and once per renewal period after each answer. Once the history settles no sleeper remains.",
    authority:
      "room-authority.ts, retire: 'Stop the room's renewals and its authority, and give its lease back'",
    limits: SHARED_LIMITS,
  },
  {
    id: "lease-given-back",
    law: "Once every instance stopped and every reply landed, Redis holds no lease for a stopped holder, unless that holder's release was lost before it ran.",
    authority:
      "room-authority.ts, releaseLease: 'Give the room's lease back; one that cannot be given back expires'",
    limits: `${SHARED_LIMITS} A lost release leaves the lease to expire after its TTL, as the contract allows.`,
  },
] as const satisfies readonly Law[];

type LawId = (typeof LAWS)[number]["id"];

type Authorities = ReturnType<typeof createRoomAuthorities>;
type Role = ReturnType<Authorities["roleOf"]>;

/** What one instance shows at a checked instant, beside what the model allows. */
type InstanceObservation = {
  /** What `roleOf` reports. */
  role: Role;
  /** The roles the model allows now. */
  allowed: readonly Role[];
  /** When the running room's latest valid grant stops being valid. */
  grantValidUntil: number | undefined;
  /** The model's Redis names this instance as the lease holder now. */
  leaseHolder: boolean;
  /** A late grant was just delivered to this instance, in this role. */
  lateGrant?: { from: Role } | undefined;
  /** The instance asked for the lease when no running room was due to. */
  strayAcquire: boolean;
};

type Observation = {
  now: number;
  instances: readonly InstanceObservation[];
  /** Only once the history settled and every instance stopped. */
  settled?:
    | { pendingSleepers: number; strandedLeaseHolder: number | undefined }
    | undefined;
};

type LawViolation = { law: LawId; detail: string };

/** The laws that one observation breaks; pure, so a corrupted one can be fed in. */
const lawViolations = ({
  now,
  instances,
  settled,
}: Observation): LawViolation[] => {
  const violations: LawViolation[] = [];
  const serving = instances.flatMap((instance, index) =>
    instance.role === "serving" ? [index] : [],
  );
  if (serving.length > 1) {
    violations.push({
      law: "mutual-exclusion",
      detail: `instances ${serving.join(", ")} serve at ${now}`,
    });
  }
  for (const [index, instance] of instances.entries()) {
    if (
      instance.role === "serving" &&
      !(
        instance.grantValidUntil !== undefined &&
        now < instance.grantValidUntil &&
        instance.leaseHolder
      )
    ) {
      violations.push({
        law: "serve-only-within-lease",
        detail: `instance ${index} serves at ${now}; its grant is valid until ${String(instance.grantValidUntil)} and Redis ${instance.leaseHolder ? "names" : "does not name"} it`,
      });
    }
    if (
      instance.lateGrant !== undefined &&
      instance.lateGrant.from !== "serving" &&
      instance.role === "serving"
    ) {
      violations.push({
        law: "late-grant-never-serves",
        detail: `instance ${index} went from ${String(instance.lateGrant.from)} to serving on a late grant at ${now}`,
      });
    }
    const retired =
      instance.allowed.length === 1 && instance.allowed[0] === undefined;
    if (retired && instance.role !== undefined) {
      violations.push({
        law: "clean-retirement",
        detail: `instance ${index} stopped the room but reports ${instance.role}`,
      });
    } else if (!instance.allowed.includes(instance.role)) {
      violations.push({
        law: "role-follows-lease",
        detail: `instance ${index} reports ${String(instance.role)} at ${now}; the lease allows ${instance.allowed.map(String).join(" or ")}`,
      });
    }
    if (instance.strayAcquire) {
      violations.push({
        law: "clean-retirement",
        detail: `instance ${index} asked for the lease when no running room was due to`,
      });
    }
  }
  if (settled !== undefined && settled.pendingSleepers > 0) {
    violations.push({
      law: "clean-retirement",
      detail: `${settled.pendingSleepers} sleeper(s) remain after every room stopped`,
    });
  }
  if (settled?.strandedLeaseHolder !== undefined) {
    violations.push({
      law: "lease-given-back",
      detail: `Redis still names stopped instance ${settled.strandedLeaseHolder} as the lease holder`,
    });
  }
  return violations;
};

/** Situations the histories must reach, or the property proves too little. */
const REACHES = [
  "takeover after expiry",
  "refused while another holds",
  "late grant refused",
  "serving dropped by deadline",
  "renewal kept serving",
  "failed renewal relays",
  "regained after relaying",
  "stop while acquire in flight",
  "restart while release in flight",
  "replace a running room",
  "start while a start replaces the room",
  "stop while a start replaces the room",
  "release lost before it ran",
  "stop as a renewal wakes",
  "start as a renewal wakes",
] as const;
type Reach = (typeof REACHES)[number];
const reached = new Set<Reach>();

const SEED_DOCX = new Uint8Array(
  await createDocx(createEmptyDocument({ initialText: "Seed." })),
);
const ROOM = { roomId: "room-1", roomName: "folio:room-1" };
const LEASE_KEY = `collab:authority:${ROOM.roomName}`;

type Timing = {
  leaseTtlMs: number;
  leaseRenewMs: number;
  leaseDriftMs: number;
};

/** A run: its instances and lease timing, drift >= 1 and renew < TTL - drift. */
const timingArbitrary = fc
  .record({ leaseTtlMs: fc.integer({ min: 4, max: 16 }) })
  .chain(({ leaseTtlMs }) =>
    fc
      .integer({ min: 1, max: Math.min(3, leaseTtlMs - 3) })
      .chain((leaseDriftMs) =>
        fc.record({
          leaseTtlMs: fc.constant(leaseTtlMs),
          leaseDriftMs: fc.constant(leaseDriftMs),
          leaseRenewMs: fc.integer({
            min: 1,
            max: leaseTtlMs - leaseDriftMs - 1,
          }),
        }),
      ),
  );

type Incarnation = {
  /** registering: a start still giving back the room it replaces. */
  phase: "registering" | "opening" | "relaying" | "serving";
  validUntil: number | undefined;
  hasServed: boolean;
  acquiresInFlight: number;
  acquiresSent: number;
  /** When its renewal is due: one period after its latest answer. */
  renewalDueAt: number | undefined;
};

type Script = {
  kind: "acquire" | "release";
  instance: number;
  /** The room that asked, as the model counts rooms. */
  incarnation: Incarnation | undefined;
  requestedAt: number;
  ttl: number;
  ran: boolean;
  answer: 0 | 1 | undefined;
  resolve: (answer: number) => void;
  reject: (error: Error) => void;
};

type InstanceModel = {
  holder: string;
  live: Incarnation | undefined;
  /** Scripts sent and not answered yet, in the order they were sent. */
  queue: Script[];
  requests: number;
  strayAcquire: boolean;
  /** A stop or start the history lands as this instance's next sleep wakes. */
  onWake: "stop" | "start" | undefined;
  /** Whether this holder's latest release was lost before it ran. */
  lastReleaseLost: boolean;
};

/** A start the history made, while it opens the room's base DOCX. */
type StartOp = {
  instance: number;
  /** Between copying the seed and sending its first script or settling. */
  opening: boolean;
  /** Settles once the start no longer opens its base. */
  opened: PromiseWithResolvers<undefined>;
};

/** One history's world: the model, the instances under test, and the driver. */
const createWorld = (count: number, timing: Timing) => {
  const clock = createTestClock();
  const redisKey = new Map<string, { holder: string; expiresAt: number }>();
  const model: InstanceModel[] = Array.from({ length: count }, (_, index) => ({
    holder: `instance-${index}`,
    live: undefined,
    queue: [],
    requests: 0,
    strayAcquire: false,
    onWake: undefined,
    lastReleaseLost: false,
  }));
  const starts: StartOp[] = [];
  const pending: Promise<unknown>[] = [];
  const opened = (op: StartOp) => {
    op.opening = false;
    op.opened.resolve(undefined);
  };

  const holderNow = () => {
    const entry = redisKey.get(LEASE_KEY);
    return entry !== undefined && clock.monotonic() < entry.expiresAt
      ? entry.holder
      : undefined;
  };

  /** Runs a script in the model's Redis at the current virtual time. */
  const run = (script: Script) => {
    const now = clock.monotonic();
    const { holder } = model[script.instance]!;
    const entry = redisKey.get(LEASE_KEY);
    const current = holderNow();
    script.ran = true;
    if (script.kind === "acquire") {
      if (current === holder || current === undefined) {
        if (
          current === undefined &&
          entry !== undefined &&
          entry.holder !== holder
        ) {
          reached.add("takeover after expiry");
        }
        redisKey.set(LEASE_KEY, { holder, expiresAt: now + script.ttl });
        script.answer = 1;
        return;
      }
      reached.add("refused while another holds");
      script.answer = 0;
      return;
    }
    if (current === holder) {
      redisKey.delete(LEASE_KEY);
      script.answer = 1;
      return;
    }
    script.answer = 0;
  };

  const redisFor = (instance: number) => ({
    eval: async (
      script: string,
      _numKeys: number,
      ...args: (number | string)[]
    ) => {
      const [key, holder, ttl] = args;
      const state = model[instance]!;
      if (key !== LEASE_KEY || holder !== state.holder) {
        throw new Error(`Unexpected lease script arguments ${String(args)}`);
      }
      const kind = script.includes("PEXPIRE") ? "acquire" : "release";
      const { promise, resolve, reject } = Promise.withResolvers<number>();
      state.requests += 1;
      for (const op of starts) {
        if (op.instance === instance && op.opening) {
          opened(op);
        }
      }
      // The model credits an acquire to the running room only when that
      // room is due to ask: first as it starts, then one renewal period
      // after each answer. Any other acquire came from a room that no
      // longer runs, whatever the instance runs now.
      const now = clock.monotonic();
      const live = state.live;
      const due =
        live?.acquiresInFlight === 0 &&
        (live.acquiresSent === 0 ||
          (live.renewalDueAt !== undefined && now >= live.renewalDueAt));
      const incarnation = kind === "acquire" && due ? live : undefined;
      if (kind === "acquire" && !due) {
        state.strayAcquire = true;
      }
      if (incarnation !== undefined) {
        incarnation.acquiresSent += 1;
        incarnation.acquiresInFlight += 1;
        if (incarnation.phase === "registering") {
          incarnation.phase = "opening";
        }
      }
      state.queue.push({
        kind,
        instance,
        incarnation,
        requestedAt: clock.monotonic(),
        ttl: Number(ttl ?? 0),
        ran: false,
        answer: undefined,
        resolve,
        reject,
      });
      return await promise;
    },
  });

  const docs = model.map(() => new Y.Doc());
  const authorities = model.map((state, index) =>
    createRoomAuthorities({
      clock: {
        monotonic: () => clock.monotonic(),
        sleep: async (milliseconds, options) => {
          await clock.sleep(milliseconds, options);
          // Lands before the code that slept runs on: a stop or start that
          // arrives as a renewal wakes, before its request leaves.
          const interrupt = state.onWake;
          if (interrupt !== undefined) {
            state.onWake = undefined;
            const renewal =
              milliseconds === timing.leaseRenewMs &&
              state.live?.renewalDueAt === clock.monotonic();
            if (renewal) {
              reached.add(
                interrupt === "stop"
                  ? "stop as a renewal wakes"
                  : "start as a renewal wakes",
              );
            }
            if (interrupt === "stop") {
              beginStop(index, false);
            } else {
              beginStart(index);
            }
          }
        },
      },
      coordination: {
        type: "redis",
        redis: redisFor(index),
        holder: state.holder,
      },
      ...timing,
    }),
  );

  /**
   * Lets the work a step scheduled run, and waits for every start that opens
   * its base (real work, off the virtual clock) to reach Redis or settle.
   */
  const quiesce = async (): Promise<void> => {
    // One macrotask turn runs the work the step scheduled. It must not move
    // the clock: a sleeper due now would hide the instant a room served.
    await new Promise<undefined>((resolve) => {
      setImmediate(() => {
        resolve(undefined);
      });
    });
    const opening = starts.filter((op) => op.opening);
    if (opening.length === 0) {
      return;
    }
    await Promise.all(opening.map(async (op) => await op.opened.promise));
    await quiesce();
  };

  /** The model's view of a room whose deadline may have passed. */
  const expire = () => {
    const now = clock.monotonic();
    for (const state of model) {
      const live = state.live;
      if (
        live?.phase === "serving" &&
        live.validUntil !== undefined &&
        now >= live.validUntil
      ) {
        live.phase = "relaying";
        reached.add("serving dropped by deadline");
      }
    }
  };

  const allowed = ({ live }: InstanceModel): readonly Role[] => {
    if (live === undefined) {
      return [undefined];
    }
    switch (live.phase) {
      case "registering":
        return [undefined, "opening"];
      case "opening":
      case "relaying":
      case "serving":
        return [live.phase];
      default: {
        live.phase satisfies never;
        throw new Error("Unhandled room phase");
      }
    }
  };

  const observe = (
    late?: { instance: number; from: Role },
    settled?: Observation["settled"],
  ): Observation => {
    expire();
    const holder = holderNow();
    return {
      now: clock.monotonic(),
      instances: model.map((state, index) => ({
        role: authorities[index]!.roleOf(ROOM.roomName),
        allowed: allowed(state),
        grantValidUntil: state.live?.validUntil,
        leaseHolder: holder === state.holder,
        lateGrant: late?.instance === index ? { from: late.from } : undefined,
        strayAcquire: state.strayAcquire,
      })),
      settled,
    };
  };

  const check = (observation: Observation) => {
    const violations = lawViolations(observation);
    if (violations.length > 0) {
      throw new Error(
        violations.map(({ law, detail }) => `[${law}] ${detail}`).join("\n"),
      );
    }
  };

  /** Applies an answered acquire to the room that asked, in the model. */
  const answered = (script: Script, granted: boolean, failed: boolean) => {
    const live = script.incarnation;
    if (live === undefined) {
      return;
    }
    live.acquiresInFlight -= 1;
    if (model[script.instance]!.live !== live) {
      return;
    }
    const now = clock.monotonic();
    live.renewalDueAt = now + timing.leaseRenewMs;
    const validUntil =
      script.requestedAt + timing.leaseTtlMs - timing.leaseDriftMs;
    if (granted && now < validUntil) {
      if (live.phase === "serving") {
        reached.add("renewal kept serving");
      } else if (live.hasServed) {
        reached.add("regained after relaying");
      }
      live.phase = "serving";
      live.validUntil = validUntil;
      live.hasServed = true;
      return;
    }
    if (granted) {
      reached.add("late grant refused");
    }
    if (failed && live.phase === "serving") {
      reached.add("failed renewal relays");
    }
    live.phase = "relaying";
  };

  /** Answers the oldest script an instance sent; runs it first if needed. */
  const deliver = async (instance: number) => {
    const script = model[instance]!.queue.shift();
    if (script === undefined) {
      return;
    }
    if (!script.ran) {
      run(script);
    }
    const now = clock.monotonic();
    const late =
      script.kind === "acquire" &&
      script.answer === 1 &&
      now >= script.requestedAt + timing.leaseTtlMs - timing.leaseDriftMs;
    const from = authorities[instance]!.roleOf(ROOM.roomName);
    if (script.kind === "release") {
      model[instance]!.lastReleaseLost = false;
    } else {
      answered(script, script.answer === 1, false);
    }
    script.resolve(script.answer ?? 0);
    await quiesce();
    check(observe(late ? { instance, from } : undefined));
  };

  /** Drops the oldest script's reply; it ran first or never ran. */
  const fail = async (instance: number, ranFirst: boolean) => {
    const script = model[instance]!.queue.shift();
    if (script === undefined) {
      return;
    }
    if (!script.ran && ranFirst) {
      run(script);
    }
    if (script.kind === "release") {
      model[instance]!.lastReleaseLost = !script.ran;
      if (!script.ran) {
        reached.add("release lost before it ran");
      }
    } else {
      answered(script, false, true);
    }
    script.reject(new Error("The connection closed before the reply."));
    await quiesce();
    check(observe());
  };

  /** Runs the oldest script an instance sent that has not run, keeping its reply. */
  const runNext = async (instance: number) => {
    const script = model[instance]!.queue.find(({ ran }) => !ran);
    if (script !== undefined) {
      run(script);
    }
    await quiesce();
    check(observe());
  };

  /** Starts the room on an instance, as the model and the code see it. */
  function beginStart(instance: number) {
    const state = model[instance]!;
    if (state.live?.phase === "registering") {
      reached.add("start while a start replaces the room");
    } else if (state.live !== undefined) {
      reached.add("replace a running room");
    }
    if (state.queue.some(({ kind }) => kind === "release")) {
      reached.add("restart while release in flight");
    }
    state.live = {
      phase: "registering",
      validUntil: undefined,
      hasServed: false,
      acquiresInFlight: 0,
      acquiresSent: 0,
      renewalDueAt: undefined,
    };
    const op: StartOp = {
      instance,
      opening: false,
      opened: Promise.withResolvers<undefined>(),
    };
    starts.push(op);
    // The start copies the seed as it begins opening the room's base.
    const seedDocx = new Uint8Array(SEED_DOCX);
    const copy = seedDocx.slice.bind(seedDocx);
    seedDocx.slice = (...args) => {
      op.opening = true;
      return copy(...args);
    };
    pending.push(
      authorities[instance]!.start({
        ...ROOM,
        doc: docs[instance]!,
        seedDocx,
      }).finally(() => {
        opened(op);
      }),
    );
  }

  /** Stops the room on an instance, as the model and the code see it. */
  function beginStop(instance: number, all: boolean) {
    const state = model[instance]!;
    if (state.live !== undefined && state.live.acquiresInFlight > 0) {
      reached.add("stop while acquire in flight");
    }
    if (state.live?.phase === "registering") {
      reached.add("stop while a start replaces the room");
    }
    state.live = undefined;
    pending.push(
      all
        ? authorities[instance]!.stopAll()
        : authorities[instance]!.stop(ROOM.roomName),
    );
  }

  const start = async (instance: number) => {
    beginStart(instance);
    await quiesce();
    check(observe());
  };

  const stop = async (instance: number, all: boolean) => {
    beginStop(instance, all);
    await quiesce();
    check(observe());
  };

  /** Arms a stop or start to land as the instance's next sleep wakes. */
  const onNextWake = async (instance: number, interrupt: "stop" | "start") => {
    model[instance]!.onWake = interrupt;
    await quiesce();
    check(observe());
  };

  const advance = async (milliseconds: number | "next") => {
    if (milliseconds === "next") {
      await clock.advanceToNext();
    } else {
      await clock.advance(milliseconds);
    }
    await quiesce();
    check(observe());
  };

  /** Answers every waiting script, and those their answers lead to. */
  const deliverEverything = async (): Promise<void> => {
    const waiting = model.findIndex(({ queue }) => queue.length > 0);
    if (waiting === -1) {
      return;
    }
    // Each answer ends in `quiesce`, so the scripts it leads to are queued.
    await deliver(waiting);
    await deliverEverything();
  };

  /** Lands every reply, stops every instance, and checks what is left. */
  const settle = async () => {
    await deliverEverything();
    for (const index of model.keys()) {
      model[index]!.onWake = undefined;
      model[index]!.live = undefined;
      pending.push(authorities[index]!.stopAll());
    }
    await quiesce();
    await deliverEverything();
    await Promise.all(pending);
    const holder = holderNow();
    const stranded = model.findIndex(
      (state) => state.holder === holder && !state.lastReleaseLost,
    );
    check(
      observe(undefined, {
        pendingSleepers: clock.pendingSleepers(),
        strandedLeaseHolder: stranded === -1 ? undefined : stranded,
      }),
    );
  };

  /** The `pick`-th instance, wrapping, among those with a script waiting. */
  const waiting = (pick: number) => {
    const candidates = model.flatMap(({ queue }, index) =>
      queue.length > 0 ? [index] : [],
    );
    return candidates.length === 0
      ? undefined
      : candidates[pick % candidates.length];
  };

  return {
    advance,
    count,
    deliver,
    fail,
    model,
    onNextWake,
    runNext,
    settle,
    start,
    stop,
    waiting,
  };
};

type World = ReturnType<typeof createWorld>;

/**
 * A step of a history. `instance` wraps onto the run's instance count;
 * `waiting` picks among the instances that have a script waiting for its
 * reply, so the steps that answer scripts rarely find nothing to answer.
 */
type Step =
  | { type: "start"; instance: number }
  | { type: "stop"; instance: number }
  | { type: "stopAll"; instance: number }
  | { type: "advance"; milliseconds: number }
  | { type: "advanceToNext" }
  | { type: "onNextWake"; instance: number; interrupt: "stop" | "start" }
  | { type: "run"; waiting: number }
  | { type: "deliver"; waiting: number }
  | { type: "fail"; waiting: number; ranFirst: boolean };

const instanceArbitrary = fc.integer({ min: 0, max: 2 });
/** Mostly small steps, which land between renewals, deadlines and expiries. */
const millisecondsArbitrary = fc.oneof(
  { arbitrary: fc.integer({ min: 0, max: 3 }), weight: 2 },
  { arbitrary: fc.integer({ min: 0, max: 20 }), weight: 1 },
);

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  {
    arbitrary: fc.record({
      type: fc.constant("start"),
      instance: instanceArbitrary,
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("stop"),
      instance: instanceArbitrary,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("stopAll"),
      instance: instanceArbitrary,
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("advance"),
      milliseconds: millisecondsArbitrary,
    }),
    weight: 3,
  },
  { arbitrary: fc.record({ type: fc.constant("advanceToNext") }), weight: 3 },
  {
    arbitrary: fc.record({
      type: fc.constant("onNextWake"),
      instance: instanceArbitrary,
      interrupt: fc.constantFrom("stop", "start"),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("run"),
      waiting: instanceArbitrary,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("deliver"),
      waiting: instanceArbitrary,
    }),
    weight: 5,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("fail"),
      waiting: instanceArbitrary,
      ranFirst: fc.boolean(),
    }),
    weight: 2,
  },
);

const perform = async (world: World, step: Step) => {
  switch (step.type) {
    case "start":
      await world.start(step.instance % world.count);
      return;
    case "stop":
      await world.stop(step.instance % world.count, false);
      return;
    case "stopAll":
      await world.stop(step.instance % world.count, true);
      return;
    case "advance":
      await world.advance(step.milliseconds);
      return;
    case "advanceToNext":
      await world.advance("next");
      return;
    case "onNextWake":
      await world.onNextWake(step.instance % world.count, step.interrupt);
      return;
    case "run": {
      const instance = world.waiting(step.waiting);
      if (instance !== undefined) {
        await world.runNext(instance);
      }
      return;
    }
    case "deliver": {
      const instance = world.waiting(step.waiting);
      if (instance !== undefined) {
        await world.deliver(instance);
      }
      return;
    }
    case "fail": {
      const instance = world.waiting(step.waiting);
      if (instance !== undefined) {
        await world.fail(instance, step.ranFirst);
      }
      return;
    }
    default: {
      step satisfies never;
      throw new Error("Unhandled step");
    }
  }
};

describe("room authority lease", () => {
  test("instances sharing one Redis follow the room authority lease laws", async () => {
    // Only the read-only revision zero is shared. Each start still opens
    // asynchronously, with its own lease state and the instance's Y.Doc.
    const open = FolioDocxReviewer.openRoomBase.bind(FolioDocxReviewer);
    const base = await open(SEED_DOCX.slice().buffer);
    const opener = spyOn(FolioDocxReviewer, "openRoomBase");
    try {
      opener.mockImplementation(async (buffer) => {
        if (!Bun.deepEquals(new Uint8Array(buffer), SEED_DOCX)) {
          return await open(buffer);
        }
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        return base;
      });

      await assertProperty(
        "instances sharing one Redis follow the room authority lease laws",
        fc.asyncProperty(
          fc.integer({ min: 2, max: 3 }),
          timingArbitrary,
          fc.array(stepArbitrary, { minLength: 1, maxLength: 60 }),
          async (count, timing, steps) => {
            const world = createWorld(count, timing);
            for (const step of steps) {
              await perform(world, step);
            }
            await world.settle();
          },
        ),
        { numRuns: 150 },
      );
    } finally {
      opener.mockRestore();
    }
    // A replayed counterexample is one history; it cannot reach them all.
    if (process.env["PROPERTY_TEST_PATH"] === undefined) {
      const unreached = REACHES.filter((reach) => !reached.has(reach));
      // Misconfigured: the histories never reached these situations.
      expect(unreached).toEqual([]);
    }
  });

  test("the law checker rejects corrupted observations under the right law", () => {
    const valid = {
      allowed: ["serving"],
      grantValidUntil: 10,
      leaseHolder: true,
      strayAcquire: false,
    } as const;
    const lawsOf = (observation: Observation) =>
      lawViolations(observation).map(({ law }) => law);

    expect(
      lawsOf({
        now: 5,
        instances: [
          { ...valid, role: "serving" },
          {
            ...valid,
            allowed: ["relaying"],
            role: "relaying",
            leaseHolder: false,
          },
        ],
      }),
    ).toEqual([]);
    expect(
      lawsOf({
        now: 5,
        instances: [
          { ...valid, role: "serving" },
          { ...valid, role: "serving" },
        ],
      }),
    ).toContain("mutual-exclusion");
    expect(
      lawsOf({ now: 10, instances: [{ ...valid, role: "serving" }] }),
    ).toEqual(["serve-only-within-lease"]);
    expect(
      lawsOf({
        now: 5,
        instances: [{ ...valid, role: "serving", leaseHolder: false }],
      }),
    ).toEqual(["serve-only-within-lease"]);
    expect(
      lawsOf({
        now: 5,
        instances: [
          { ...valid, role: "serving", lateGrant: { from: "relaying" } },
        ],
      }),
    ).toEqual(["late-grant-never-serves"]);
    expect(
      lawsOf({ now: 5, instances: [{ ...valid, role: "relaying" }] }),
    ).toEqual(["role-follows-lease"]);
    expect(
      lawsOf({
        now: 5,
        instances: [{ ...valid, allowed: [undefined], role: "relaying" }],
      }),
    ).toEqual(["clean-retirement"]);
    expect(
      lawsOf({
        now: 5,
        instances: [
          {
            ...valid,
            allowed: [undefined],
            role: undefined,
            strayAcquire: true,
          },
        ],
      }),
    ).toEqual(["clean-retirement"]);
    expect(
      lawsOf({
        now: 5,
        instances: [],
        settled: { pendingSleepers: 1, strandedLeaseHolder: undefined },
      }),
    ).toEqual(["clean-retirement"]);
    expect(
      lawsOf({
        now: 5,
        instances: [],
        settled: { pendingSleepers: 0, strandedLeaseHolder: 0 },
      }),
    ).toEqual(["lease-given-back"]);
  });

  test("every law names where the code under test states it", () => {
    expect(new Set(LAWS.map(({ id }) => id)).size).toBe(LAWS.length);
    for (const law of LAWS) {
      expect(law.authority).toContain("room-authority.ts");
      expect(law.limits.length).toBeGreaterThan(0);
    }
  });
});
