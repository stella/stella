import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { assertProperty } from "@stll/property-testing";

import {
  createRenderReportLog,
  createSsrAdmission,
  createSsrRefusalLog,
  DEFAULT_SSR_MAX_IN_FLIGHT,
  readSsrAdmissionLimits,
  renderFamily,
  SSR_MAX_IN_FLIGHT_ENV,
  SSR_QUEUE_WAIT_MS,
  SSR_SLOT_OVERDUE_MS,
  ssrAdmissionLimitsFor,
} from "./ssr-admission";
import type { HoldRenderWork, SsrRenderReport } from "./ssr-admission";
import { SSR_BUSY_CAUSE, SSR_BUSY_CAUSE_HEADER } from "./ssr-busy";
import { createSharedRenderRefusalLog } from "./ssr-single-flight";

// A clock the test advances; nothing here waits on real time.
const createManualClock = () => {
  let now = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  const schedule: ScheduleTimeout = (callback, delayMs) => {
    const timer = { at: now + delayMs, run: callback };
    timers.add(timer);
    return () => {
      timers.delete(timer);
    };
  };
  const nextDue = () =>
    [...timers]
      .filter((timer) => timer.at <= now)
      .toSorted((left, right) => left.at - right.at)
      .at(0);
  const advance = (ms: number) => {
    now += ms;
    for (let due = nextDue(); due !== undefined; due = nextDue()) {
      timers.delete(due);
      due.run();
    }
  };
  return { schedule, advance, now: () => now };
};

// Lets promise reactions and stream pulls settle; no timer is involved.
const flush = async () => {
  for (let turn = 0; turn < 30; turn++) {
    await Promise.resolve();
  }
};

const anonymousRequest = (signal?: AbortSignal) =>
  new Request("https://stella.test/law/cze/statutes/fixture", {
    ...(signal && { signal }),
  });
const signedInRequest = (signal?: AbortSignal) =>
  new Request("https://stella.test/workspaces", {
    headers: { cookie: "session=fixture" },
    ...(signal && { signal }),
  });

type Render = {
  /** The loader work the render hands to `hold`. */
  loader: PromiseWithResolvers<undefined>;
  /** What the render returns. */
  response: PromiseWithResolvers<Response>;
};

// Each admitted render starts one loader and returns once the test answers it.
const createRenders = () => {
  const started: Render[] = [];
  const render = async (hold: HoldRenderWork) => {
    const entry: Render = {
      loader: Promise.withResolvers<undefined>(),
      response: Promise.withResolvers<Response>(),
    };
    started.push(entry);
    void hold(entry.loader.promise);
    return await entry.response.promise;
  };
  return { started, render };
};

describe("SSR admission limits", () => {
  test("default to the measured bound", () => {
    expect(readSsrAdmissionLimits({}).unwrap()).toEqual(
      ssrAdmissionLimitsFor(DEFAULT_SSR_MAX_IN_FLIGHT),
    );
    expect(
      readSsrAdmissionLimits({ [SSR_MAX_IN_FLIGHT_ENV]: "" }).unwrap(),
    ).toEqual(ssrAdmissionLimitsFor(DEFAULT_SSR_MAX_IN_FLIGHT));
  });

  test("viewer bursts keep the signed-in reserve and a separate crawler ceiling", () => {
    expect(
      readSsrAdmissionLimits({ [SSR_MAX_IN_FLIGHT_ENV]: " 12 " }).unwrap(),
    ).toEqual({
      total: 12,
      anonymous: 9,
      queue: 30,
      anonymousQueue: 27,
      crawlerQueue: 17,
    });
    for (let total = 2; total <= 1024; total++) {
      const limits = ssrAdmissionLimitsFor(total);
      const reserve = total - limits.anonymous;
      expect(reserve).toBeGreaterThanOrEqual(1);
      expect(limits.queue - limits.anonymousQueue).toBe(reserve);
      expect(limits.anonymousQueue).toBe(limits.anonymous * 3);
      expect(limits.crawlerQueue).toBe(limits.anonymous * 2 - 1);
    }
  });

  test("reject a bound that is not a whole number in range", () => {
    for (const raw of ["0", "1", "1025", "8.5", "-4", "many"]) {
      expect(
        readSsrAdmissionLimits({ [SSR_MAX_IN_FLIGHT_ENV]: raw }).isErr(),
      ).toBe(true);
    }
  });
});

