import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty, propertySeed } from "@stll/property-testing";
import { waitFor } from "@stll/test-kit";

import {
  type ContinuationCodec,
  type ContinuationFailure,
  type ContinuationOutcome,
  type ContinuationStep,
  type ContinuationStore,
  type ContinuationStoreError,
  createPublicReadContinuation,
  type PublicReadContinuationLimits,
  suggestedRetryAfterMs,
} from "@/api/lib/legal-search/public-read-continuation";
import { isRecord } from "@/api/lib/type-guards";
import { createFakeContinuationStore as createFakeStore } from "@/api/tests/helpers/fake-continuation-store";

type Args = { query: string };
type Answer = { query: string; complete: boolean };
type Progress = { finished: number };

const codec: ContinuationCodec<Args, Answer, Progress> = {
  args: (value) =>
    isRecord(value) && typeof value["query"] === "string"
      ? { query: value["query"] }
      : null,
  result: (value) =>
    isRecord(value) &&
    typeof value["query"] === "string" &&
    typeof value["complete"] === "boolean"
      ? { query: value["query"], complete: value["complete"] }
      : null,
  progress: (value) =>
    isRecord(value) && typeof value["finished"] === "number"
      ? { finished: value["finished"] }
      : null,
};

const limits: PublicReadContinuationLimits = {
  leaseMs: 300,
  runBudgetMs: 2000,
  retentionMs: 60_000,
  incompleteRetentionMs: 5000,
  maxResultBytes: 1024 * 1024,
  maxAttempts: 3,
  perCallerConcurrency: 2,
  perCallerQueue: 50,
  processConcurrency: 16,
  processQueue: 200,
  followPollMs: 5,
  minRetryAfterMs: 100,
  maxRetryAfterMs: 5000,
};

// A run settles a race with this only by finishing; time moves in the store.
const neverElapses = async () =>
  await Promise.withResolvers<undefined>().promise;

const createInstance = (
  store: ContinuationStore,
  ownerId: string,
  overrides: Partial<PublicReadContinuationLimits> = {},
) =>
  createPublicReadContinuation<Args, Answer, Progress>({
    codec,
    store,
    ownerId,
    limits: { ...limits, ...overrides },
    now: () => 0,
    sleep: neverElapses,
  });

type WorkOptions = {
  id?: string;
  caller?: string;
  scope?: string;
  run?: (args: Args) => Promise<Answer>;
  readFailure?: (error: unknown) => ContinuationFailure;
};

const workFor = ({
  id = "work-1",
  caller = "caller-1",
  scope = "org-1",
  run = async (args) => ({ query: args.query, complete: true }),
  readFailure = () => "defect",
}: WorkOptions = {}) => ({
  workId: id,
  caller,
  scope,
  args: { query: id },
  run: async (args: Args) => Result.ok(await run(args)),
  readFailure,
  judge: ({ complete }: Answer) =>
    complete ? { type: "complete" as const } : { type: "incomplete" as const },
});

const deferred = () => Promise.withResolvers<undefined>();

const until = async (condition: () => boolean, description: string) =>
  await waitFor(() => (condition() ? true : undefined), { description });

