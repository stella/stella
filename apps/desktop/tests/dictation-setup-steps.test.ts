import { describe, expect, test } from "bun:test";

import {
  applicableDictationScreens,
  DICTATION_SETUP_SCREENS,
  microphoneScreenPermissions,
  shownDestination,
} from "../src/onboarding/dictation-setup-steps";
import { moveFrom, shownScreen } from "../src/onboarding/setup-screens";

describe("the screens of the Dictation step", () => {
  test("go from the microphone to where speech goes, then to what cleans it up", () => {
    expect([...DICTATION_SETUP_SCREENS]).toEqual([
      "microphone",
      "transcription",
      "cleanup",
    ]);
  });

  test("leave cleanup out for a role that may not use AI, which has nothing to decide", () => {
    expect(
      applicableDictationScreens({ cleanupComputerMiss: "notPermitted" }),
    ).toEqual(["microphone", "transcription"]);
  });

  test("an older server does not offer a cleanup route", () => {
    expect(
      applicableDictationScreens({ cleanupComputerMiss: "serverUpdate" }),
    ).toEqual(["microphone", "transcription"]);
  });

  test("keep cleanup when only this computer cannot do it", () => {
    for (const cleanupComputerMiss of [
      null,
      "notOffered",
      "notConnected",
      "usageLimit",
      "notReady",
      "slower",
      "answerRefused",
      "failed",
    ] as const) {
      expect(applicableDictationScreens({ cleanupComputerMiss })).toEqual(
        DICTATION_SETUP_SCREENS,
      );
    }
  });
});

describe("the transcription choice", () => {
  const FRESH = {
    cloudAccess: "available",
    destination: "local",
    destinationChosen: false,
  } as const;

  test("suggests stella AI to a speaker who has not chosen yet", () => {
    expect(shownDestination(FRESH, true)).toBe("cloud");
  });

  test("keeps what the speaker chose", () => {
    expect(shownDestination({ ...FRESH, destinationChosen: true }, true)).toBe(
      "local",
    );
  });

  test("suggests nothing the account or its region cannot use", () => {
    expect(shownDestination(FRESH, false)).toBe("local");
    for (const cloudAccess of ["managed", "unavailable"] as const) {
      expect(shownDestination({ ...FRESH, cloudAccess }, true)).toBe("local");
    }
  });
});

describe("the microphone screen's permissions", () => {
  const BOTH = ["microphone", "accessibility"] as const;

  test("ask for the microphone, then Accessibility, on a Mac", () => {
    expect(microphoneScreenPermissions(BOTH, "mac")).toEqual([
      "microphone",
      "accessibility",
    ]);
    expect(
      microphoneScreenPermissions(["accessibility", "microphone"], "mac"),
    ).toEqual(["microphone", "accessibility"]);
  });

  test("never ask for Accessibility off a Mac", () => {
    expect(microphoneScreenPermissions(BOTH, "windows")).toEqual([
      "microphone",
    ]);
    expect(microphoneScreenPermissions(BOTH, "other")).toEqual(["microphone"]);
  });

  test("ask for nothing the native side does not list", () => {
    expect(microphoneScreenPermissions([], "mac")).toEqual([]);
    expect(microphoneScreenPermissions(["notifications"], "mac")).toEqual([]);
  });
});

/** A step of five screens, as any setup step could have. */
const ORDER = ["one", "two", "three", "four", "five"] as const;
type Screen = (typeof ORDER)[number];

const move = (
  screens: readonly Screen[],
  screen: Screen,
  direction: "back" | "continue",
) => moveFrom({ direction, order: ORDER, screen, screens });

const shown = (screens: readonly Screen[], screen: Screen) =>
  shownScreen({ order: ORDER, screen, screens });

describe("moving between the screens of a step", () => {
  test("Continue walks the screens in order, then leaves the step", () => {
    const visited: Screen[] = [];
    let screen: Screen = ORDER[0];
    for (;;) {
      visited.push(screen);
      const next = move(ORDER, screen, "continue");
      if (next.type !== "screen") {
        expect(next.type).toBe("leaveForward");
        break;
      }
      ({ screen } = next);
    }
    expect(visited).toEqual([...ORDER]);
  });

  test("Back from the first screen leaves for the step before", () => {
    expect(move(ORDER, "one", "back")).toEqual({ type: "leaveBack" });
    expect(move(ORDER, "two", "back")).toEqual({
      screen: "one",
      type: "screen",
    });
  });

  test("Continue and Back skip a screen that does not apply", () => {
    const screens = ["one", "two", "three", "five"] as const;
    expect(move(screens, "three", "continue")).toEqual({
      screen: "five",
      type: "screen",
    });
    expect(move(screens, "five", "back")).toEqual({
      screen: "three",
      type: "screen",
    });
  });

  test("a screen that stops applying while shown hands over to the next", () => {
    const withoutFour = ["one", "two", "three", "five"] as const;
    expect(shown(withoutFour, "four")).toBe("five");
    expect(move(withoutFour, "four", "continue")).toEqual({
      screen: "five",
      type: "screen",
    });
    expect(move(withoutFour, "four", "back")).toEqual({
      screen: "three",
      type: "screen",
    });
    // With nothing after it, the last screen that still applies is shown,
    // and Continue leaves the step.
    const fewest = ["one", "two", "three"] as const;
    expect(shown(fewest, "five")).toBe("three");
    expect(move(fewest, "five", "continue")).toEqual({ type: "leaveForward" });
    expect(move(fewest, "five", "back")).toEqual({
      screen: "three",
      type: "screen",
    });
  });
});