describe("SSR admission", () => {
  test.each([10, 12, 100])(
    "a burst of %i documents drains three waiting batches with the same render bound",
    async (count) => {
      const clock = createManualClock();
      const limits = ssrAdmissionLimitsFor(5);
      const admission = createSsrAdmission({
        limits,
        schedule: clock.schedule,
        now: clock.now,
      });
      const { started, render } = createRenders();
      const responses = Array.from({ length: count }, async () =>
        admission.admit(anonymousRequest(), render),
      );
      await flush();
      const admitted = Math.min(
        count,
        limits.anonymous + limits.anonymousQueue,
      );
      expect(admission.state().queued).toBe(admitted - limits.anonymous);
      for (let offset = 0; offset < admitted; offset += limits.anonymous) {
        const running = Math.min(limits.anonymous, admitted - offset);
        expect(started).toHaveLength(offset + running);
        expect(admission.state().running).toBe(running);
        clock.advance(600);
        for (const entry of started.slice(offset)) {
          entry.loader.resolve(undefined);
          entry.response.resolve(new Response(null, { status: 204 }));
        }
        await flush();
      }
      const results = await Promise.all(responses);
      expect(results.filter((result) => result.ok)).toHaveLength(admitted);
      expect(results.filter((result) => result.status === 503)).toHaveLength(
        count - admitted,
      );
      expect(admission.state().running).toBe(0);
    },
  );

  test("queued crawlers leave space and the next free slot for a viewer", async () => {
    const clock = createManualClock();
    const limits = ssrAdmissionLimitsFor(5);
    const admission = createSsrAdmission({ limits, schedule: clock.schedule });
    const { started, render } = createRenders();
    const crawl = async () => {
      const request = anonymousRequest();
      request.headers.set(
        "user-agent",
        "Googlebot/2.1 (+http://www.google.com/bot.html)",
      );
      return await admission.admit(request, render);
    };
    const bots = Array.from(
      { length: limits.anonymous + limits.crawlerQueue },
      crawl,
    );
    await flush();
    expect((await crawl()).status).toBe(503);
    const viewer = admission.admit(
      anonymousRequest(),
      async () => new Response(null, { status: 204 }),
    );
    const signedIn = admission.admit(
      signedInRequest(),
      async () => new Response(null, { status: 204 }),
    );
    expect((await signedIn).ok).toBe(true);
    await flush();
    expect(started).toHaveLength(limits.anonymous);
    const finish = (entry: Render) => {
      entry.loader.resolve(undefined);
      entry.response.resolve(new Response(null, { status: 204 }));
    };
    const first = started.at(0);
    if (first === undefined) {
      expect.unreachable("expected an active crawler");
    }
    finish(first);
    await flush();
    expect((await viewer).ok).toBe(true);
    clock.advance(SSR_QUEUE_WAIT_MS);
    for (const entry of started.slice(1)) {
      finish(entry);
    }
    const results = await Promise.all(bots);
    expect(results.filter((result) => result.ok)).toHaveLength(
      limits.anonymous + 1,
    );
    expect(admission.state().queued).toBe(0);
  });

  test("a slot stays taken after the viewer leaves until the render's loader settles", async () => {
    const clock = createManualClock();
    const admission = createSsrAdmission({
      limits: ssrAdmissionLimitsFor(2),
      schedule: clock.schedule,
    });
    const { started, render } = createRenders();
    const viewer = new AbortController();

    const answered = admission.admit(anonymousRequest(viewer.signal), render);
    await flush();
    viewer.abort();
    started[0]?.response.resolve(new Response("late document"));
    await answered;
    await flush();
    // The response was cancelled with the viewer, but its loader still runs.
    expect(admission.state().running).toBe(1);
    started[0]?.loader.resolve(undefined);
    await flush();
    expect(admission.state()).toEqual({
      running: 0,
      anonymousRunning: 0,
      queued: 0,
      anonymousQueued: 0,
    });
  });

  test("a waiting request whose viewer leaves gives up its place without rendering", async () => {
    const clock = createManualClock();
    const admission = createSsrAdmission({
      limits: ssrAdmissionLimitsFor(2),
      schedule: clock.schedule,
    });
    const { started, render } = createRenders();
    const first = admission.admit(signedInRequest(), render);
    const second = admission.admit(signedInRequest(), render);
    await flush();
    const viewer = new AbortController();
    const waiting = admission.admit(signedInRequest(viewer.signal), render);
    await flush();
    expect(admission.state().queued).toBe(1);
    viewer.abort();
    const abandoned = await waiting;
    expect(abandoned.status).toBe(503);
    expect(abandoned.headers.has(SSR_BUSY_CAUSE_HEADER)).toBe(false);
    expect(admission.state().queued).toBe(0);
    for (const entry of started) {
      entry.loader.resolve(undefined);
      entry.response.resolve(new Response(null, { status: 204 }));
    }
    await Promise.all([first, second]);
    await flush();
    expect(started).toHaveLength(2);
    expect(admission.state().running).toBe(0);
  });

  test("a slot whose work never settles is returned and reported after the overdue limit", async () => {
    const clock = createManualClock();
    const overdue: number[] = [];
    const admission = createSsrAdmission({
      limits: ssrAdmissionLimitsFor(2),
      schedule: clock.schedule,
      onOverdue: (state) => {
        overdue.push(state.running);
      },
    });
    const { started, render } = createRenders();
    const answered = admission.admit(signedInRequest(), render);
    await flush();
    started[0]?.response.resolve(new Response(null, { status: 204 }));
    await answered;
    await flush();
    clock.advance(SSR_SLOT_OVERDUE_MS - 1);
    expect(admission.state().running).toBe(1);
    clock.advance(1);
    expect(admission.state().running).toBe(0);
    expect(overdue).toEqual([0]);
    // The late settlement cannot return the slot a second time.
    started[0]?.loader.resolve(undefined);
    await flush();
    expect(admission.state().running).toBe(0);
  });

  test("each render is reported once when its slot returns, with its status, bytes and duration", async () => {
    const clock = createManualClock();
    const reports: SsrRenderReport[] = [];
    const admission = createSsrAdmission({
      limits: ssrAdmissionLimitsFor(2),
      schedule: clock.schedule,
      now: clock.now,
      onRendered: (report) => {
        reports.push(report);
      },
    });
    const { started, render } = createRenders();
    const answered = admission.admit(
      signedInRequest(),
      async (hold, startRendering) => {
        clock.advance(700);
        startRendering();
        return await render(hold);
      },
    );
    await flush();
    clock.advance(200);
    started[0]?.response.resolve(
      new Response(new Blob(["<p>", "statute", "</p>"]).stream()),
    );
    const response = await answered;
    clock.advance(100);
    expect(await response.text()).toBe("<p>statute</p>");
    expect(reports).toHaveLength(0);
    clock.advance(200);
    started[0]?.loader.resolve(undefined);
    await flush();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      status: 200,
      bytes: "<p>statute</p>".length,
      ms: 1200,
      renderStartMs: 700,
      responseReadyMs: 900,
      bodyEndMs: 1000,
      overdue: false,
    });

    const failing = admission.admit(signedInRequest(), render);
    await flush();
    started[1]?.loader.resolve(undefined);
    started[1]?.response.reject(new Error("render failed"));
    // swallow-ok: the render's own failure is what this step causes
    await failing.catch((_error: unknown) => undefined);
    await flush();
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({
      status: 0,
      bytes: 0,
      renderStartMs: null,
      responseReadyMs: null,
      bodyEndMs: null,
      overdue: false,
    });
  });

  test("the render log names only the path's family, and only for slow, large or overdue renders", () => {
    const lines: string[] = [];
    const log = createRenderReportLog({
      writeDiagnostic: (line) => {
        lines.push(line);
      },
      memory: () => ({ rss: 600_000_000, heapUsed: 300_000_000 }),
    });
    const report = (pathname: string, ms: number, bytes: number) => ({
      request: new Request(`https://stella.test${pathname}?search=private`),
      status: 200,
      bytes,
      ms,
      renderStartMs: 25,
      responseReadyMs: 75,
      bodyEndMs: ms,
      overdue: false,
    });
    log(report("/law/svk/statutes/fixture-act", 100, 2000));
    expect(lines).toHaveLength(0);
    log(report("/law/svk/statutes/fixture-act", 4000, 2_800_000));
    log(report("/workspaces/0f8a2c4e/documents/7b1d", 900, 10));
    const parsed = lines.map((line) => JSON.parse(line) as unknown);
    expect(parsed).toEqual([
      {
        severity: "INFO",
        message: "ssr.render_done",
        route: "/law/svk/statutes",
        status: 200,
        bytes: 2_800_000,
        ms: 4000,
        renderStartMs: 25,
        responseReadyMs: 75,
        bodyEndMs: 4000,
        overdue: false,
        rss: 600_000_000,
        heapUsed: 300_000_000,
      },
      expect.objectContaining({ route: "/other" }),
    ]);
    expect(lines.join("")).not.toContain("private");
    expect(lines.join("")).not.toContain("fixture-act");
  });

  test("the path family comes from a closed set: text typed into an address never reaches the log", () => {
    expect(renderFamily("/")).toBe("/");
    expect(renderFamily("/law/svk/statutes/zakonnik-prace")).toBe(
      "/law/svk/statutes",
    );
    expect(renderFamily("/law/cze/cases/nss/fixture")).toBe("/law/cze/cases");
    expect(renderFamily("/law/eu/cases/court/en/fixture")).toBe(
      "/law/eu/cases",
    );
    expect(renderFamily("/law/eu/courts/court")).toBe("/law/eu/courts");
    expect(renderFamily("/law/xx/cases")).toBe("/law/other");
    expect(renderFamily("/law/cases")).toBe("/law/cases");
    expect(renderFamily("/law")).toBe("/law");
    expect(renderFamily("/workspaces/0f8a2c4e")).toBe("/other");
    for (const [typed, family] of [
      ["/jan.novak@example.cz", "/other"],
      ["/law/jan.novak@example.cz/statutes", "/law/other"],
      ["/law/svk/jan.novak@example.cz", "/law/svk/other"],
      ["/%3Cscript%3E", "/other"],
    ] as const) {
      expect(renderFamily(typed)).toBe(family);
    }
  });

  test("refusal lines come at most once per interval and their counts add up to every refusal", () => {
    const clock = createManualClock();
    const lines: string[] = [];
    const limits = ssrAdmissionLimitsFor(4);
    const record = createSsrRefusalLog({
      limits,
      intervalMs: 10_000,
      schedule: clock.schedule,
      writeDiagnostic: (line) => {
        lines.push(line);
      },
    });
    const state = {
      running: 4,
      anonymousRunning: 3,
      queued: 4,
      anonymousQueued: 3,
    };
    const counted = v.object({
      message: v.literal("ssr.admission_refused"),
      cause: v.literal(SSR_BUSY_CAUSE.ADMISSION),
      refused: v.number(),
      queueFull: v.number(),
      queueDeadline: v.number(),
      byTraffic: v.object({
        credentialed: v.number(),
        viewer: v.number(),
        crawler: v.number(),
      }),
    });
    let refusals = 0;
    for (let second = 0; second < 25; second++) {
      for (let index = 0; index < 7; index++) {
        record(
          index % 3 === 0 ? "queue-deadline" : "queue-full",
          state,
          index % 2 === 0 ? "viewer" : "crawler",
        );
        refusals += 1;
      }
      clock.advance(1000);
    }
    // A quiet interval closes the window; the next refusal is written at once.
    clock.advance(20_000);
    record("queue-full", state, "credentialed");
    refusals += 1;
    clock.advance(20_000);

    const parsed = lines.map((line) => v.parse(counted, JSON.parse(line)));
    expect(parsed.length).toBeLessThanOrEqual(5);
    expect(parsed.at(0)?.refused).toBe(1);
    expect(parsed.at(-1)?.refused).toBe(1);
    expect(parsed.reduce((sum, line) => sum + line.refused, 0)).toBe(refusals);
    expect(parsed.at(-1)?.byTraffic).toEqual({
      credentialed: 1,
      viewer: 0,
      crawler: 0,
    });
    for (const line of parsed) {
      expect(
        line.byTraffic.credentialed +
          line.byTraffic.viewer +
          line.byTraffic.crawler,
      ).toBe(line.refused);
      expect(line.queueFull + line.queueDeadline).toBe(line.refused);
    }
  });

  test.each([9, 12, 99])(
    "shared render refusals preserve reason counts for a burst of %i",
    (count) => {
      const clock = createManualClock();
      const lines: string[] = [];
      const record = createSharedRenderRefusalLog({
        intervalMs: 10_000,
        schedule: clock.schedule,
        writeDiagnostic: (line) => {
          lines.push(line);
        },
      });
      for (let round = 0; round < count / 3; round += 1) {
        record("outcome-unshareable");
        record("reader-limit");
        record("waiter-limit");
      }
      expect(lines).toHaveLength(1);
      clock.advance(10_000);
      const parsed = lines.map((line) => {
        const diagnostic: unknown = JSON.parse(line);
        return diagnostic;
      });
      expect(parsed).toEqual([
        {
          severity: "WARNING",
          message: "ssr.shared_render_refused",
          cause: SSR_BUSY_CAUSE.SHARED_RENDER,
          refused: 1,
          unshareableOutcomes: 1,
          readerLimit: 0,
          waiterLimit: 0,
        },
        {
          severity: "WARNING",
          message: "ssr.shared_render_refused",
          cause: SSR_BUSY_CAUSE.SHARED_RENDER,
          refused: count - 1,
          unshareableOutcomes: count / 3 - 1,
          readerLimit: count / 3,
          waiterLimit: count / 3,
        },
      ]);
    },
  );

  // Every interleaving of arrivals, endings and time: the counted renders are
  // exactly the ones whose work is still alive, never more than the bound, no
  // request waits past its deadline, and everything returns once work stops.
  test("every interleaving keeps the bound and returns each slot exactly when its work stops", async () => {
    await assertProperty(
      "every interleaving keeps the bound and returns each slot exactly when its work stops",
      fc.property(
        fc.integer({ min: 2, max: LARGEST_BOUND }),
        fc.array(stepArbitrary, { maxLength: MOST_STEPS, size: "max" }),
        async (bound, steps) => {
          const limits = ssrAdmissionLimitsFor(bound);
          const clock = createManualClock();
          const admission = createSsrAdmission({
            limits,
            schedule: clock.schedule,
          });
          const arrivals: Arrival[] = [];
          for (const next of steps) {
            const signedInWaitingBefore = arrivals.filter(
              (arrival) =>
                !arrival.anonymous &&
                arrival.render === undefined &&
                !arrival.answered,
            ).length;
            await applyStep({ next, admission, arrivals, clock });
            await flush();
            const state = admission.state();
            // A signed-in arrival is refused at once only when the places
            // kept for signed-in viewers are all taken by signed-in waiters.
            const arrived =
              next.kind === "arrive" ? arrivals.at(-1) : undefined;
            if (
              arrived !== undefined &&
              !arrived.anonymous &&
              arrived.answered &&
              arrived.render === undefined
            ) {
              expect(signedInWaitingBefore).toBeGreaterThanOrEqual(
                limits.queue - limits.anonymousQueue,
              );
            }
            expect(state.anonymousQueued).toBeLessThanOrEqual(
              limits.anonymousQueue,
            );
            expect(state.running).toBeLessThanOrEqual(limits.total);
            expect(state.anonymousRunning).toBeLessThanOrEqual(
              limits.anonymous,
            );
            expect(state.queued).toBeLessThanOrEqual(limits.queue);
            expect(state.running).toBe(arrivals.filter(isAlive).length);
            expect(state.anonymousRunning).toBe(
              arrivals.filter(
                (arrival) => arrival.anonymous && isAlive(arrival),
              ).length,
            );
            const waiting = arrivals.filter(
              (arrival) => arrival.render === undefined && !arrival.answered,
            );
            expect(state.queued).toBe(waiting.length);
            expect(state.anonymousQueued).toBe(
              waiting.filter((arrival) => arrival.anonymous).length,
            );
            // Nobody waits while a slot they may take is free.
            for (const arrival of waiting) {
              expect({
                anonymous: arrival.anonymous,
                couldRun:
                  state.running < limits.total &&
                  (!arrival.anonymous ||
                    state.anonymousRunning < limits.anonymous),
              }).toEqual({ anonymous: arrival.anonymous, couldRun: false });
            }
            for (const arrival of waiting) {
              expect(clock.now() - arrival.arrivedAt).toBeLessThan(
                SSR_QUEUE_WAIT_MS,
              );
            }
          }
          // Stop all work and let every wait run out: the admission is empty.
          for (let round = 0; round < 2; round++) {
            for (const arrival of arrivals) {
              await endRender(arrival, "settle-loader");
              await endRender(arrival, "respond");
              await endRender(arrival, "read-body");
            }
            clock.advance(SSR_QUEUE_WAIT_MS);
            await flush();
          }
          expect(admission.state()).toEqual({
            running: 0,
            anonymousRunning: 0,
            queued: 0,
            anonymousQueued: 0,
          });
          // Each request either rendered once or was answered 503 unrendered.
          for (const arrival of arrivals) {
            const status = await arrival.response
              .then((response) => response.status)
              // swallow-ok: a render that threw is a 500 here, not a refusal
              .catch((_error: unknown) => 500);
            expect(arrival.render === undefined).toBe(status === 503);
          }
        },
      ),
    );
  });
});

