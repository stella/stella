import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { createRequire } from "node:module";
import { setImmediate as nextMacrotask } from "node:timers/promises";

/** What a task returns is its rest, when that is a function. */
type ReactTask = (didTimeout: boolean) => unknown;

type ReactScheduler = {
  unstable_IdlePriority: number;
  unstable_NormalPriority: number;
  unstable_scheduleCallback: (
    priority: number,
    callback: ReactTask,
    options?: { delay: number },
  ) => unknown;
};

// Every scheduled task carries an id from one counter, in scheduling order.
const taskId = (task: unknown): number =>
  typeof task === "object" &&
  task !== null &&
  "id" in task &&
  typeof task.id === "number"
    ? task.id
    : panic("React's scheduler returned a task without a numeric id");

const isReactScheduler = (value: unknown): value is ReactScheduler =>
  typeof value === "object" &&
  value !== null &&
  "unstable_IdlePriority" in value &&
  typeof value.unstable_IdlePriority === "number" &&
  "unstable_NormalPriority" in value &&
  typeof value.unstable_NormalPriority === "number" &&
  "unstable_scheduleCallback" in value &&
  typeof value.unstable_scheduleCallback === "function";

// react-dom schedules passive effects for commits outside act() through its own
// scheduler instance; resolving it from react-dom reaches that exact queue.
export const loadReactScheduler = (): ReactScheduler => {
  const require = createRequire(import.meta.url);
  const scheduler: unknown = createRequire(require.resolve("react-dom"))(
    "scheduler",
  );
  return isReactScheduler(scheduler)
    ? scheduler
    : panic("react-dom's scheduler does not expose scheduleCallback");
};

/**
 * Resolve once React's scheduler has run every task queued so far and every
 * task that work enqueues. An idle-priority barrier runs after every task
 * queued before it, but not after an idle task enqueued later (that one
 * expires after the barrier). The scheduler exposes no queue inspection, so
 * the drain repeats barriers until one follows the previous with no task
 * scheduled in between: then nothing is left behind the last barrier.
 * Work can also schedule a task from a promise continuation any number of
 * microtask hops after it ran, so each barrier is followed by a full
 * macrotask turn (every pending microtask chain settles) before the next
 * barrier takes its id.
 * Work that never stops enqueueing more never drains; the test runner's hook
 * timeout reports that, exactly as it would for the work itself.
 */
export const drainReactScheduler = async (): Promise<void> => {
  const scheduler = loadReactScheduler();
  const barrier = () => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    const task = scheduler.unstable_scheduleCallback(
      scheduler.unstable_IdlePriority,
      () => {
        resolve(undefined);
      },
    );
    return { id: taskId(task), ran: promise };
  };
  let previous = barrier();
  for (;;) {
    await previous.ran;
    await nextMacrotask();
    const next = barrier();
    if (next.id === previous.id + 1) {
      await next.ran;
      return;
    }
    previous = next;
  }
};

/** Longer than the turn Testing Library yields after a wait has ended. */
const LATE_REACT_WORK_US = 25_000;

/**
 * The time this process has worked, in microseconds. Bun's fake timers also
 * replace `Bun.nanoseconds`, `performance.now` and `process.hrtime`, which
 * start again at zero under them; this one goes on. A process whose scheduler
 * holds late work is never idle, so it does not stand still either.
 */
const workedMicroseconds = (): number => {
  const { system, user } = process.cpuUsage();
  return system + user;
};

/**
 * Lets React's scheduled work, effects among it, run a little later than React
 * asks for. A page shows a state before its effects have run, and how long that
 * lasts depends on the machine; a test that reads what an effect records
 * without waiting for it passes only while it is short. React DOM takes the
 * scheduler's function when it is first loaded, so this runs in a preload.
 *
 * A task that is not due hands itself back to the scheduler. The scheduler's
 * own `delay` waits on a timer: one started under fake timers is gone with
 * them, and the scheduler then waits for it for good.
 */
export const delayReactWork = (): void => {
  const scheduler = loadReactScheduler();
  const schedule = scheduler.unstable_scheduleCallback;
  scheduler.unstable_scheduleCallback = (priority, callback, options) => {
    const due = workedMicroseconds() + LATE_REACT_WORK_US;
    const whenDue: ReactTask = (didTimeout) =>
      workedMicroseconds() < due ? whenDue : callback(didTimeout);
    return schedule(priority, whenDue, options);
  };
};

/**
 * Install the happy-dom globals, keeping the runtime's own `queueMicrotask`.
 * React DOM takes that function once, when it is first loaded, and schedules
 * every update outside act() with it. A window's version does nothing once
 * the window has closed, so a file evaluated again under a new window
 * (`--rerun-each`) would wait for renders that never come.
 */
export const registerDomEnvironment = (
  ...options: Parameters<typeof GlobalRegistrator.register>
): void => {
  const runtimeQueueMicrotask = globalThis.queueMicrotask;
  GlobalRegistrator.register(...options);
  globalThis.queueMicrotask = runtimeQueueMicrotask;
};

/**
 * Remove the happy-dom globals only after React has run every scheduled task,
 * so no callback can touch `window` once it is gone. Updates that land outside
 * act(), such as a popup opening on its own timer while a test waits for it,
 * leave render work in React's scheduler that reads `window` when it runs.
 */
export const unregisterDomEnvironment = async (): Promise<void> => {
  await drainReactScheduler();
  await GlobalRegistrator.unregister();
};
