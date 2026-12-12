import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import { createEventQueue } from "./event-queue";

type QueueHarness = {
  queue: ReturnType<typeof createEventQueue<number>>;
  iterator: AsyncIterator<number>;
  closed: boolean;
  nextValue: number;
  pushedBeforeClose: number[];
  received: number[];
  done: boolean;
  pendingReads: number;
};

type Act = { op: "push" } | { op: "read" } | { op: "close" };
type Reply = { op: Act["op"]; value?: number | null };

type Snap = {
  closed: boolean;
  done: boolean;
  pushedBeforeClose: number[];
  received: number[];
  pendingReads: number;
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

const queueHost = host<QueueHarness, Act, Reply, Snap>({
  open: () => {
    const queue = createEventQueue<number>();
    return {
      queue,
      iterator: queue.items[Symbol.asyncIterator](),
      closed: false,
      nextValue: 1,
      pushedBeforeClose: [],
      received: [],
      done: false,
      pendingReads: 0,
    };
  },
  act: async (h, a) => {
    if (a.op === "push") {
      const value = h.nextValue++;
      if (!h.closed) {
        h.pushedBeforeClose.push(value);
      }
      h.queue.push(value);
      await flushMicrotasks();
      return { op: "push", value };
    }
    if (a.op === "close") {
      h.closed = true;
      h.queue.close();
      await flushMicrotasks();
      return { op: "close" };
    }
    h.pendingReads += 1;
    const readPromise = h.iterator.next().then((res) => {
      h.pendingReads -= 1;
      if (res.done) {
        h.done = true;
      } else {
        h.received.push(res.value);
      }
      return undefined;
    });
    await flushMicrotasks();
    await Promise.race([readPromise, Promise.resolve()]);
    return { op: "read" };
  },
  observe: (h) => ({
    closed: h.closed,
    done: h.done,
    pushedBeforeClose: [...h.pushedBeforeClose],
    received: [...h.received],
    pendingReads: h.pendingReads,
  }),
  close: (h) => {
    h.queue.close();
  },
});

export default test<Act, Record<string, never>, { queue: typeof queueHost }>({
  id: "event-queue",
  maxSteps: 16,
  concurrency: 3,
  hosts: { queue: queueHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.queue;
    const out: Choice<Act>[] = [choice<Act>({ op: "push" }, 3)];
    if (!snap.done && snap.pendingReads === 0) {
      out.push(choice<Act>({ op: "read" }, 3));
    }
    out.push(choice<Act>({ op: "close" }, 1));
    return out;
  },
  act(w, a) {
    w.hosts.queue.send(a);
  },
  check(w) {
    const snap = w.snapshots.queue;
    assert(
      snap.received.length <= snap.pushedBeforeClose.length,
      "no-phantom-items",
      `received ${snap.received.length} items but only ${snap.pushedBeforeClose.length} were pushed before close`,
    );
    for (let i = 0; i < snap.received.length; i += 1) {
      expect(snap.received.at(i), "fifo-order").toEqual(
        snap.pushedBeforeClose.at(i),
      );
    }
    if (snap.done) {
      expect(snap.closed, "done-only-when-closed").toEqual(true);
      expect(snap.received, "all-pushed-drained-before-done").toEqual(
        snap.pushedBeforeClose,
      );
    }
    // Liveness: a parked reader cannot stay pending when unread items exist or the queue is closed.
    if (
      snap.pendingReads > 0 &&
      (snap.received.length < snap.pushedBeforeClose.length || snap.closed)
    ) {
      assert(
        false,
        "parked-reader-must-wake",
        `reader stayed parked with received=${snap.received.length}, pushed=${snap.pushedBeforeClose.length}, closed=${String(snap.closed)}`,
      );
    }
  },
});