const LARGEST_BOUND = 5;
const MOST_STEPS = 60;
// Ticks stay short of the queue deadline so a wait can end inside a run, and
// a run stays short of the overdue limit so only real endings return slots.
const LONGEST_TICK_MS = 900;

type EndHow =
  | "complete"
  | "settle-loader"
  | "respond"
  | "throw"
  | "viewer-leaves"
  | "read-body"
  | "cancel-body";

type Step =
  | { kind: "arrive"; anonymous: boolean }
  | { kind: "end"; pick: number; how: EndHow }
  | { kind: "leave-queue"; pick: number }
  | { kind: "tick"; ms: number };

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("arrive" as const), anonymous: fc.boolean() }),
  fc.record({
    kind: fc.constant("end" as const),
    pick: fc.nat(),
    how: fc.constantFrom<EndHow>(
      "complete",
      "settle-loader",
      "respond",
      "throw",
      "viewer-leaves",
      "read-body",
      "cancel-body",
    ),
  }),
  fc.record({ kind: fc.constant("leave-queue" as const), pick: fc.nat() }),
  fc.record({
    kind: fc.constant("tick" as const),
    ms: fc.integer({ min: 0, max: LONGEST_TICK_MS }),
  }),
);

type Arrival = {
  anonymous: boolean;
  arrivedAt: number;
  viewer: AbortController;
  response: Promise<Response>;
  answered: boolean;
  render: Render | undefined;
  loaderSettled: boolean;
  responded: boolean;
  bodyDone: boolean;
  delivered: Response | undefined;
};

