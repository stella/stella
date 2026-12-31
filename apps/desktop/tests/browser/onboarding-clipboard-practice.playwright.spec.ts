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

test("clicking a sample clip works inside the real SetupStage without moving focus into aria-hidden, and arrows keep working", async ({
  page,
}) => {
  await openOnboardingWindow(page, TRY_IT, {
    language: "en",
    platform: "mac",
    scheme: "dark",
  });
  const stage = page.locator("[data-slot=setup-stage]");
  await expect(stage).toHaveAttribute("inert", "");

  const continueButton = page.getByRole("button", {
    exact: true,
    name: en.onboarding.continue,
  });
  await continueButton.focus();
  await expect(continueButton).toBeFocused();

  await emitTauriEvent(page, ONBOARDING_CLIPBOARD_SHORTCUT_EVENT, undefined);
  await expect(page.locator("[data-sample-clipboard=open]")).toBeVisible();
  await expect(stage).not.toHaveAttribute("inert", "");

  const clips = page.locator("[data-sample-clip-selected]");
  await clips.nth(1).click();
  await expect(clips.nth(1)).toHaveAttribute(
    "data-sample-clip-selected",
    "true",
  );

  // Focus must never enter the aria-hidden stage; Continue stays focused.
  const focusInsideStage = await page.evaluate(() => {
    const active = document.activeElement;
    const stageEl = document.querySelector("[data-slot=setup-stage]");
    return active !== null && (stageEl?.contains(active) ?? false);
  });
  expect(focusInsideStage).toBe(false);
  await expect(continueButton).toBeFocused();

  // Arrow keys continue to work after clicking a clip.
  await page.keyboard.press("ArrowRight");
  await expect(clips.nth(2)).toHaveAttribute(
    "data-sample-clip-selected",
    "true",
  );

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

  // Real repeated Enter while held (first down pastes and closes; second down
  // fires a real repeat keydown that must not activate the focused Continue).
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");

  await expect(page.getByText(en.onboarding.tryPasted)).toBeVisible();
  const advances = (await tauriInvocations(page)).filter(
    ({ command }) => command === "onboarding_advance",
  );
  expect(advances).toEqual([]);
});

test("Enter pastes the selected clip from the moment the clipboard shows", async ({
  page,
}) => {
  await openOnboardingWindow(page, TRY_IT, {
    language: "en",
    platform: "mac",
    scheme: "dark",
  });
  await page
    .getByRole("button", { exact: true, name: en.onboarding.continue })
    .focus();

  // Press as soon as the open clipboard is in the page, before any later task.
  const firstEnterTaken = page.evaluate(
    async () =>
      new Promise<boolean>((resolve) => {
        const observer = new MutationObserver(() => {
          if (document.querySelector("[data-sample-clipboard=open]") === null) {
            return;
          }
          observer.disconnect();
          const enter = new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            code: "Enter",
            key: "Enter",
          });
          document.activeElement?.dispatchEvent(enter);
          resolve(enter.defaultPrevented);
        });
        observer.observe(document.body, {
          attributes: true,
          childList: true,
          subtree: true,
        });
      }),
  );
  await emitTauriEvent(page, ONBOARDING_CLIPBOARD_SHORTCUT_EVENT, undefined);

  expect(await firstEnterTaken).toBe(true);
  await expect(page.getByText(en.onboarding.tryPasted)).toBeVisible();
});
