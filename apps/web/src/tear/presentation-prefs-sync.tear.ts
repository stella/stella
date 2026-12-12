import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { Result } from "better-result";
import * as v from "valibot";

import {
  type PresentationPrefs,
  presentationPrefsSchema,
} from "../lib/account/presentation-prefs/preferences";
import {
  createPresentationPrefsSync,
  type PresentationPrefsSync,
} from "../lib/account/presentation-prefs/sync";

type TabId = "tabA" | "tabB";
const TAB_IDS: readonly TabId[] = ["tabA", "tabB"];

type PendingIo = {
  opId: number;
  tab: TabId;
  kind: "read" | "write";
  patch?: Partial<PresentationPrefs>;
  resolve: () => void;
  reject: (error: Error) => void;
};

type PendingBroadcast = {
  msgId: number;
  from: TabId;
  payload: unknown;
  recipients: FakeChannel[];
};

type FakeChannel = {
  tab: TabId;
  closed: boolean;
  listeners: Set<(event: MessageEvent<unknown>) => void>;
};

type PrefsHarness = {
  serverPrefs: PresentationPrefs;
  tabs: Record<TabId, PresentationPrefsSync>;
  tabChannels: Record<TabId, FakeChannel[]>;
  peerUnsubs: Record<TabId, (() => void)[]>;
  nextOpId: number;
  nextMsgId: number;
  pendingIos: PendingIo[];
  pendingBroadcasts: PendingBroadcast[];
  lockActive: number;
  maxConcurrentLocks: number;
  unlockedIos: number;
  lockQueue: (() => void)[];
  inFlightUpdates: Record<TabId, number>;
  missedBroadcasts: Record<TabId, number>;
  updateFailures: number;
  trackedPromises: Promise<unknown>[];
};

type Act =
  | { op: "updateTheme"; tab: TabId; theme: "light" | "dark" | "system" }
  | { op: "toggleSidebar"; tab: TabId }
  | { op: "settleIo"; opId: number; ok: boolean }
  | { op: "deliverBroadcast"; msgId: number }
  | { op: "subscribePeer"; tab: TabId }
  | { op: "unsubscribePeer"; tab: TabId };

type Reply = { op: Act["op"]; ok: boolean };