const isAlive = (arrival: Arrival) =>
  arrival.render !== undefined && !(arrival.loaderSettled && arrival.bodyDone);

const applyStep = async ({
  next,
  admission,
  arrivals,
  clock,
}: {
  next: Step;
  admission: ReturnType<typeof createSsrAdmission>;
  arrivals: Arrival[];
  clock: ReturnType<typeof createManualClock>;
}) => {
  switch (next.kind) {
    case "arrive": {
      const viewer = new AbortController();
      const arrival: Arrival = {
        anonymous: next.anonymous,
        arrivedAt: clock.now(),
        viewer,
        response: Promise.resolve(new Response(null)),
        answered: false,
        render: undefined,
        loaderSettled: false,
        responded: false,
        bodyDone: false,
        delivered: undefined,
      };
      arrival.response = admission.admit(
        next.anonymous
          ? anonymousRequest(viewer.signal)
          : signedInRequest(viewer.signal),
        async (hold) => {
          const render: Render = {
            loader: Promise.withResolvers<undefined>(),
            response: Promise.withResolvers<Response>(),
          };
          arrival.render = render;
          void hold(render.loader.promise);
          return await render.response.promise;
        },
      );
      const markAnswered = () => {
        arrival.answered = true;
      };
      void Promise.allSettled([arrival.response.finally(markAnswered)]);
      arrivals.push(arrival);
      return;
    }
    case "tick":
      clock.advance(next.ms);
      return;
    case "leave-queue": {
      const waiting = arrivals.filter(
        (arrival) => arrival.render === undefined && !arrival.answered,
      );
      waiting[next.pick % Math.max(1, waiting.length)]?.viewer.abort();
      return;
    }
    case "end": {
      const live = arrivals.filter(isAlive);
      const arrival = live[next.pick % Math.max(1, live.length)];
      if (arrival !== undefined) {
        await endRender(arrival, next.how);
      }
      return;
    }
    default:
      next satisfies never;
  }
};

