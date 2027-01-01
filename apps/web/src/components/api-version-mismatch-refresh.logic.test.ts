import { describe, expect, test } from "bun:test";

import {
  shouldRefreshAfterNavigation,
  shouldRefreshWhenHidden,
} from "./api-version-mismatch-refresh.logic";

describe("version refresh after navigation", () => {
  test("defers the reload while the user stays on the working route", () => {
    expect(
      shouldRefreshAfterNavigation({
        currentPathname: "/workspaces/active-matter",
        previousPathname: "/workspaces/active-matter",
        isReloadHeld: false,
      }),
    ).toBe(false);
  });

  test("refreshes after the router accepts navigation to another route", () => {
    expect(
      shouldRefreshAfterNavigation({
        currentPathname: "/workspaces",
        previousPathname: "/workspaces/active-matter",
        isReloadHeld: false,
      }),
    ).toBe(true);
  });

  test("defers the reload while work that outlives the route is unsaved", () => {
    expect(
      shouldRefreshAfterNavigation({
        currentPathname: "/workspaces",
        previousPathname: "/workspaces/active-matter",
        isReloadHeld: true,
      }),
    ).toBe(false);
  });
});

describe("version refresh when the tab is hidden", () => {
  test("refreshes a hidden tab with nothing unsaved", () => {
    expect(
      shouldRefreshWhenHidden({
        visibilityState: "hidden",
        isReloadHeld: false,
      }),
    ).toBe(true);
  });

  test("keeps a hidden tab with unsaved work", () => {
    expect(
      shouldRefreshWhenHidden({
        visibilityState: "hidden",
        isReloadHeld: true,
      }),
    ).toBe(false);
  });

  test("never refreshes a visible tab", () => {
    expect(
      shouldRefreshWhenHidden({
        visibilityState: "visible",
        isReloadHeld: false,
      }),
    ).toBe(false);
  });
});
