import { describe, expect, test } from "bun:test";

import { ACTIVITY_DETAILS_ACCESS } from "../src/activity/activity-types";
import {
  ACTIVITY_SETUP_SCREENS,
  activitySetupScreens,
  DETAILS_CHOICE_CAPTURES,
  DETAILS_CHOICES,
  detailsScreenPermissions,
  shownDetailsChoice,
} from "../src/onboarding/activity-setup-steps";
import type { ActivitySetupScreen } from "../src/onboarding/activity-setup-steps";
import { moveFrom, shownScreen } from "../src/onboarding/setup-screens";

const move = (
  screens: readonly ActivitySetupScreen[],
  screen: ActivitySetupScreen,
  direction: "back" | "continue",
) => moveFrom({ direction, order: ACTIVITY_SETUP_SCREENS, screen, screens });

describe("the screens of the Activity step", () => {
  test("come in the order overview, details", () => {
    expect(activitySetupScreens("ready")).toEqual([...ACTIVITY_SETUP_SCREENS]);
  });

  test("always start with the overview", () => {
    for (const detailsAccess of ACTIVITY_DETAILS_ACCESS) {
      expect(activitySetupScreens(detailsAccess).at(0)).toBe("recording");
    }
  });

  test("leave out details where this computer cannot read them or policy keeps them off", () => {
    for (const detailsAccess of ["unavailable", "managed"] as const) {
      expect(activitySetupScreens(detailsAccess)).toEqual(["recording"]);
    }
    for (const detailsAccess of [
      "disabled",
      "ready",
      "accessibilityRequired",
    ] as const) {
      expect(activitySetupScreens(detailsAccess)).toContain("details");
    }
  });
});

describe("the details screen's answer", () => {
  test("shows neither answer as chosen until the user picks one, whatever is stored", () => {
    for (const captureDetails of [true, false]) {
      expect(shownDetailsChoice("unanswered", captureDetails)).toBe("none");
    }
  });

  test("once picked, shows the stored choice", () => {
    for (const choice of DETAILS_CHOICES) {
      expect(
        shownDetailsChoice("answered", DETAILS_CHOICE_CAPTURES[choice]),
      ).toBe(choice);
    }
  });
});

describe("the details screen's permissions", () => {
  test("ask for Accessibility on a Mac while details are recorded", () => {
    expect(
      detailsScreenPermissions({
        captureDetails: true,
        permissions: ["notifications", "accessibility"],
        platform: "mac",
      }),
    ).toEqual(["accessibility"]);
  });

  test("ask for nothing with details off, elsewhere, or when not needed", () => {
    expect(
      detailsScreenPermissions({
        captureDetails: false,
        permissions: ["accessibility"],
        platform: "mac",
      }),
    ).toEqual([]);
    expect(
      detailsScreenPermissions({
        captureDetails: true,
        permissions: ["accessibility"],
        platform: "windows",
      }),
    ).toEqual([]);
    expect(
      detailsScreenPermissions({
        captureDetails: true,
        permissions: [],
        platform: "mac",
      }),
    ).toEqual([]);
  });
});

describe("moving between the screens", () => {
  const all = activitySetupScreens("ready");

  test("Continue walks the screens in order, then leaves the step", () => {
    const visited: ActivitySetupScreen[] = [];
    let screen = all.at(0);
    while (screen !== undefined) {
      visited.push(screen);
      const next = move(all, screen, "continue");
      if (next.type !== "screen") {
        expect(next.type).toBe("leaveForward");
        break;
      }
      screen = next.screen;
    }
    expect(visited).toEqual(all);
  });

  test("Back from the overview leaves for the step before", () => {
    expect(move(all, "recording", "back")).toEqual({ type: "leaveBack" });
  });

  test("details that stop applying while shown hand over to the overview", () => {
    const withoutDetails = activitySetupScreens("managed");
    expect(
      shownScreen({
        order: ACTIVITY_SETUP_SCREENS,
        screen: "details",
        screens: withoutDetails,
      }),
    ).toBe("recording");
    expect(move(withoutDetails, "details", "continue")).toEqual({
      type: "leaveForward",
    });
  });
});