const endRender = async (arrival: Arrival, how: EndHow) => {
  const render = arrival.render;
  if (render === undefined) {
    return;
  }
  switch (how) {
    case "complete":
      await endRender(arrival, "settle-loader");
      await endRender(arrival, "respond");
      await endRender(arrival, "read-body");
      return;
    case "settle-loader":
      if (!arrival.loaderSettled) {
        arrival.loaderSettled = true;
        render.loader.resolve(undefined);
      }
      return;
    case "respond":
      if (!arrival.responded) {
        arrival.responded = true;
        render.response.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new TextEncoder().encode("<p>rendered</p>"));
                controller.close();
              },
            }),
          ),
        );
        arrival.delivered = await arrival.response;
        // A viewer that already left never reads it; the gate cancels it.
        arrival.bodyDone ||= arrival.viewer.signal.aborted;
      }
      return;
    case "throw":
      if (!arrival.responded) {
        arrival.responded = true;
        arrival.bodyDone = true;
        render.response.reject(new Error("render failed"));
        // swallow-ok: the render's own failure is what this step causes
        await arrival.response.catch((_error: unknown) => undefined);
      }
      return;
    case "viewer-leaves":
      if (!arrival.viewer.signal.aborted) {
        arrival.viewer.abort();
        arrival.bodyDone ||= arrival.responded;
      }
      return;
    case "read-body":
      if (arrival.delivered !== undefined && !arrival.bodyDone) {
        arrival.bodyDone = true;
        await arrival.delivered.text();
      }
      return;
    case "cancel-body":
      if (arrival.delivered !== undefined && !arrival.bodyDone) {
        arrival.bodyDone = true;
        await arrival.delivered.body?.cancel();
      }
      return;
    default:
      how satisfies never;
  }
};
