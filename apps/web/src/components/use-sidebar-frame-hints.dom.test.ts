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
    }),
  );
  expect(kept).toEqual({ matterRows: "pRr", sideRail: false });
  act(() => result.current(132));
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
      matterRows: "pprr",
    }),
  );
  act(() => result.current(0));
  expect(kept).toEqual({ matterRows: "pprr", sideRail: true });
});

test.each([
  { case: "a list that is not read", isMobile: false, matterRows: undefined },
  { case: "the phone's sheet", isMobile: true, matterRows: "rr" },
])("$case keeps nothing", ({ isMobile, matterRows }) => {
  const { result } = renderHook(() =>
    useSidebarFrameHints({ isCollapsed: false, isMobile, matterRows }),
  );
  if (isMobile) {
    act(() => result.current(90));
  }
  expect(kept).toEqual({});
});