type Snap = {
  serverTheme: PresentationPrefs["theme"];
  serverSidebarOpen: boolean;
  tabA: {
    theme: PresentationPrefs["theme"];
    sidebarOpen: boolean;
    inFlight: number;
    peerSubCount: number;
    openChannels: number;
    missedBroadcasts: number;
  };
  tabB: {
    theme: PresentationPrefs["theme"];
    sidebarOpen: boolean;
    inFlight: number;
    peerSubCount: number;
    openChannels: number;
    missedBroadcasts: number;
  };
  pendingIoIds: number[];
  pendingBroadcastIds: number[];
  deliverableBroadcastIds: number[];
  maxConcurrentLocks: number;
  unlockedIos: number;
  updateFailures: number;
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

const prefsSyncHost = host<PrefsHarness, Act, Reply, Snap>({
  open: () => {
    const initial = v.parse(presentationPrefsSchema, {});

    const state: Omit<PrefsHarness, "tabs"> = {
      serverPrefs: { ...initial },
      tabChannels: { tabA: [], tabB: [] },
      peerUnsubs: { tabA: [], tabB: [] },
      nextOpId: 1,
      nextMsgId: 1,
      pendingIos: [],
      pendingBroadcasts: [],
      lockActive: 0,
      maxConcurrentLocks: 0,
      unlockedIos: 0,
      lockQueue: [],
      inFlightUpdates: { tabA: 0, tabB: 0 },
      missedBroadcasts: { tabA: 0, tabB: 0 },
      updateFailures: 0,
      trackedPromises: [],
    };

    const withLock = async (operation: () => Promise<void>) => {
      if (state.lockActive > 0) {
        await new Promise<void>((resolve) => {
          state.lockQueue.push(resolve);
        });
      }
      state.lockActive += 1;
      if (state.lockActive > state.maxConcurrentLocks) {
        state.maxConcurrentLocks = state.lockActive;
      }
      const res = await Result.tryPromise(operation);
      state.lockActive -= 1;
      const wakeNext = state.lockQueue.shift();
      if (wakeNext !== undefined) {
        wakeNext();
      }
      if (Result.isError(res)) {
        await Promise.reject(
          res.error instanceof Error ? res.error : new TypeError("lock error"),
        );
      }
    };

    const makeTab = (tab: TabId): PresentationPrefsSync =>
      createPresentationPrefsSync({
        initialPrefs: { ...initial },
        withLock,
        read: async () => {
          if (state.lockActive === 0) {
            state.unlockedIos += 1;
          }
          const opId = state.nextOpId++;
          return await new Promise<PresentationPrefs>((resolve, reject) => {
            state.pendingIos.push({
              opId,
              tab,
              kind: "read",
              resolve: () => {
                resolve({ ...state.serverPrefs });
              },
              reject,
            });
          });
        },
        write: async (patch) => {
          if (state.lockActive === 0) {
            state.unlockedIos += 1;
          }
          const opId = state.nextOpId++;
          return await new Promise<PresentationPrefs>((resolve, reject) => {
            state.pendingIos.push({
              opId,
              tab,
              kind: "write",
              patch,
              resolve: () => {
                state.serverPrefs = { ...state.serverPrefs, ...patch };
                resolve({ ...state.serverPrefs });
              },
              reject,
            });
          });
        },
        openChannel: () => {
          const entry: FakeChannel = {
            tab,
            closed: false,
            listeners: new Set(),
          };
          state.tabChannels[tab].push(entry);
          return {
            postMessage: (message: unknown) => {
              const target: TabId = tab === "tabA" ? "tabB" : "tabA";
              const recipients = state.tabChannels[target].filter(
                (ch) => !ch.closed,
              );
              state.pendingBroadcasts.push({
                msgId: state.nextMsgId++,
                from: tab,
                payload: message,
                recipients,
              });
            },
            close: () => {
              entry.closed = true;
            },
            addEventListener: (_type, listener) => {
              entry.listeners.add(listener);
            },
            removeEventListener: (_type, listener) => {
              entry.listeners.delete(listener);
            },
          };
        },
      });

    const tabs: Record<TabId, PresentationPrefsSync> = {
      tabA: makeTab("tabA"),
      tabB: makeTab("tabB"),
    };

    return {
      get serverPrefs() {
        return state.serverPrefs;
      },
      set serverPrefs(val: PresentationPrefs) {
        state.serverPrefs = val;
      },
      tabs,
      tabChannels: state.tabChannels,
      peerUnsubs: state.peerUnsubs,
      get nextOpId() {
        return state.nextOpId;
      },
      set nextOpId(val: number) {
        state.nextOpId = val;
      },
      get nextMsgId() {
        return state.nextMsgId;
      },
      set nextMsgId(val: number) {
        state.nextMsgId = val;
      },
      pendingIos: state.pendingIos,
      pendingBroadcasts: state.pendingBroadcasts,
      get lockActive() {
        return state.lockActive;
      },
      set lockActive(val: number) {
        state.lockActive = val;
      },
      get maxConcurrentLocks() {
        return state.maxConcurrentLocks;
      },
      set maxConcurrentLocks(val: number) {
        state.maxConcurrentLocks = val;
      },
      get unlockedIos() {
        return state.unlockedIos;
      },
      set unlockedIos(val: number) {
        state.unlockedIos = val;
      },
      lockQueue: state.lockQueue,
      inFlightUpdates: state.inFlightUpdates,
      missedBroadcasts: state.missedBroadcasts,
      get updateFailures() {
        return state.updateFailures;
      },
      set updateFailures(val: number) {
        state.updateFailures = val;
      },
      trackedPromises: state.trackedPromises,
    };
  },
  act: async (h, a) => {
    if (a.op === "updateTheme" || a.op === "toggleSidebar") {
      h.inFlightUpdates[a.tab] += 1;
      const patch =
        a.op === "updateTheme"
          ? () => ({ theme: a.theme })
          : (latest: PresentationPrefs) => ({
              sidebarOpen: !latest.sidebarOpen,
            });
      const op = Result.tryPromise(async () => {
        await h.tabs[a.tab].update(patch);
      }).then((res) => {
        h.inFlightUpdates[a.tab] -= 1;
        if (Result.isError(res)) {
          h.updateFailures += 1;
        }
        return res;
      });
      h.trackedPromises.push(op);
      await flushMicrotasks();
      return { op: a.op, ok: true };
    }

    if (a.op === "settleIo") {
      const idx = h.pendingIos.findIndex((io) => io.opId === a.opId);
      if (idx === -1) {
        return { op: "settleIo", ok: false };
      }
      const [io] = h.pendingIos.splice(idx, 1);
      if (io === undefined) {
        return { op: "settleIo", ok: false };
      }
      if (a.ok) {
        io.resolve();
      } else {
        io.reject(new TypeError("prefs io failed"));
      }
      await flushMicrotasks();
      return { op: "settleIo", ok: true };
    }

    if (a.op === "deliverBroadcast") {
      const idx = h.pendingBroadcasts.findIndex((m) => m.msgId === a.msgId);
      if (idx === -1) {
        return { op: "deliverBroadcast", ok: false };
      }
      const [msg] = h.pendingBroadcasts.splice(idx, 1);
      if (msg === undefined) {
        return { op: "deliverBroadcast", ok: false };
      }
      const target: TabId = msg.from === "tabA" ? "tabB" : "tabA";
      let delivered = false;
      for (const ch of msg.recipients) {
        if (!ch.closed) {
          for (const listener of ch.listeners) {
            delivered = true;
            listener(new MessageEvent("message", { data: msg.payload }));
          }
        }
      }
      if (!delivered) {
        h.missedBroadcasts[target] += 1;
      }
      await flushMicrotasks();
      return { op: "deliverBroadcast", ok: true };
    }

    if (a.op === "subscribePeer") {
      const unsub = h.tabs[a.tab].subscribeToPeers();
      h.peerUnsubs[a.tab].push(unsub);
      await flushMicrotasks();
      return { op: "subscribePeer", ok: true };
    }

    const unsub = h.peerUnsubs[a.tab].pop();
    if (unsub === undefined) {
      return { op: "unsubscribePeer", ok: false };
    }
    unsub();
    await flushMicrotasks();
    return { op: "unsubscribePeer", ok: true };
  },
  observe: (h) => {
    const snapA = h.tabs.tabA.getSnapshot();
    const snapB = h.tabs.tabB.getSnapshot();
    return {
      serverTheme: h.serverPrefs.theme,
      serverSidebarOpen: h.serverPrefs.sidebarOpen,
      tabA: {
        theme: snapA.theme,
        sidebarOpen: snapA.sidebarOpen,
        inFlight: h.inFlightUpdates.tabA,
        peerSubCount: h.peerUnsubs.tabA.length,
        openChannels: h.tabChannels.tabA.filter((c) => !c.closed).length,
        missedBroadcasts: h.missedBroadcasts.tabA,
      },
      tabB: {
        theme: snapB.theme,
        sidebarOpen: snapB.sidebarOpen,
        inFlight: h.inFlightUpdates.tabB,
        peerSubCount: h.peerUnsubs.tabB.length,
        openChannels: h.tabChannels.tabB.filter((c) => !c.closed).length,
        missedBroadcasts: h.missedBroadcasts.tabB,
      },
      pendingIoIds: h.pendingIos.map((io) => io.opId),
      pendingBroadcastIds: h.pendingBroadcasts.map((m) => m.msgId),
      deliverableBroadcastIds: TAB_IDS.flatMap((sender) => {
        const head = h.pendingBroadcasts.find((m) => m.from === sender);
        return head === undefined ? [] : [head.msgId];
      }),
      maxConcurrentLocks: h.maxConcurrentLocks,
      unlockedIos: h.unlockedIos,
      updateFailures: h.updateFailures,
    };
  },
  close: async (h) => {
    for (const tab of TAB_IDS) {
      while (h.peerUnsubs[tab].length > 0) {
        h.peerUnsubs[tab].pop()?.();
      }
    }
    for (const io of [...h.pendingIos]) {
      io.reject(new TypeError("closed"));
    }
    h.pendingIos.length = 0;
    await flushMicrotasks();
  },
});

export default test<
  Act,
  Record<string, never>,
  { prefs: typeof prefsSyncHost }
>({
  id: "presentation-prefs-sync",
  maxSteps: 16,
  concurrency: 3,
  hosts: { prefs: prefsSyncHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.prefs;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "updateTheme", tab: "tabA", theme: "dark" }, 2),
      choice<Act>({ op: "updateTheme", tab: "tabB", theme: "light" }, 2),
      choice<Act>({ op: "toggleSidebar", tab: "tabA" }, 2),
      choice<Act>({ op: "toggleSidebar", tab: "tabB" }, 2),
      choice<Act>({ op: "subscribePeer", tab: "tabA" }, 2),
      choice<Act>({ op: "subscribePeer", tab: "tabB" }, 2),
    ];
    if (snap.tabA.peerSubCount > 0) {
      out.push(choice<Act>({ op: "unsubscribePeer", tab: "tabA" }, 1));
    }
    if (snap.tabB.peerSubCount > 0) {
      out.push(choice<Act>({ op: "unsubscribePeer", tab: "tabB" }, 1));
    }
    for (const opId of snap.pendingIoIds) {
      out.push(choice<Act>({ op: "settleIo", opId, ok: true }, 4));
      out.push(choice<Act>({ op: "settleIo", opId, ok: false }, 1));
    }
    for (const msgId of snap.deliverableBroadcastIds) {
      out.push(choice<Act>({ op: "deliverBroadcast", msgId }, 4));
    }
    return out;
  },
  act(w, a) {
    w.hosts.prefs.send(a);
  },
  check(w) {
    const snap = w.snapshots.prefs;

    // Origin-wide write lock allows at most one writer at a time, and every read/write runs under it.
    assert(
      snap.maxConcurrentLocks <= 1,
      "single-writer-lock",
      `saw ${snap.maxConcurrentLocks} concurrent lock holders`,
    );
    expect(snap.unlockedIos, "all-io-under-lock").toEqual(0);

    // Channel hygiene: each tab holds at most 1 open BroadcastChannel, and 0 when idle with no peer subscribers.
    for (const [label, tab] of [
      ["tabA", snap.tabA],
      ["tabB", snap.tabB],
    ] as const) {
      assert(
        tab.openChannels <= 1,
        `${label}-at-most-one-channel`,
        `${label} had ${tab.openChannels} open channels`,
      );
      if (tab.peerSubCount === 0 && tab.inFlight === 0) {
        expect(tab.openChannels, `${label}-channel-closed-when-idle`).toEqual(
          0,
        );
      }
    }

    // Convergence at rest: any tab that did not miss a broadcast while unsubscribed agrees with the server state.
    if (
      snap.pendingIoIds.length === 0 &&
      snap.pendingBroadcastIds.length === 0 &&
      snap.tabA.inFlight === 0 &&
      snap.tabB.inFlight === 0
    ) {
      if (snap.tabA.missedBroadcasts === 0) {
        expect(snap.tabA.theme, "tabA-theme-converged").toEqual(
          snap.serverTheme,
        );
        expect(snap.tabA.sidebarOpen, "tabA-sidebar-converged").toEqual(
          snap.serverSidebarOpen,
        );
      }
      if (snap.tabB.missedBroadcasts === 0) {
        expect(snap.tabB.theme, "tabB-theme-converged").toEqual(
          snap.serverTheme,
        );
        expect(snap.tabB.sidebarOpen, "tabB-sidebar-converged").toEqual(
          snap.serverSidebarOpen,
        );
      }
    }
  },
});
