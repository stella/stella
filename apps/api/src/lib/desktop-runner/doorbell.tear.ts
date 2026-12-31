import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";

import { createRedisDoorbell } from "./doorbell";

type PubSubHandler = (message: string, channel: string) => void;

type PendingOp = {
  opId: number;
  kind: "subscribe" | "unsubscribe";
  channel: string;
  handler?: PubSubHandler;
  resolve: () => void;
  reject: (error: { readonly kind: "redis-error" }) => void;
};

type ScheduledRetry = {
  retryId: number;
  delayMs: number;
  cancelled: boolean;
  run: () => void;
};

type DoorbellHarness = {
  nextOpId: number;
  nextRetryId: number;
  pendingOps: PendingOp[];
  retries: ScheduledRetry[];
  activeSubscriptions: Map<string, PubSubHandler[]>;
  reconnectHandlers: Set<() => void>;
  closedClients: number;
  subscribeAfterClose: number;
  receivedRings: string[];
  expectedRings: string[];
  lastOpSucceeded: boolean;
  stopped: boolean;
  stopFn: (() => Promise<void>) | null;
  publishCount: number;
};

type Act =
  | { op: "resolveOp"; opId: number; ok: boolean }
  | { op: "reconnect" }
  | { op: "fireRetry"; retryId: number }
  | { op: "deliverRedisRing"; sessionId: string }
  | { op: "stop" };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  stopped: boolean;
  pendingOpIds: number[];
  activeRetryIds: number[];
  retryDelays: number[];
  subscriptionCount: number;
  reconnectListenerCount: number;
  closedClients: number;
  subscribeAfterClose: number;
  receivedRings: string[];
  expectedRings: string[];
  lastOpSucceeded: boolean;
};

const toChannelKey = (channel: string | string[] | undefined): string => {
  if (typeof channel === "string") {
    return channel;
  }
  if (Array.isArray(channel)) {
    return channel.join(",");
  }
  return "";
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
};