describe("public read continuation", () => {
  test("a read inside the deadline answers normally and stores nothing", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a");
    expect(
      await instance.attach({
        work: workFor(),
        via: "call",
        responseDeadlineMs: 1000,
      }),
    ).toEqual({
      status: "finished",
      result: { query: "work-1", complete: true },
    });
    expect(Result.unwrap(await store.readSpec("work-1"))).toBeNull();
    expect(Result.unwrap(await store.readFinished("work-1"))).toBeNull();
  });

  test("N identical calls against a slow read run it once and none fail", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a");
    const gate = deferred();
    let runs = 0;
    const work = workFor({
      run: async (args) => {
        runs += 1;
        await gate.promise;
        return { query: args.query, complete: true };
      },
    });
    const calls = await Promise.all(
      Array.from(
        { length: 25 },
        async () =>
          await instance.attach({
            work,
            via: "call",
            responseDeadlineMs: 0,
          }),
      ),
    );
    expect(runs).toBe(1);
    expect(calls.map(({ status }) => status)).toEqual(
      Array.from({ length: 25 }, () => "running"),
    );
    gate.resolve(undefined);
    const final = await instance.attach({
      work,
      via: "call",
      responseDeadlineMs: 1000,
    });
    expect(final.status).toBe("finished");
    expect(runs).toBe(1);
  });

  test("N distinct calls past every limit all end in a result or a continuation", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a", {
      perCallerConcurrency: 2,
      perCallerQueue: 4,
      processConcurrency: 4,
      processQueue: 8,
    });
    const gate = deferred();
    const calls = await Promise.all(
      Array.from(
        { length: 60 },
        async (_, index) =>
          await instance.attach({
            work: workFor({
              id: `work-${String(index)}`,
              caller: `caller-${String(index % 3)}`,
              run: async (args) => {
                await gate.promise;
                return { query: args.query, complete: true };
              },
            }),
            via: "call",
            responseDeadlineMs: 0,
          }),
      ),
    );
    gate.resolve(undefined);
    for (const outcome of calls) {
      expect(["running", "finished"]).toContain(outcome.status);
    }
    const phases = calls.flatMap((outcome) =>
      outcome.status === "running" ? [outcome.phase] : [],
    );
    expect(phases).toContain("not_started");
    expect(phases).toContain("queued");
    expect(phases).toContain("running");
  });

  test("one noisy caller queues behind its own limit while another runs at once", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a", {
      perCallerConcurrency: 1,
      processConcurrency: 8,
    });
    const gate = deferred();
    const started: string[] = [];
    const run = async (args: Args) => {
      started.push(args.query);
      await gate.promise;
      return { query: args.query, complete: true };
    };
    await Promise.all(
      ["n1", "n2", "n3"].map(
        async (id) =>
          await instance.attach({
            work: workFor({ id, caller: "noisy", run }),
            via: "call",
            responseDeadlineMs: 0,
          }),
      ),
    );
    const quiet = await instance.attach({
      work: workFor({ id: "q1", caller: "quiet", run }),
      via: "call",
      responseDeadlineMs: 0,
    });
    expect(started).toEqual(["n1", "q1"]);
    expect(quiet).toMatchObject({ status: "running", phase: "running" });
    gate.resolve(undefined);
  });

  test("a token resolves on another instance", async () => {
    const { store } = createFakeStore();
    const owner = createInstance(store, "a");
    const other = createInstance(store, "b");
    const gate = deferred();
    const work = workFor({
      run: async (args) => {
        await gate.promise;
        return { query: args.query, complete: true };
      },
    });
    const first = await owner.attach({
      work,
      via: "call",
      responseDeadlineMs: 0,
    });
    if (first.status !== "running") {
      throw new Error(`expected running, got ${first.status}`);
    }
    expect(await other.resolveToken(first.token, "org-1")).toEqual({
      status: "resolved",
      args: { query: "work-1" },
    });
    // While the owner works, the other instance follows rather than runs it.
    let otherRuns = 0;
    const follow = await other.attach({
      work: {
        ...work,
        run: async () => {
          otherRuns += 1;
          return Result.ok({ query: "x", complete: true });
        },
      },
      via: "token",
      responseDeadlineMs: 0,
    });
    expect(follow.status).toBe("running");
    expect(otherRuns).toBe(0);
    gate.resolve(undefined);
    await owner.attach({ work, via: "token", responseDeadlineMs: 1000 });
    expect(
      await other.attach({ work, via: "token", responseDeadlineMs: 1000 }),
    ).toEqual({
      status: "finished",
      result: { query: "work-1", complete: true },
    });
  });

  test("a token resolves only inside the account it was issued to", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a");
    const gate = deferred();
    await instance.attach({
      work: workFor({
        scope: "org-1",
        run: async (args) => {
          await gate.promise;
          return { query: args.query, complete: true };
        },
      }),
      via: "call",
      responseDeadlineMs: 0,
    });
    gate.resolve(undefined);
    expect(await instance.resolveToken("work-1", "org-1")).toMatchObject({
      status: "resolved",
    });
    expect(await instance.resolveToken("work-1", "org-2")).toEqual({
      status: "unknown",
    });
    expect(await instance.resolveToken("never-issued", "org-1")).toEqual({
      status: "unknown",
    });
  });

  test("when the owner dies the next call runs the work again", async () => {
    const { store, advance } = createFakeStore();
    // The dead task's heartbeat stops with it.
    store.renewLease = async () => Result.ok(false);
    const dead = createInstance(store, "dead", { leaseMs: 40 });
    const survivor = createInstance(store, "live", { leaseMs: 40 });
    // The dead task's read never returns and it stops renewing.
    const never = Promise.withResolvers<Answer>().promise;
    await dead.attach({
      work: workFor({ run: async () => await never }),
      via: "call",
      responseDeadlineMs: 0,
    });
    advance(60);
    let runs = 0;
    const recovered = await survivor.attach({
      work: workFor({
        run: async (args) => {
          runs += 1;
          return { query: args.query, complete: true };
        },
      }),
      via: "token",
      responseDeadlineMs: 1000,
    });
    expect(recovered).toEqual({
      status: "finished",
      result: { query: "work-1", complete: true },
    });
    expect(runs).toBe(1);
  });

  test("an incomplete answer serves its token but not a fresh identical call", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a");
    let runs = 0;
    const gate = deferred();
    const work = workFor({
      run: async (args) => {
        runs += 1;
        await gate.promise;
        return { query: args.query, complete: runs > 1 };
      },
    });
    const first = await instance.attach({
      work,
      via: "call",
      responseDeadlineMs: 0,
    });
    expect(first.status).toBe("running");
    gate.resolve(undefined);
    expect(
      await instance.attach({ work, via: "token", responseDeadlineMs: 1000 }),
    ).toEqual({
      status: "finished",
      result: { query: "work-1", complete: false },
    });
    expect(runs).toBe(1);
    const fresh = await instance.attach({
      work,
      via: "call",
      responseDeadlineMs: 1000,
    });
    expect(fresh).toEqual({
      status: "finished",
      result: { query: "work-1", complete: true },
    });
    expect(runs).toBe(2);
  });

  test("a run without capacity runs again on the next call, then gives up honestly", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a", { maxAttempts: 2 });
    let runs = 0;
    const work = workFor({
      readFailure: () => "capacity",
      run: async () => {
        runs += 1;
        throw new Error("queue full");
      },
    });
    const attempt = async () =>
      await instance.attach({ work, via: "call", responseDeadlineMs: 1000 });
    expect(await attempt()).toMatchObject({
      status: "running",
      phase: "not_started",
    });
    expect((await attempt()).status).toBe("running");
    expect(runs).toBe(2);
    expect(await attempt()).toEqual({ status: "exhausted", token: "work-1" });
    expect(runs).toBe(2);
  });

  test("a failure load does not explain reaches the caller", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a");
    const failure = new Error("defect");
    const outcome = await instance.attach({
      work: workFor({
        run: async () => {
          throw failure;
        },
      }),
      via: "call",
      responseDeadlineMs: 1000,
    });
    expect(outcome).toEqual({ status: "failed", error: failure });
  });

  test("with the store down, the work still answers on its own task", async () => {
    const { store, setAvailable } = createFakeStore();
    setAvailable(false);
    const instance = createInstance(store, "a");
    expect(
      await instance.attach({
        work: workFor(),
        via: "call",
        responseDeadlineMs: 1000,
      }),
    ).toEqual({
      status: "finished",
      result: { query: "work-1", complete: true },
    });
  });

  test("an answer too large to store is still returned to whoever waits", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a", { maxResultBytes: 10 });
    const gate = deferred();
    const work = workFor({
      run: async (args) => {
        await gate.promise;
        return { query: args.query, complete: true };
      },
    });
    await instance.attach({ work, via: "call", responseDeadlineMs: 0 });
    const waiting = instance.attach({
      work,
      via: "call",
      responseDeadlineMs: 1000,
    });
    gate.resolve(undefined);
    expect((await waiting).status).toBe("finished");
    expect(Result.unwrap(await store.readFinished("work-1"))).toBeNull();
  });

  test("an answer too large for the token that wants it ends, not runs for ever", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a", {
      maxResultBytes: 10,
      maxAttempts: 2,
    });
    let gate = deferred();
    let runs = 0;
    const work = workFor({
      run: async (args) => {
        runs += 1;
        await gate.promise;
        return { query: args.query, complete: true };
      },
    });
    const slowRun = async () => {
      gate = deferred();
      const first = await instance.attach({
        work,
        via: "token",
        responseDeadlineMs: 0,
      });
      expect(first.status).toBe("running");
      const waiting = instance.attach({
        work,
        via: "token",
        responseDeadlineMs: 1000,
      });
      gate.resolve(undefined);
      await waiting;
    };
    await slowRun();
    await slowRun();
    expect(runs).toBe(2);
    expect(
      await instance.attach({ work, via: "token", responseDeadlineMs: 1000 }),
    ).toEqual({ status: "exhausted", token: "work-1" });
  });

  test("the size limit counts bytes, not characters", async () => {
    const { store } = createFakeStore();
    const query = "ě".repeat(40);
    const instance = createInstance(store, "a", { maxResultBytes: 100 });
    const gate = deferred();
    const work = workFor({
      run: async () => {
        await gate.promise;
        return { query, complete: true };
      },
    });
    await instance.attach({ work, via: "call", responseDeadlineMs: 0 });
    const waiting = instance.attach({
      work,
      via: "call",
      responseDeadlineMs: 1000,
    });
    gate.resolve(undefined);
    expect((await waiting).status).toBe("finished");
    expect(Result.unwrap(await store.readFinished("work-1"))).toBeNull();
  });

  describe("answers the store refused", () => {
    const heldOnThisTask = async () => {
      const fake = createFakeStore();
      let clock = 0;
      const instance = createPublicReadContinuation<Args, Answer, Progress>({
        codec,
        store: fake.store,
        ownerId: "a",
        limits,
        now: () => clock,
        sleep: neverElapses,
      });
      fake.setAvailable(false);
      const gate = deferred();
      let runs = 0;
      const work = workFor({
        run: async (args) => {
          runs += 1;
          await gate.promise;
          return { query: args.query, complete: true };
        },
      });
      await instance.attach({ work, via: "call", responseDeadlineMs: 0 });
      const waiting = instance.attach({
        work,
        via: "call",
        responseDeadlineMs: 1000,
      });
      gate.resolve(undefined);
      await waiting;
      const collect = async () =>
        await instance.attach({ work, via: "token", responseDeadlineMs: 1000 });
      return {
        ...fake,
        instance,
        work,
        collect,
        runs: () => runs,
        pass: (ms: number) => {
          clock += ms;
        },
      };
    };

    test("serve their token only for their retention", async () => {
      const { collect, runs, pass, instance, work } = await heldOnThisTask();
      expect((await collect()).status).toBe("finished");
      expect(runs()).toBe(1);
      pass(limits.retentionMs + 1);
      // Past it, a token this task cannot place runs nothing blind.
      expect(await collect()).toMatchObject({
        status: "running",
        phase: "not_started",
      });
      expect(runs()).toBe(1);
      expect(
        (await instance.attach({ work, via: "call", responseDeadlineMs: 1000 }))
          .status,
      ).toBe("finished");
      expect(runs()).toBe(2);
    });

    test("give way to what the store holds now", async () => {
      const { collect, runs, store, setAvailable } = await heldOnThisTask();
      setAvailable(true);
      Result.unwrap(
        await store.writeFinished(
          "work-1",
          JSON.stringify({
            type: "answer",
            complete: true,
            result: { query: "from-the-store", complete: true },
          }),
          60_000,
        ),
      );
      expect(await collect()).toEqual({
        status: "finished",
        result: { query: "from-the-store", complete: true },
      });
      expect(runs()).toBe(1);
    });
  });

  describe("lease ownership", () => {
    const withRenewalLog = (store: ContinuationStore) => {
      const renewed: { id: string; held: boolean }[] = [];
      const logged: ContinuationStore = {
        ...store,
        renewLease: async (id, owner, ttl) => {
          const reply = await store.renewLease(id, owner, ttl);
          if (Result.isOk(reply)) {
            renewed.push({ id, held: reply.value });
          }
          return reply;
        },
      };
      return { logged, renewed };
    };

    test("a run stops when another task takes its work, and cannot overwrite that task's answer", async () => {
      const { store } = createFakeStore();
      const instance = createInstance(store, "a", { leaseMs: 9 });
      const aborted = deferred();
      const release = deferred();
      const work = {
        ...workFor(),
        run: async (args: Args, { signal }: { signal: AbortSignal }) => {
          signal.addEventListener("abort", () => {
            aborted.resolve(undefined);
          });
          await release.promise;
          return Result.ok({ query: args.query, complete: false });
        },
      };
      await instance.attach({ work, via: "call", responseDeadlineMs: 0 });
      Result.unwrap(await store.releaseLease("work-1", "a"));
      Result.unwrap(await store.acquireLease("work-1", "b", 60_000));
      await aborted.promise;
      const theirs = JSON.stringify({
        type: "answer",
        complete: true,
        result: { query: "theirs", complete: true },
      });
      Result.unwrap(await store.writeFinished("work-1", theirs, 60_000));
      const joined = instance.attach({
        work,
        via: "call",
        responseDeadlineMs: 1000,
      });
      release.resolve(undefined);
      // The work went on elsewhere: still running, not "at capacity".
      expect(await joined).toMatchObject({
        status: "running",
        phase: "running",
      });
      expect(Result.unwrap(await store.readFinished("work-1"))).toBe(theirs);
    });

    test("a queued job keeps renewing its lease, so no other task starts it too", async () => {
      const { store } = createFakeStore();
      const { logged, renewed } = withRenewalLog(store);
      const instance = createInstance(logged, "a", {
        leaseMs: 9,
        perCallerConcurrency: 1,
      });
      const release = deferred();
      const blocked = async (args: Args) => {
        await release.promise;
        return { query: args.query, complete: true };
      };
      await instance.attach({
        work: workFor({ id: "work-1", run: blocked }),
        via: "call",
        responseDeadlineMs: 0,
      });
      expect(
        await instance.attach({
          work: workFor({ id: "work-2", run: blocked }),
          via: "call",
          responseDeadlineMs: 0,
        }),
      ).toMatchObject({ status: "running", phase: "queued" });
      await until(() => renewed.some(({ id }) => id === "work-2"), "a renewal");
      expect(renewed.find(({ id }) => id === "work-2")?.held).toBe(true);
      release.resolve(undefined);
    });

    test("with the store down at the start, a recovered store does not stop the run", async () => {
      const { store, setAvailable } = createFakeStore();
      const { logged, renewed } = withRenewalLog(store);
      setAvailable(false);
      const instance = createInstance(logged, "a", { leaseMs: 9 });
      const release = deferred();
      let aborted = false;
      const work = {
        ...workFor(),
        run: async (args: Args, { signal }: { signal: AbortSignal }) => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          await release.promise;
          return Result.ok({ query: args.query, complete: true });
        },
      };
      await instance.attach({ work, via: "call", responseDeadlineMs: 0 });
      setAvailable(true);
      await until(() => renewed.length > 0, "a renewal");
      expect(renewed.at(0)?.held).toBe(false);
      expect(aborted).toBe(false);
      release.resolve(undefined);
    });
  });

  test("a run that ignores its budget times out and gives its slot back", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a", {
      runBudgetMs: 5,
      perCallerConcurrency: 1,
    });
    const stuck = workFor({
      run: async () => await Promise.withResolvers<Answer>().promise,
    });
    expect(
      await instance.attach({
        work: stuck,
        via: "call",
        responseDeadlineMs: 5000,
      }),
    ).toEqual({ status: "timed_out", token: "work-1", repeat: "open" });
    expect(
      await instance.attach({
        work: workFor({ id: "work-2" }),
        via: "call",
        responseDeadlineMs: 1000,
      }),
    ).toMatchObject({ status: "finished" });
  });

  test("identical calls during a store outage run the work once", async () => {
    const { store, setAvailable } = createFakeStore();
    setAvailable(false);
    const instance = createInstance(store, "a");
    let runs = 0;
    const gate = deferred();
    const work = workFor({
      run: async (args) => {
        runs += 1;
        await gate.promise;
        return { query: args.query, complete: true };
      },
    });
    const calls = [1, 2, 3].map(
      async () =>
        await instance.attach({ work, via: "call", responseDeadlineMs: 1000 }),
    );
    await until(() => runs > 0, "the run to start");
    gate.resolve(undefined);
    const outcomes = await Promise.all(calls);
    expect(outcomes.map(({ status }) => status)).toEqual([
      "finished",
      "finished",
      "finished",
    ]);
    expect(runs).toBe(1);
  });

  test("a stored answer that no longer parses reads as absent", async () => {
    const { store } = createFakeStore();
    await store.writeFinished("work-1", "{not json", 1000);
    const instance = createInstance(store, "a");
    let runs = 0;
    const outcome = await instance.attach({
      work: workFor({
        run: async (args) => {
          runs += 1;
          return { query: args.query, complete: true };
        },
      }),
      via: "call",
      responseDeadlineMs: 1000,
    });
    expect(outcome.status).toBe("finished");
    expect(runs).toBe(1);
  });

  describe("a run that runs out of time", () => {
    type Observed = {
      steps: ContinuationStep[];
      storeErrors: { operation: string; error: ContinuationStoreError }[];
    };

    const observedInstance = (
      store: ContinuationStore,
      ownerId: string,
      overrides: Partial<PublicReadContinuationLimits> = {},
    ) => {
      const observed: Observed = { steps: [], storeErrors: [] };
      let clock = 0;
      const instance = createPublicReadContinuation<Args, Answer, Progress>({
        codec,
        store,
        ownerId,
        limits: { ...limits, ...overrides },
        now: () => clock,
        sleep: neverElapses,
        onStep: (step) => {
          observed.steps.push(step);
        },
        onStoreError: (operation, error) => {
          observed.storeErrors.push({ operation, error });
        },
      });
      return {
        instance,
        observed,
        pass: (ms: number) => {
          clock += ms;
        },
      };
    };

    /** A statement cancelled at its budget, thrown or answered in the value. */
    const timingOut = (
      how: "thrown" | "answered",
      gate: Promise<undefined>,
    ) => {
      const counter = { runs: 0 };
      const work = {
        ...workFor({ readFailure: () => "timed_out" }),
        run: async (args: Args) => {
          counter.runs += 1;
          await gate;
          if (how === "thrown") {
            throw new Error("canceling statement due to statement timeout");
          }
          return Result.ok({ query: args.query, complete: false });
        },
        judge: ({ complete }: Answer) =>
          complete
            ? { type: "complete" as const }
            : { type: "timed_out" as const },
      };
      return { work, runs: () => counter.runs };
    };

    type TimedOut = Extract<
      ContinuationOutcome<Answer, Progress>,
      { status: "timed_out" }
    >;
    const OPEN: Extract<TimedOut, { repeat: "open" }> = {
      status: "timed_out",
      token: "work-1",
      repeat: "open",
    };
    const CLOSED: Extract<TimedOut, { repeat: "closed" }> = {
      status: "timed_out",
      token: "work-1",
      repeat: "closed",
      retryAfterMs: limits.retentionMs,
    };

    test.each(["thrown", "answered"] as const)(
      "%s: a token hears it once, its repeat runs once, then nothing runs it",
      async (how) => {
        const { store } = createFakeStore();
        const { instance } = observedInstance(store, "a", { maxAttempts: 5 });
        const gate = deferred();
        const { work, runs } = timingOut(how, gate.promise);
        expect(
          await instance.attach({ work, via: "call", responseDeadlineMs: 0 }),
        ).toMatchObject({ status: "running" });
        gate.resolve(undefined);
        const poll = async () =>
          await instance.attach({
            work,
            via: "token",
            responseDeadlineMs: 1000,
          });
        // Polls before the timeout is told never run it again.
        expect(await poll()).toEqual(OPEN);
        expect(runs()).toBe(1);
        // Told once, the same token is the documented repeat.
        expect(await poll()).toEqual(CLOSED);
        expect(runs()).toBe(2);
        for (let polls = 0; polls < 3; polls += 1) {
          expect(await poll()).toEqual(CLOSED);
        }
        expect(
          await instance.attach({
            work,
            via: "call",
            responseDeadlineMs: 1000,
          }),
        ).toEqual(CLOSED);
        expect(runs()).toBe(2);
      },
    );

    test("a fresh call repeats it once, and after a second timeout nothing runs it", async () => {
      const { store } = createFakeStore();
      const { instance, observed } = observedInstance(store, "a", {
        maxAttempts: 5,
      });
      const { work, runs } = timingOut("thrown", Promise.resolve(undefined));
      const call = async () =>
        await instance.attach({ work, via: "call", responseDeadlineMs: 1000 });
      expect(await call()).toEqual(OPEN);
      expect(await call()).toEqual(CLOSED);
      expect(await call()).toEqual(CLOSED);
      expect(
        await instance.attach({ work, via: "token", responseDeadlineMs: 1000 }),
      ).toEqual(CLOSED);
      expect(runs()).toBe(2);
      expect(
        observed.steps.flatMap((step) =>
          step.type === "run_settled" ? [[step.attempt, step.outcome]] : [],
        ),
      ).toEqual([
        [1, "timed_out"],
        [2, "timed_out"],
      ]);
    });

    test("a closed timeout says how long until the identical call runs again", async () => {
      const fake = createFakeStore();
      const { instance, pass } = observedInstance(fake.store, "a");
      const { work } = timingOut("thrown", Promise.resolve(undefined));
      const call = async () =>
        await instance.attach({ work, via: "call", responseDeadlineMs: 1000 });
      const elapse = (ms: number) => {
        fake.advance(ms);
        pass(ms);
      };
      await call();
      await call();
      elapse(limits.retentionMs - 4000);
      expect(await call()).toEqual({ ...CLOSED, retryAfterMs: 4000 });
      elapse(4000);
      // The window ended: the work runs again, as a new search.
      expect(await call()).toEqual(OPEN);
    });

    test("an answer after a timeout clears the count of timeouts before it", async () => {
      const fake = createFakeStore();
      const { instance } = observedInstance(fake.store, "a");
      let timesOut = true;
      const work = {
        ...workFor({ readFailure: () => "timed_out" }),
        run: async (args: Args) => {
          await Promise.resolve();
          return timesOut
            ? Result.err("canceling statement due to statement timeout")
            : Result.ok({ query: args.query, complete: false });
        },
      };
      const call = async () =>
        await instance.attach({ work, via: "call", responseDeadlineMs: 1000 });
      expect(await call()).toEqual(OPEN);
      // The repeat answers, and its answer replaces the timeout.
      timesOut = false;
      expect((await call()).status).toBe("finished");
      fake.advance(limits.incompleteRetentionMs);
      timesOut = true;
      // A new timeout is the first again: its repeat is open.
      expect(await call()).toEqual(OPEN);
    });

    test("a token on another task hears the timeout, and its repeat runs there once", async () => {
      const fake = createFakeStore();
      const gate = deferred();
      const owner = observedInstance(fake.store, "a").instance;
      const { work, runs } = timingOut("thrown", gate.promise);
      await owner.attach({ work, via: "call", responseDeadlineMs: 0 });
      gate.resolve(undefined);
      await until(() => fake.hasFinished("work-1"), "the run timed out");
      const other = observedInstance(fake.store, "b").instance;
      const poll = async () =>
        await other.attach({ work, via: "token", responseDeadlineMs: 1000 });
      expect(await poll()).toEqual(OPEN);
      expect(runs()).toBe(1);
      expect(await poll()).toEqual(CLOSED);
      expect(await poll()).toEqual(CLOSED);
      expect(runs()).toBe(2);
    });

    /** An instance whose follow polls come round, on a clock that stands. */
    const followingInstance = (store: ContinuationStore, ownerId: string) =>
      createPublicReadContinuation<Args, Answer, Progress>({
        codec,
        store,
        ownerId,
        limits,
        now: () => 0,
        // A follow poll yields to the run it follows, on no clock at all.
        sleep: async () => {
          await Promise.resolve();
        },
      });

    test("a fresh call following the run on another task ends with its timeout, never runs it again", async () => {
      const fake = createFakeStore();
      const gate = deferred();
      const owner = observedInstance(fake.store, "a").instance;
      const { work, runs } = timingOut("thrown", gate.promise);
      await owner.attach({ work, via: "call", responseDeadlineMs: 0 });
      const following = followingInstance(fake.store, "b").attach({
        work,
        via: "call",
        responseDeadlineMs: 1000,
      });
      gate.resolve(undefined);
      expect(await following).toEqual(OPEN);
      expect(runs()).toBe(1);
    });

    test("a call following a repeat ends with the repeat's timeout, not the one it found", async () => {
      const fake = createFakeStore();
      const gate = deferred();
      const owner = observedInstance(fake.store, "a").instance;
      let first = true;
      const counter = { runs: 0 };
      const work = {
        ...workFor({ readFailure: () => "timed_out" }),
        run: async () => {
          counter.runs += 1;
          if (!first) {
            await gate.promise;
          }
          first = false;
          return Result.err("canceling statement due to statement timeout");
        },
      };
      expect(
        await owner.attach({ work, via: "call", responseDeadlineMs: 1000 }),
      ).toEqual(OPEN);
      // The repeat starts on the owner; an identical call follows it.
      await owner.attach({ work, via: "call", responseDeadlineMs: 0 });
      const following = followingInstance(fake.store, "b").attach({
        work,
        via: "call",
        responseDeadlineMs: 1000,
      });
      gate.resolve(undefined);
      expect(await following).toEqual(CLOSED);
      expect(counter.runs).toBe(2);
    });

    test("with the store down, a token on a task that holds nothing runs nothing", async () => {
      const fake = createFakeStore();
      const gate = deferred();
      const owner = observedInstance(fake.store, "a").instance;
      const { work, runs } = timingOut("thrown", gate.promise);
      await owner.attach({ work, via: "call", responseDeadlineMs: 0 });
      gate.resolve(undefined);
      await until(() => fake.hasFinished("work-1"), "the run timed out");
      fake.setAvailable(false);
      const { instance: other, pass } = observedInstance(fake.store, "b");
      const poll = async () =>
        await other.attach({ work, via: "token", responseDeadlineMs: 1000 });
      expect(await poll()).toMatchObject({
        status: "running",
        phase: "not_started",
      });
      expect(await poll()).toMatchObject({ status: "running" });
      // An outage still ends, once it outlasts any run another task had.
      pass(limits.runBudgetMs + 1001);
      expect(await poll()).toEqual({ status: "exhausted", token: "work-1" });
      expect(runs()).toBe(1);
      // The task that ran it still answers from what it kept.
      expect(
        await owner.attach({ work, via: "token", responseDeadlineMs: 1000 }),
      ).toEqual(OPEN);
    });

    test("token calls a store outage left blind end with the outage, and leave the attempts alone", async () => {
      const fake = createFakeStore();
      const gate = deferred();
      const owner = observedInstance(fake.store, "a").instance;
      const { work, runs } = timingOut("thrown", gate.promise);
      // The owner's run holds the lease on the store.
      await owner.attach({ work, via: "call", responseDeadlineMs: 0 });
      const { instance: other, pass } = observedInstance(fake.store, "b", {
        maxAttempts: 2,
      });
      const poll = async () =>
        await other.attach({ work, via: "token", responseDeadlineMs: 0 });
      fake.setAvailable(false);
      // Many quick calls inside a short outage are only told to wait.
      for (let call = 0; call < 10; call += 1) {
        expect((await poll()).status).toBe("running");
        pass(100);
      }
      pass(limits.runBudgetMs);
      // The store answers again: the outage is over for this work.
      fake.setAvailable(true);
      expect((await poll()).status).toBe("running");
      fake.setAvailable(false);
      expect((await poll()).status).toBe("running");
      pass(limits.runBudgetMs);
      expect((await poll()).status).toBe("running");
      // Only an outage longer than any run ends it.
      pass(1001);
      expect(await poll()).toEqual({ status: "exhausted", token: "work-1" });
      fake.setAvailable(true);
      gate.resolve(undefined);
      await until(() => fake.hasFinished("work-1"), "the run timed out");
      // The blind calls counted no run: the repeat still runs here.
      expect(await poll()).toEqual(OPEN);
      expect(
        await other.attach({ work, via: "token", responseDeadlineMs: 1000 }),
      ).toEqual(CLOSED);
      expect(runs()).toBe(2);
    });

    test("telling a timeout never overwrites what a newer run stored meanwhile", async () => {
      const fake = createFakeStore();
      const { work } = timingOut("thrown", Promise.resolve(undefined));
      const owner = observedInstance(fake.store, "a").instance;
      // A run that timed out, and nobody told yet.
      await owner.attach({ work, via: "call", responseDeadlineMs: 0 });
      await until(() => fake.hasFinished("work-1"), "the run timed out");
      const newer = JSON.stringify({
        type: "answer",
        complete: true,
        result: { query: "newer", complete: true },
      });
      // Between this task's read and its write, a repeat elsewhere answers.
      const racing: ContinuationStore = {
        ...fake.store,
        replaceFinished: async (id, expected, finished, ttlMs) => {
          Result.unwrap(await fake.store.writeFinished(id, newer, ttlMs));
          return await fake.store.replaceFinished(
            id,
            expected,
            finished,
            ttlMs,
          );
        },
      };
      const other = observedInstance(racing, "b").instance;
      expect(
        await other.attach({ work, via: "token", responseDeadlineMs: 1000 }),
      ).toEqual(OPEN);
      expect(Result.unwrap(await fake.store.readFinished("work-1"))).toBe(
        newer,
      );
    });

    test("a storm of timeouts does not evict an answer the store refused", async () => {
      const fake = createFakeStore();
      const { instance } = observedInstance(fake.store, "a");
      fake.setAvailable(false);
      const gate = deferred();
      const kept = workFor({
        id: "kept",
        run: async (args) => {
          await gate.promise;
          return { query: args.query, complete: true };
        },
      });
      expect(
        (
          await instance.attach({
            work: kept,
            via: "call",
            responseDeadlineMs: 0,
          })
        ).status,
      ).toBe("running");
      gate.resolve(undefined);
      expect(
        await instance.attach({
          work: kept,
          via: "token",
          responseDeadlineMs: 1000,
        }),
      ).toMatchObject({ status: "finished" });
      for (let index = 0; index < 40; index += 1) {
        const { work } = timingOut("thrown", Promise.resolve(undefined));
        // db-await-in-loop: each timeout must land before the next.
        await instance.attach({
          work: { ...work, workId: `storm-${String(index)}` },
          via: "call",
          responseDeadlineMs: 1000,
        });
      }
      expect(
        await instance.attach({
          work: kept,
          via: "token",
          responseDeadlineMs: 1000,
        }),
      ).toEqual({
        status: "finished",
        result: { query: "kept", complete: true },
      });
    });

    test("every answer and every run is reported, the timeout included", async () => {
      const { store } = createFakeStore();
      const { instance, observed } = observedInstance(store, "a");
      const gate = deferred();
      const { work } = timingOut("answered", gate.promise);
      await instance.attach({ work, via: "call", responseDeadlineMs: 0 });
      gate.resolve(undefined);
      await instance.attach({ work, via: "token", responseDeadlineMs: 1000 });
      expect(observed.steps).toEqual([
        {
          type: "answered",
          workId: "work-1",
          via: "call",
          status: "running",
          phase: "running",
          retryAfterMs: limits.minRetryAfterMs,
          waitedMs: 0,
        },
        {
          type: "run_settled",
          workId: "work-1",
          attempt: 1,
          outcome: "timed_out",
          runMs: 0,
        },
        {
          type: "answered",
          workId: "work-1",
          via: "token",
          status: "timed_out",
          phase: null,
          retryAfterMs: null,
          waitedMs: 0,
        },
      ]);
      expect(observed.storeErrors).toEqual([]);
    });
  });

  test("a store failure is reported, never swallowed", async () => {
    const { store, setAvailable } = createFakeStore();
    setAvailable(false);
    const errors: string[] = [];
    const instance = createPublicReadContinuation<Args, Answer, Progress>({
      codec,
      store,
      ownerId: "a",
      limits,
      now: () => 0,
      sleep: neverElapses,
      onStoreError: (operation, error) => {
        errors.push(`${operation}:${error.type}`);
      },
    });
    expect(
      (
        await instance.attach({
          work: workFor(),
          via: "call",
          responseDeadlineMs: 1000,
        })
      ).status,
    ).toBe("finished");
    expect(errors).toEqual(
      expect.arrayContaining([
        "read_finished:unavailable",
        "acquire_lease:unavailable",
        "count_attempt:unavailable",
      ]),
    );
  });

  test("with the store down, a run without capacity still gives up after its attempts", async () => {
    const { store, setAvailable } = createFakeStore();
    setAvailable(false);
    let clock = 0;
    const instance = createPublicReadContinuation<Args, Answer, Progress>({
      codec,
      store,
      ownerId: "a",
      limits: { ...limits, maxAttempts: 3 },
      now: () => clock,
      sleep: neverElapses,
    });
    let runs = 0;
    const work = workFor({
      readFailure: () => "capacity",
      run: async () => {
        runs += 1;
        throw new Error("no slot");
      },
    });
    const attempt = async (via: "call" | "token") =>
      await instance.attach({ work, via, responseDeadlineMs: 1000 });
    expect((await attempt("call")).status).toBe("running");
    expect((await attempt("call")).status).toBe("running");
    expect((await attempt("call")).status).toBe("running");
    expect(await attempt("call")).toEqual({
      status: "exhausted",
      token: "work-1",
    });
    expect(runs).toBe(3);
    // A token runs nothing it cannot place; an outage that lasts ends it.
    for (let poll = 0; poll < 3; poll += 1) {
      expect((await attempt("token")).status).toBe("running");
      clock += limits.runBudgetMs / 2;
    }
    // Blind for longer than a run and its grace.
    clock += 1001;
    expect(await attempt("token")).toEqual({
      status: "exhausted",
      token: "work-1",
    });
    expect(runs).toBe(3);
  });

  test("a count another task cleared stays cleared here", async () => {
    const { store } = createFakeStore();
    const instance = createInstance(store, "a", { maxAttempts: 2 });
    let runs = 0;
    const work = workFor({
      readFailure: () => "capacity",
      run: async () => {
        runs += 1;
        throw new Error("no slot");
      },
    });
    const attempt = async () =>
      await instance.attach({ work, via: "token", responseDeadlineMs: 1000 });
    await attempt();
    await attempt();
    // Another task finished the work and cleared its count.
    Result.unwrap(await store.clearAttempts("work-1"));
    expect((await attempt()).status).toBe("running");
    expect(runs).toBe(3);
  });

  test("any run outcomes and store outages end within the attempts, a timeout is repeated at most once, and what is final stays final", async () => {
    const RUN_BEHAVIOURS = [
      "complete",
      "incomplete",
      "timed_out_thrown",
      "timed_out_answered",
      "capacity",
      "defect",
    ] as const;
    type RunBehaviour = (typeof RUN_BEHAVIOURS)[number];
    const maxAttempts = 3;
    // Each call moves the clock this far.
    const callMs = 1000;
    // Blind token calls answer "running" for one run budget and its grace.
    const blindCalls = Math.ceil((limits.runBudgetMs + 1000) / callMs) + 1;
    // Runs end within the attempts, and between two calls that reach the
    // store at most `blindCalls` blind token calls answer "running".
    const window = (blindCalls + 1) * (maxAttempts + 2);
    const polls = window + 2;
    type Outcome = ContinuationOutcome<Answer, Progress>;
    /** Exhaustion, or a timeout with no repeat left: nothing runs after it. */
    const isFinal = (outcome: Outcome) =>
      outcome.status === "exhausted" ||
      (outcome.status === "timed_out" && outcome.repeat === "closed");
    /** Still owed an answer: the client calls again. */
    const callsAgain = (outcome: Outcome) =>
      outcome.status === "running" || outcome.status === "timed_out";
    await assertProperty(
      "any run outcomes and store outages end within the attempts, a timeout is repeated at most once, and what is final stays final",
      fc.asyncProperty(
        fc.array(fc.constantFrom(...RUN_BEHAVIOURS), {
          minLength: 1,
          maxLength: polls,
        }),
        fc.array(fc.boolean(), { minLength: polls + 1, maxLength: polls + 1 }),
        async (behaviours, storeUp) => {
          const { store, setAvailable } = createFakeStore();
          let clock = 0;
          const instance = createPublicReadContinuation<Args, Answer, Progress>(
            {
              codec,
              store,
              ownerId: "a",
              limits: { ...limits, maxAttempts },
              now: () => clock,
              sleep: neverElapses,
            },
          );
          let runs = 0;
          let timedOutRuns = 0;
          const behaviourOf = (run: number): RunBehaviour =>
            behaviours.at(Math.min(run, behaviours.length - 1)) ?? "complete";
          const work = {
            ...workFor({
              readFailure: (error) => {
                if (error === "capacity") {
                  return "capacity";
                }
                return error === "timed_out" ? "timed_out" : "defect";
              },
            }),
            run: async (args: Args) => {
              const behaviour = behaviourOf(runs);
              runs += 1;
              if (
                behaviour === "timed_out_answered" ||
                behaviour === "timed_out_thrown"
              ) {
                timedOutRuns += 1;
              }
              switch (behaviour) {
                case "complete":
                  return Result.ok({ query: args.query, complete: true });
                case "incomplete":
                  return Result.ok({ query: args.query, complete: false });
                case "timed_out_answered":
                  return Result.ok({ query: "timed_out", complete: false });
                case "timed_out_thrown":
                  return Result.err("timed_out");
                case "capacity":
                  return Result.err("capacity");
                case "defect":
                  return Result.err("defect");
                default:
                  behaviour satisfies never;
                  throw new Error("unhandled behaviour");
              }
            },
            judge: ({ query, complete }: Answer) => {
              if (query === "timed_out") {
                return { type: "timed_out" as const };
              }
              return complete
                ? { type: "complete" as const }
                : { type: "incomplete" as const };
            },
          };
          const outcomes: Outcome[] = [];
          for (const [index, up] of storeUp.entries()) {
            // A client calls again while told "running" or of a timeout, and
            // here keeps calling after a final answer to see it stay; an
            // answer ends the loop.
            const last = outcomes.at(-1);
            if (last !== undefined && !callsAgain(last)) {
              break;
            }
            setAvailable(up);
            clock += callMs;
            const runsBefore = runs;
            const outcome = await instance.attach({
              work,
              via: index === 0 ? "call" : "token",
              responseDeadlineMs: 1000,
            });
            if (outcome.status === "running") {
              expect(outcome.retryAfterMs).toBeGreaterThanOrEqual(
                limits.minRetryAfterMs,
              );
              expect(outcome.retryAfterMs).toBeLessThanOrEqual(
                limits.maxRetryAfterMs,
              );
            }
            const final = outcomes.find(isFinal);
            if (final !== undefined) {
              // Final means final: the same answer, and no run behind it.
              expect(outcome.status).toBe(final.status);
              expect(isFinal(outcome)).toBe(true);
              expect(runs).toBe(runsBefore);
            }
            outcomes.push(outcome);
          }
          // Something other than "running" within the bound.
          expect(
            outcomes
              .slice(0, window)
              .some(({ status }) => status !== "running"),
          ).toBe(true);
          expect(runs).toBeLessThanOrEqual(maxAttempts);
          // The run that timed out and its one repeat, never a third.
          expect(timedOutRuns).toBeLessThanOrEqual(2);
        },
      ),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  describe("retryAfterMs", () => {
    test("backs off with the run's age, and never past the end of its budget", async () => {
      const { store } = createFakeStore();
      let clock = 0;
      const budgetMs = 60_000;
      const instance = createPublicReadContinuation<Args, Answer, Progress>({
        codec,
        store,
        ownerId: "a",
        limits: { ...limits, runBudgetMs: budgetMs, maxRetryAfterMs: 15_000 },
        now: () => clock,
        sleep: neverElapses,
      });
      const gate = deferred();
      const work = workFor({
        run: async (args) => {
          await gate.promise;
          return { query: args.query, complete: true };
        },
      });
      const retryAfterAt = async (atMs: number) => {
        clock = atMs;
        const outcome = await instance.attach({
          work,
          via: "token",
          responseDeadlineMs: 0,
        });
        if (outcome.status !== "running") {
          throw new Error(`expected running, got ${outcome.status}`);
        }
        return outcome.retryAfterMs;
      };
      await instance.attach({ work, via: "call", responseDeadlineMs: 0 });
      expect(await retryAfterAt(6000)).toBe(3000);
      expect(await retryAfterAt(12_000)).toBe(6000);
      expect(await retryAfterAt(30_000)).toBe(15_000);
      // 4 s of budget left: asking later than that would only wait longer.
      expect(await retryAfterAt(56_000)).toBe(4000);
      gate.resolve(undefined);
    });

    test("stays inside its bounds and backs off until the budget binds", () => {
      const scenario = fc
        .record({
          minRetryAfterMs: fc.integer({ min: 1, max: 5000 }),
          spanMs: fc.integer({ min: 0, max: 60_000 }),
          runBudgetMs: fc.integer({ min: 1, max: 120_000 }),
          backlog: fc.integer({ min: 0, max: 500 }),
          queueWaitMs: fc.integer({ min: 0, max: 120_000 }),
          ages: fc.tuple(
            fc.integer({ min: 0, max: 120_000 }),
            fc.integer({ min: 0, max: 120_000 }),
          ),
        })
        .map(({ minRetryAfterMs, spanMs, ages, ...rest }) => ({
          ...rest,
          minRetryAfterMs,
          maxRetryAfterMs: minRetryAfterMs + spanMs,
          younger: Math.min(...ages),
          older: Math.max(...ages),
        }));
      assertProperty(
        "stays inside its bounds and backs off until the budget binds",
        fc.property(
          scenario,
          ({
            minRetryAfterMs,
            maxRetryAfterMs,
            runBudgetMs,
            backlog,
            queueWaitMs,
            younger,
            older,
          }) => {
            const bounded = {
              ...limits,
              minRetryAfterMs,
              maxRetryAfterMs,
              runBudgetMs,
            };
            const gate = { backlog: () => backlog, concurrency: 16 };
            const at = (runAgeMs: number | null) =>
              suggestedRetryAfterMs({
                gate,
                queueWaitMs,
                limits: bounded,
                runAgeMs,
              });
            for (const runAgeMs of [null, younger, older]) {
              const retryAfterMs = at(runAgeMs);
              expect(retryAfterMs).toBeGreaterThanOrEqual(minRetryAfterMs);
              expect(retryAfterMs).toBeLessThanOrEqual(maxRetryAfterMs);
              if (runAgeMs !== null) {
                // Never later than the moment the budget ends the run.
                expect(retryAfterMs).toBeLessThanOrEqual(
                  Math.max(minRetryAfterMs, runBudgetMs - runAgeMs) + 1,
                );
              }
            }
            const budgetBinds =
              at(older) >= Math.max(minRetryAfterMs, runBudgetMs - older);
            if (!budgetBinds) {
              expect(at(younger)).toBeLessThanOrEqual(at(older));
            }
          },
        ),
        { numRuns: 200, seed: propertySeed() },
      );
    });
  });
});
