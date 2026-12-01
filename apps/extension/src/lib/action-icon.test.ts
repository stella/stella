import { describe, expect, test } from "bun:test";

import {
  actionIconTone,
  actionTitleParts,
  isExtensionActive,
} from "./action-icon";
import { DESKTOP_LINK_STATE } from "./desktop-link";

describe("extension toolbar active icon", () => {
  test("is active when a web controller is paired", () => {
    expect(
      isExtensionActive({
        desktopState: DESKTOP_LINK_STATE.offline,
        hasController: true,
      }),
    ).toBe(true);
  });

  test("is active when stella desktop is connected even without a web tab", () => {
    expect(
      isExtensionActive({
        desktopState: DESKTOP_LINK_STATE.connected,
        hasController: false,
      }),
    ).toBe(true);
  });

  test("is inactive when neither web nor desktop is connected", () => {
    for (const desktopState of [
      DESKTOP_LINK_STATE.offline,
      DESKTOP_LINK_STATE.waiting,
      DESKTOP_LINK_STATE.incompatible,
    ]) {
      expect(
        isExtensionActive({
          desktopState,
          hasController: false,
        }),
      ).toBe(false);
    }
  });
});

describe("extension toolbar dot tone", () => {
  test("stays green when one line is connected and the other never was", () => {
    expect(
      actionIconTone({
        desktopAllowed: true,
        desktopState: DESKTOP_LINK_STATE.connected,
        hasController: false,
      }),
    ).toBe("active");
    expect(
      actionIconTone({
        desktopAllowed: false,
        desktopState: DESKTOP_LINK_STATE.offline,
        hasController: true,
      }),
    ).toBe("active");
  });

  test("stays green when the website works and the desktop app needs an update", () => {
    expect(
      actionIconTone({
        desktopAllowed: true,
        desktopState: DESKTOP_LINK_STATE.incompatible,
        hasController: true,
      }),
    ).toBe("active");
  });

  test("turns amber when nothing works and the desktop app needs an update", () => {
    expect(
      actionIconTone({
        desktopAllowed: true,
        desktopState: DESKTOP_LINK_STATE.incompatible,
        hasController: false,
      }),
    ).toBe("warning");
  });

  test("shows no dot when nothing is connected and nothing is broken", () => {
    for (const desktopState of [
      DESKTOP_LINK_STATE.offline,
      DESKTOP_LINK_STATE.waiting,
    ]) {
      expect(
        actionIconTone({
          desktopAllowed: true,
          desktopState,
          hasController: false,
        }),
      ).toBe("idle");
    }
    // Access was taken back: a stale incompatible state is not a warning.
    expect(
      actionIconTone({
        desktopAllowed: false,
        desktopState: DESKTOP_LINK_STATE.incompatible,
        hasController: false,
      }),
    ).toBe("idle");
  });
});

describe("extension toolbar tooltip", () => {
  test("names each line with the word the popup shows for it", () => {
    expect(
      actionTitleParts({
        desktopAllowed: true,
        desktopState: DESKTOP_LINK_STATE.connected,
        hasController: false,
      }),
    ).toEqual([
      ["lineWebsite", "lineConnect"],
      ["lineDesktop", "statusConnected"],
    ]);
    expect(
      actionTitleParts({
        desktopAllowed: false,
        desktopState: DESKTOP_LINK_STATE.offline,
        hasController: true,
      }),
    ).toEqual([
      ["lineWebsite", "statusConnected"],
      ["lineDesktop", "lineConnect"],
    ]);
    expect(
      actionTitleParts({
        desktopAllowed: true,
        desktopState: DESKTOP_LINK_STATE.incompatible,
        hasController: false,
      }),
    ).toEqual([
      ["lineWebsite", "lineConnect"],
      ["lineDesktop", "lineUpdateApp"],
    ]);
  });
});