const doorbellHost = host<DoorbellHarness, Act, Reply, Snap>({
  open: async () => {
    const h: DoorbellHarness = {
      nextOpId: 1,
      nextRetryId: 1,
      pendingOps: [],
      retries: [],
      activeSubscriptions: new Map(),
      reconnectHandlers: new Set(),
      closedClients: 0,
      subscribeAfterClose: 0,
      receivedRings: [],
      expectedRings: [],
      lastOpSucceeded: false,
      stopped: false,
      stopFn: null,
      publishCount: 0,
    };

    const doorbell = createRedisDoorbell({
      createClient: () => ({
        publish: async () => {
          h.publishCount += 1;
          return await Promise.resolve(1);
        },
        subscribe: async (channel, handler) => {
          const channelKey = toChannelKey(channel);
          if (h.closedClients > 0) {
            h.subscribeAfterClose += 1;
          }
          const opId = h.nextOpId++;
          await new Promise<void>((resolve, reject) => {
            h.pendingOps.push({
              opId,
              kind: "subscribe",
              channel: channelKey,
              handler,
              resolve: () => {
                if (h.closedClients === 0) {
                  const existing = h.activeSubscriptions.get(channelKey);
                  if (existing !== undefined) {
                    existing.push(handler);
                  } else {
                    h.activeSubscriptions.set(channelKey, [handler]);
                  }
                }
                resolve();
              },
              reject,
            });
          });
          return 1;
        },
        unsubscribe: async (channel) => {
          const channelKey = toChannelKey(channel);
          const opId = h.nextOpId++;
          await new Promise<void>((resolve, reject) => {
            h.pendingOps.push({
              opId,
              kind: "unsubscribe",
              channel: channelKey,
              resolve: () => {
                h.activeSubscriptions.delete(channelKey);
                resolve();
              },
              reject,
            });
          });
        },
        onReconnect: (handler) => {
          h.reconnectHandlers.add(handler);
          return () => {
            h.reconnectHandlers.delete(handler);
          };
        },
        connect: async () => await Promise.resolve(),
        onClose: () => () => undefined,
        close: () => {
          h.closedClients += 1;
          h.activeSubscriptions.clear();
        },
      }),
      scheduleRetry: (run, ms) => {
        const entry: ScheduledRetry = {
          retryId: h.nextRetryId++,
          delayMs: ms,
          cancelled: false,
          run,
        };
        h.retries.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    });

    h.stopFn = await doorbell.listen("inst-1", (sessionId) => {
      h.receivedRings.push(sessionId);
    });
    await flushMicrotasks();
    return h;
  },
  act: async (h, a) => {
    if (a.op === "resolveOp") {
      const idx = h.pendingOps.findIndex((o) => o.opId === a.opId);
      if (idx === -1) {
        return { op: "resolveOp", ok: false };
      }
      const [op] = h.pendingOps.splice(idx, 1);
      if (op === undefined) {
        return { op: "resolveOp", ok: false };
      }
      h.lastOpSucceeded = a.ok;
      if (a.ok) {
        op.resolve();
      } else {
        op.reject({ kind: "redis-error" });
      }
      await flushMicrotasks();
      return { op: "resolveOp", ok: true };
    }

    if (a.op === "reconnect") {
      // Simulate Bun Redis reconnect: server drops pub/sub state, handlers fire.
      h.activeSubscriptions.clear();
      for (const handler of [...h.reconnectHandlers]) {
        handler();
      }
      await flushMicrotasks();
      return { op: "reconnect", ok: true };
    }

    if (a.op === "fireRetry") {
      const idx = h.retries.findIndex(
        (r) => r.retryId === a.retryId && !r.cancelled,
      );
      if (idx === -1) {
        return { op: "fireRetry", ok: false };
      }
      const [entry] = h.retries.splice(idx, 1);
      if (entry === undefined || entry.cancelled) {
        return { op: "fireRetry", ok: false };
      }
      entry.run();
      await flushMicrotasks();
      return { op: "fireRetry", ok: true };
    }

    if (a.op === "deliverRedisRing") {
      const subscribedCount = [...h.activeSubscriptions.values()].reduce(
        (sum, list) => sum + list.length,
        0,
      );
      if (subscribedCount > 0) {
        h.expectedRings.push(a.sessionId);
      }
      for (const [channel, handlers] of h.activeSubscriptions.entries()) {
        for (const fn of handlers) {
          fn(a.sessionId, channel);
        }
      }
      await flushMicrotasks();
      return { op: "deliverRedisRing", ok: true };
    }

    if (h.stopped || h.stopFn === null) {
      return { op: "stop", ok: false };
    }
    h.stopped = true;
    await h.stopFn();
    await flushMicrotasks();
    return { op: "stop", ok: true };
  },
  observe: (h) => ({
    stopped: h.stopped,
    pendingOpIds: h.pendingOps.map((o) => o.opId),
    activeRetryIds: h.retries.filter((r) => !r.cancelled).map((r) => r.retryId),
    retryDelays: h.retries.map((r) => r.delayMs),
    subscriptionCount: [...h.activeSubscriptions.values()].reduce(
      (sum, list) => sum + list.length,
      0,
    ),
    reconnectListenerCount: h.reconnectHandlers.size,
    closedClients: h.closedClients,
    subscribeAfterClose: h.subscribeAfterClose,
    receivedRings: [...h.receivedRings],
    expectedRings: [...h.expectedRings],
    lastOpSucceeded: h.lastOpSucceeded,
  }),
  close: async (h) => {
    if (!h.stopped && h.stopFn !== null) {
      h.stopped = true;
      await h.stopFn();
    }
    for (const op of [...h.pendingOps]) {
      op.reject({ kind: "redis-error" });
    }
    h.pendingOps.length = 0;
    await flushMicrotasks();
  },
});

export default test<
  Act,
  Record<string, never>,
  { doorbell: typeof doorbellHost }
>({
  id: "desktop-runner-doorbell",
  maxSteps: 16,
  concurrency: 3,
  hosts: { doorbell: doorbellHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.doorbell;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "reconnect" }, 2),
      choice<Act>({ op: "deliverRedisRing", sessionId: "s1" }, 1),
    ];
    for (const opId of snap.pendingOpIds) {
      out.push(choice<Act>({ op: "resolveOp", opId, ok: true }, 3));
      out.push(choice<Act>({ op: "resolveOp", opId, ok: false }, 3));
    }
    for (const retryId of snap.activeRetryIds) {
      out.push(choice<Act>({ op: "fireRetry", retryId }, 3));
    }
    if (!snap.stopped) {
      out.push(choice<Act>({ op: "stop" }, 1));
    }
    return out;
  },
  act(w, a) {
    w.hosts.doorbell.send(a);
  },
  check(w) {
    const snap = w.snapshots.doorbell;

    // Never subscribe the same channel twice concurrently.
    assert(
      snap.subscriptionCount <= 1,
      "at-most-one-subscription",
      `saw ${snap.subscriptionCount} active subscriptions`,
    );

    // At most one retry timer scheduled at any time.
    assert(
      snap.activeRetryIds.length <= 1,
      "at-most-one-retry-timer",
      `saw ${snap.activeRetryIds.length} active retry timers`,
    );

    // Retry delays stay bounded by cap (30_000ms).
    for (const delay of snap.retryDelays) {
      assert(
        delay >= 1000 && delay <= 30_000,
        "retry-delay-bounded",
        `retry delay ${delay} outside [1000, 30000]`,
      );
    }

    // Every ring sent while subscribed is delivered exactly once.
    expect(snap.receivedRings, "rings-delivered-while-subscribed").toEqual(
      snap.expectedRings,
    );

    // A healthy subscribed doorbell whose latest renewal succeeded has no obsolete retry pending.
    if (
      !snap.stopped &&
      snap.subscriptionCount === 1 &&
      snap.pendingOpIds.length === 0 &&
      snap.lastOpSucceeded
    ) {
      expect(snap.activeRetryIds.length, "no-retry-when-subscribed").toEqual(0);
    }

    if (snap.stopped) {
      expect(snap.closedClients, "client-closed-once-on-stop").toEqual(1);
      expect(snap.activeRetryIds.length, "no-retry-after-stop").toEqual(0);
      expect(
        snap.reconnectListenerCount,
        "no-reconnect-listener-after-stop",
      ).toEqual(0);
      expect(snap.subscribeAfterClose, "no-subscribe-after-stop").toEqual(0);
      if (snap.pendingOpIds.length === 0) {
        expect(
          snap.subscriptionCount,
          "no-resurrected-subscription-after-stop",
        ).toEqual(0);
      }
    }
  },
});
