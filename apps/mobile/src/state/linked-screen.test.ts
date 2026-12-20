import { describe, expect, test } from "bun:test";
import type { Href } from "expo-router";

import { leaveLinkedScreen } from "./linked-screen";

const navigation = (history: "empty" | "previous") => {
  const actions: Href[] = [];
  return {
    actions,
    cleanup: () => {
      actions.push("cleanup");
    },
    router: {
      back: () => {
        actions.push("back");
      },
      canGoBack: () => history === "previous",
      replace: (target: Href) => {
        actions.push(target);
      },
    },
  };
};

describe("leaving a screen opened by a link", () => {
  for (const source of ["system", "close", "completed"] as const) {
    test(`${source} replaces a lone screen, leaving no route back into it`, () => {
      for (const fallback of [
        "/more",
        "/timers",
        "/tasks",
        "/matters",
      ] as const) {
        const { router, actions } = navigation("empty");
        expect(
          leaveLinkedScreen({ source, router, fallback, focused: true }),
        ).toBe(true);
        expect(actions).toEqual([fallback]);
      }
    });

    test(`${source} never dismisses a different screen`, () => {
      const { router, actions, cleanup } = navigation("previous");
      expect(
        leaveLinkedScreen({
          source,
          router,
          fallback: "/tasks",
          focused: false,
          beforeClose: cleanup,
        }),
      ).toBe(false);
      expect(actions).toEqual([]);
    });
  }

  test("ordinary Android Back is left to the native stack", () => {
    const { router, actions } = navigation("previous");
    expect(
      leaveLinkedScreen({
        source: "system",
        router,
        focused: true,
        fallback: "/matters",
      }),
    ).toBe(false);
    expect(actions).toEqual([]);
  });

  test("a close action runs once before navigating, including Android Back", () => {
    for (const source of ["system", "close"] as const) {
      const { router, actions, cleanup } = navigation("previous");
      expect(
        leaveLinkedScreen({
          source,
          router,
          focused: true,
          fallback: "/more",
          beforeClose: cleanup,
        }),
      ).toBe(true);
      expect(actions).toEqual(["cleanup", "back"]);
    }
  });

  test("a pending save consumes dismissals and succeeds without discarding the intent", () => {
    const { router, actions, cleanup } = navigation("previous");
    const form = {
      router,
      fallback: "/tasks",
      focused: true,
      busy: true,
      beforeClose: cleanup,
    } as const;
    expect(leaveLinkedScreen({ ...form, source: "system" })).toBe(true);
    expect(leaveLinkedScreen({ ...form, source: "close" })).toBe(true);
    expect(actions).toEqual([]);
    expect(leaveLinkedScreen({ ...form, source: "completed" })).toBe(true);
    expect(actions).toEqual(["back"]);
  });
});
