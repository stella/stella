import { expect, test } from "@playwright/test";

import en from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  ONBOARDING_CLIPBOARD_SHORTCUT_EVENT,
  ONBOARDING_STEPS,
} from "../../src/onboarding/onboarding-types";
import type { OnboardingSnapshot } from "../../src/onboarding/onboarding-types";
import {
  openOnboardingWindow,
  unexpectedNativeCalls,
} from "./desktop-window-harness";
import { emitTauriEvent, tauriInvocations } from "./tauri-ipc";

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

const TRY_IT: OnboardingSnapshot = {
  activityAvailable: true,
  clipboardAvailable: true,
  activityPermissions: ["accessibility"],
  dictationAvailable: true,
  dictationPermissions: ["microphone", "accessibility"],
  linked: true,
  mode: { type: "tour" },
  step: "tryIt",
  steps: [...ONBOARDING_STEPS],
  trayLocation: null,
  trayMenu: [],
  menuBarIcons: {
    battery: null,
    controlCenter: null,
    search: null,
    wifi: null,
  },
  taskbarDate: null,
};

test("clicking a sample clip works inside the real SetupStage while open and restores inert when closed", async ({
  page,
}) => {
  await openOnboardingWindow(page, TRY_IT, {
    language: "en",
    platform: "mac",
    scheme: "dark",
  });
  const stage = page.locator("[data-slot=setup-stage]");
  await expect(stage).toHaveAttribute("inert", "");

  await emitTauriEvent(page, ONBOARDING_CLIPBOARD_SHORTCUT_EVENT, undefined);
  await expect(page.locator("[data-sample-clipboard=open]")).toBeVisible();
  await expect(stage).not.toHaveAttribute("inert", "");

  const secondClip = page.locator("[data-sample-clip-selected]").nth(1);
  await secondClip.click();
  await expect(secondClip).toHaveAttribute("data-sample-clip-selected", "true");

  await page.keyboard.press("Escape");
  await expect(page.locator("[data-sample-clipboard=open]")).toHaveCount(0);
  await expect(stage).toHaveAttribute("inert", "");
});

test("a held Enter pastes the selected clip without triggering the focused Continue button", async ({
  page,
}) => {
  await openOnboardingWindow(page, TRY_IT, {
    language: "en",
    platform: "mac",
    scheme: "dark",
  });
  await emitTauriEvent(page, ONBOARDING_CLIPBOARD_SHORTCUT_EVENT, undefined);
  await expect(page.locator("[data-sample-clipboard=open]")).toBeVisible();

  const continueButton = page.getByRole("button", {
    exact: true,
    name: en.onboarding.continue,
  });
  await continueButton.focus();
  await expect(continueButton).toBeFocused();

  // First Enter pastes and closes; repeated Enter while held must not click Continue.
  await page.evaluate(() => {
    const active = document.activeElement ?? window;
    active.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        code: "Enter",
        key: "Enter",
        repeat: false,
      }),
    );
    active.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        code: "Enter",
        key: "Enter",
        repeat: true,
      }),
    );
    active.dispatchEvent(
      new KeyboardEvent("keyup", {
        bubbles: true,
        cancelable: true,
        code: "Enter",
        key: "Enter",
      }),
    );
  });

  await expect(page.getByText(en.onboarding.tryPasted)).toBeVisible();
  const advances = (await tauriInvocations(page)).filter(
    ({ command }) => command === "onboarding_advance",
  );
  expect(advances).toEqual([]);
});
