import { expect, test } from "bun:test";

import { inspectorStripRows } from "@/components/inspector/inspector-strip-rows.logic";
import {
  createFrameHintsKeeper,
  sidebarMatterRows,
} from "@/lib/account/presentation-prefs/frame-hints";
import {
  defaultPresentationPrefs,
  NO_FRAME_HINTS,
  parsePresentationPrefs,
  serializePresentationPrefs,
} from "@/lib/account/presentation-prefs/preferences";
import type {
  FrameHints,
  PresentationPrefs,
} from "@/lib/account/presentation-prefs/preferences";
import { createPresentationPrefsSync } from "@/lib/account/presentation-prefs/sync";

const HINTS = {
  paneOpen: true,
  paneStrip: "gttgt",
  matterRows: "pprRrrr",
  matterRoom: 128,
  sideRail: true,
};

test("the frame's hints come back from the cookie as they were kept", () => {
  const prefs = { ...parsePresentationPrefs(undefined), ...HINTS };
  expect(parsePresentationPrefs(serializePresentationPrefs(prefs))).toEqual(
    prefs,
  );
});

test("a hint the first paint could not draw falls back alone", () => {
  const parsed = parsePresentationPrefs(
    JSON.stringify({
      paneOpen: true,
      paneStrip: "t".repeat(1000),
      matterRows: "<b>",
      matterRoom: -1,
    }),
  );
  expect(parsed.paneOpen).toBe(true);
  expect(parsed.paneStrip).toBe("");
  expect(parsed.matterRows).toBe("rrr");
  expect(parsed.matterRoom).toBe(0);
});

test("the sidebar keeps how many matters it has and which is unfolded", () => {
  expect(sidebarMatterRows({ pinned: 2, recent: 3, unfoldedRow: 2 })).toBe(
    "ppRrr",
  );
  expect(sidebarMatterRows({ pinned: 0, recent: 90, unfoldedRow: -1 })).toBe(
    "r".repeat(48),
  );
});

test("the strip keeps the shape of its rows and no name", () => {
  expect(
    inspectorStripRows({
      collapsedGroupIds: ["matter:b"],
      groups: {
        visibleGroups: [
          { group: { id: "matter:a" }, tabs: ["Contract", "Letter"] },
          { group: { id: "matter:b" }, tabs: ["Secret"] },
        ],
        ungroupedTabs: ["Chat"],
      },
    }),
  ).toBe("gttgt");
});

const createKeeper = (isCurrent: () => boolean = () => true) => {
  let kept: FrameHints = HINTS;
  const scheduled = new Set<() => void>();
  const writes: Partial<FrameHints>[] = [];
  const keeper = createFrameHintsKeeper({
    isCurrent,
    read: () => kept,
    schedule: (write) => {
      scheduled.add(write);
      return () => {
        scheduled.delete(write);
      };
    },
    write: async (hints) => {
      writes.push(hints);
      kept = { ...kept, ...hints };
      await Promise.resolve();
    },
  });
  const pass = () => {
    for (const write of [...scheduled]) {
      scheduled.delete(write);
      write();
    }
  };
  return { ...keeper, kept: () => kept, pass, writes };
};

test("a burst of changes is one write, and an unchanged frame is none", () => {
  const { pass, remember, writes } = createKeeper();
  remember({ paneStrip: "t" });
  remember({ paneOpen: false });
  pass();
  expect(writes).toEqual([{ paneStrip: "t", paneOpen: false }]);
  remember({ paneStrip: "t" });
  pass();
  expect(writes).toHaveLength(1);
});

test("signing out removes the frame's hints and the writes still waiting", async () => {
  const { forget, kept, pass, remember } = createKeeper();
  remember({ paneStrip: "t" });
  await forget();
  pass();
  expect(kept()).toEqual(NO_FRAME_HINTS);
});

test("a page left behind by another organization adds nothing", async () => {
  let current = true;
  const { forget, kept, pass, remember } = createKeeper(() => current);
  remember({ paneStrip: "t" });
  current = false;
  await forget();
  remember({ paneOpen: true, paneStrip: "gt" });
  pass();
  expect(kept()).toEqual(NO_FRAME_HINTS);
});

// What the browser shows already has the writes still on their way; the cookie
// does not. One of those may fail, too.
test.each([{ isSaved: true }, { isSaved: false }])(
  "a clear waits for the write before it and leaves nothing stored (%j)",
  async ({ isSaved }) => {
    let stored: PresentationPrefs = {
      ...defaultPresentationPrefs,
      paneOpen: true,
    };
    const sent = Promise.withResolvers<undefined>();
    let writes = 0;
    const sync = createPresentationPrefsSync({
      initialPrefs: stored,
      read: async () => await Promise.resolve(stored),
      write: async (patch) => {
        writes += 1;
        if (writes === 1) {
          await sent.promise;
          if (!isSaved) {
            throw new TypeError("offline");
          }
        }
        stored = { ...stored, ...patch };
        return stored;
      },
    });
    const { forget, remember } = createFrameHintsKeeper({
      isCurrent: () => true,
      read: sync.getSnapshot,
      schedule: (write) => {
        write();
        return () => undefined;
      },
      write: async (hints) => await sync.update(() => hints),
    });
    remember({ paneOpen: false });
    expect(sync.getSnapshot().paneOpen).toBe(false);
    let isForgotten = false;
    const forgotten = forget().then(() => {
      isForgotten = true;
      return undefined;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(isForgotten).toBe(false);
    sent.resolve(undefined);
    await forgotten;
    expect(stored).toMatchObject(NO_FRAME_HINTS);
  },
);
