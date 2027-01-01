import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { FrameHints } from "@/lib/account/presentation-prefs/preferences";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const frameHints = await import("@/lib/account/presentation-prefs/frame-hints");
const { useSidebarFrameHints } =
  await import("@/components/use-sidebar-frame-hints");

let kept: Partial<FrameHints> = {};

beforeEach(() => {
  kept = {};
  spyOn(frameHints, "rememberFrameHints").mockImplementation((hints) => {
    kept = { ...kept, ...hints };
  });
});
afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("the room kept stays until the unfolded matter is measured", () => {
  const { result } = renderHook(() =>
    useSidebarFrameHints({
      isCollapsed: false,
      isMobile: false,
      matterRows: "pRr",
      loadedMatterId: "matter-a",
      unfoldedMatterId: "matter-a",
    }),
  );
  expect(kept).toEqual({ matterRows: "pRr", sideRail: false });
  act(() => result.current("matter-a", 132));
  expect(kept).toEqual({
    matterRows: "pRr",
    matterRoom: 132,
    sideRail: false,
  });
});

test("the rail keeps its rows and leaves the room as it was", () => {
  const { result } = renderHook(() =>
    useSidebarFrameHints({
      isCollapsed: true,
      isMobile: false,
      matterRows: "ppRr",
      loadedMatterId: "matter-a",
      unfoldedMatterId: "matter-a",
    }),
  );
  act(() => result.current("matter-a", 0));
  expect(kept).toEqual({ matterRows: "ppRr", sideRail: true });
});

test.each([
  { case: "a list that is not read", isMobile: false, matterRows: undefined },
  { case: "the phone's sheet", isMobile: true, matterRows: "rr" },
])("$case keeps nothing", ({ isMobile, matterRows }) => {
  const { result } = renderHook(() =>
    useSidebarFrameHints({
      isCollapsed: false,
      isMobile,
      matterRows,
      loadedMatterId: "matter-a",
      unfoldedMatterId: null,
    }),
  );
  if (isMobile) {
    act(() => result.current("matter-a", 90));
  }
  expect(kept).toEqual({});
});

// The room is the one matter's that reported it. Another one unfolded has its
// own, which nobody knows before its rows are read.
test.each([{ isCollapsed: false }, { isCollapsed: true }])(
  "another matter unfolded does not take over the room (%j)",
  ({ isCollapsed }) => {
    const { rerender, result } = renderHook(
      (unfolded: { matterRows: string; unfoldedMatterId: string }) =>
        useSidebarFrameHints({
          isCollapsed,
          isMobile: false,
          loadedMatterId: "matter-a",
          ...unfolded,
        }),
      { initialProps: { matterRows: "Rr", unfoldedMatterId: "matter-a" } },
    );
    act(() => result.current("matter-a", 132));
    rerender({ matterRows: "rR", unfoldedMatterId: "matter-b" });
    expect(kept).toMatchObject({ matterRows: "rR", matterRoom: 0 });
  },
);

test("a matter unfolded before the first one was measured has no room of it", () => {
  const { rerender } = renderHook(
    (unfolded: { matterRows: string; unfoldedMatterId: string }) =>
      useSidebarFrameHints({
        isCollapsed: false,
        isMobile: false,
        loadedMatterId: "matter-a",
        ...unfolded,
      }),
    { initialProps: { matterRows: "Rr", unfoldedMatterId: "matter-a" } },
  );
  expect(kept.matterRoom).toBeUndefined();
  rerender({ matterRows: "rR", unfoldedMatterId: "matter-b" });
  expect(kept.matterRoom).toBe(0);
});

// The matter's row reports again whenever it is handed a new function to
// report to: a report that says nothing new must not draw again, or the two
// could go round for ever.
test("a room reported over and over draws no more", () => {
  let drawn = 0;
  const { result } = renderHook(() => {
    drawn += 1;
    return useSidebarFrameHints({
      isCollapsed: false,
      isMobile: false,
      loadedMatterId: "matter-a",
      matterRows: "pRr",
      unfoldedMatterId: "matter-a",
    });
  });
  const report = (room: number) => act(() => result.current("matter-a", room));
  report(132);
  // React may look at the hook once more before it sees that nothing changed.
  report(132);
  const settled = drawn;
  report(132);
  report(132);
  expect(drawn).toBe(settled);
  report(90);
  expect(drawn).toBeGreaterThan(settled);
});
