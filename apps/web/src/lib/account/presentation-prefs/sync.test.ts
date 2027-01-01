import { expect, mock, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { DEFAULT_DECISION_TABLE_LAYOUT } from "@/features/case-law/decision-column-preferences.logic";

import { defaultPresentationPrefs } from "./preferences";
import type { PresentationPrefs } from "./preferences";
import { createPresentationPrefsSync } from "./sync";
import {
  createPrefsBroadcastHub,
  createPrefsWriteLock,
} from "./sync.test-fixtures";

test("overlapping theme and sidebar saves from two tabs both survive reload", async () => {
  let cookie = defaultPresentationPrefs;
  const withLock = createPrefsWriteLock();
  const hub = createPrefsBroadcastHub();
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const requests: Partial<PresentationPrefs>[] = [];
  const write = async (patch: Partial<PresentationPrefs>) => {
    const incomingCookie = cookie;
    requests.push(patch);
    if (patch.theme !== undefined) {
      started.resolve(undefined);
      await release.promise;
    }
    cookie = { ...incomingCookie, ...patch };
    return cookie;
  };
  const first = createPresentationPrefsSync({
    initialPrefs: cookie,
    read: async () => await Promise.resolve(cookie),
    write,
    withLock,
    openChannel: hub.open,
  });
  const second = createPresentationPrefsSync({
    initialPrefs: cookie,
    read: async () => await Promise.resolve(cookie),
    write,
    withLock,
    openChannel: hub.open,
  });
  const stopFirst = first.subscribeToPeers();
  const stopSecond = second.subscribeToPeers();
  try {
    const themeSave = first.update(() => ({ theme: "dark" }));
    await started.promise;
    const sidebarSave = second.update(() => ({ sidebarOpen: false }));
    await Promise.resolve();
    await Promise.resolve();
    expect(requests).toEqual([{ theme: "dark" }]);
    release.resolve(undefined);
    await themeSave;
    // Receiving another tab's saved state retains the pending local change.
    expect(second.getSnapshot()).toMatchObject({
      theme: "dark",
      sidebarOpen: false,
    });
    await sidebarSave;
    expect(requests).toEqual([{ theme: "dark" }, { sidebarOpen: false }]);
    expect(first.getSnapshot()).toMatchObject({
      theme: "dark",
      sidebarOpen: false,
    });
    expect(second.getSnapshot()).toMatchObject({
      theme: "dark",
      sidebarOpen: false,
    });
    const reloaded = createPresentationPrefsSync({
      initialPrefs: cookie,
      read: async () => await Promise.resolve(cookie),
      write,
    });
    expect(reloaded.getSnapshot()).toMatchObject({
      theme: "dark",
      sidebarOpen: false,
    });
  } finally {
    release.resolve(undefined);
    stopFirst();
    stopSecond();
  }
  expect(hub.connected()).toBe(0);
});

test("without browser coordination APIs one tab still serializes writes and broadcasts no unsaved prefs", async () => {
  let cookie = defaultPresentationPrefs;
  const sync = createPresentationPrefsSync({
    initialPrefs: cookie,
    read: async () => await Promise.resolve(cookie),
    write: async (patch) => {
      const incomingCookie = cookie;
      await Promise.resolve();
      cookie = { ...incomingCookie, ...patch };
      return cookie;
    },
  });
  const saves = [
    sync.update(() => ({ theme: "dark" })),
    sync.update(() => ({ sidebarOpen: false })),
  ];
  expect(sync.getSnapshot()).toMatchObject({
    theme: "dark",
    sidebarOpen: false,
  });
  await Promise.all(saves);
  expect(cookie).toMatchObject({ theme: "dark", sidebarOpen: false });
  expect(sync.getSnapshot()).toEqual(cookie);
});

test("a failed save rejects its caller and later changes still persist", async () => {
  let cookie = defaultPresentationPrefs;
  const sync = createPresentationPrefsSync({
    initialPrefs: cookie,
    read: async () => await Promise.resolve(cookie),
    write: async (patch) => {
      if (patch.theme !== undefined) {
        throw new Error("Preference save failed");
      }
      cookie = { ...cookie, ...patch };
      return cookie;
    },
  });
  const failed = sync.update(() => ({ theme: "dark" }));
  const saved = sync.update(() => ({ sidebarOpen: false }));
  expect(await rejectionOf(failed)).toMatchObject({
    message: "Preference save failed",
  });
  await saved;
  expect(sync.getSnapshot()).toMatchObject({
    theme: "system",
    sidebarOpen: false,
  });
});

const CZECH_LAYOUTS = { CZE: DEFAULT_DECISION_TABLE_LAYOUT };

/** A browser whose every answer is a new object, as a real one's is. */
const createAnsweringSync = () => {
  let cookie: PresentationPrefs = {
    ...defaultPresentationPrefs,
    decisionLayouts: CZECH_LAYOUTS,
  };
  const sync = createPresentationPrefsSync({
    initialPrefs: cookie,
    read: async () => await Promise.resolve(structuredClone(cookie)),
    write: async (patch) => {
      cookie = structuredClone({ ...cookie, ...patch });
      return await Promise.resolve(cookie);
    },
  });
  const told = mock(() => undefined);
  sync.subscribe(told);
  return { sync, told };
};

test("a write of one part leaves every other part the same object", async () => {
  const { sync, told } = createAnsweringSync();
  const before = sync.getSnapshot();
  await sync.update(() => ({ theme: "dark" }));
  const after = sync.getSnapshot();
  expect(after.theme).toBe("dark");
  expect(after.decisionLayouts).toBe(before.decisionLayouts);
  expect(after.statuteLayouts).toBe(before.statuteLayouts);
  expect(told).toHaveBeenCalledTimes(1);
});

test("a write that changes nothing tells nobody", async () => {
  const { sync, told } = createAnsweringSync();
  const before = sync.getSnapshot();
  await sync.update(({ theme }) => ({
    decisionLayouts: structuredClone(CZECH_LAYOUTS),
    theme,
  }));
  expect(sync.getSnapshot()).toBe(before);
  expect(told).not.toHaveBeenCalled();
});

test("a write of the frame is kept for the next page and leaves this one at rest", async () => {
  const { sync, told } = createAnsweringSync();
  await sync.update(() => ({ matterRows: "pR", matterRoom: 132 }));
  expect(sync.getSnapshot()).toMatchObject({
    matterRows: "pR",
    matterRoom: 132,
  });
  expect(told).not.toHaveBeenCalled();
});
