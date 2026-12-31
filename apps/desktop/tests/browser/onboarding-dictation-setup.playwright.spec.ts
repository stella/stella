import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { ONBOARDING_STEPS } from "../../src/onboarding/onboarding-types";
import type { OnboardingSnapshot } from "../../src/onboarding/onboarding-types";
import type { DictationSnapshot } from "../../src/onboarding/use-dictation";
import {
  controlMetrics,
  openOnboardingWindow,
  unexpectedNativeCalls,
  WINDOW_EDGE_INSET,
  windowGeometryViolations,
} from "./desktop-window-harness";
import type { DesktopTestPlatform } from "./desktop-window-harness";
import { DICTATION_READY } from "./fixtures/desktop-window-snapshots";
import { emitTauriEvent, tauriInvocations } from "./tauri-ipc";

/**
 * The Dictation step's screens, each drawn in the real setup window at its
 * native size, in both colour schemes: the content stays inside the window,
 * the controls share one scale, and each screen says what it is for.
 */

test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

const STEP: OnboardingSnapshot = {
  activityAvailable: true,
  clipboardAvailable: true,
  activityPermissions: ["accessibility"],
  dictationAvailable: true,
  dictationPermissions: ["microphone", "accessibility"],
  linked: true,
  mode: { type: "tour" },
  step: "dictation",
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

/** Dictation on, the speech model still to download, stella AI offered. */
const DICTATION = {
  ...DICTATION_READY,
  model: { status: "missing" },
} as const satisfies DictationSnapshot;

const setup = en.onboarding.dictationSetup;

const SCREENS = [
  { name: "microphone", title: setup.microphone.title },
  { name: "transcription", title: setup.transcription.title },
  { name: "cleanup", title: setup.cleanup.title },
] as const;

const heading = (page: Page) => page.getByRole("heading", { level: 1 });

/** Continues from the first screen until `title` heads the step. */
const continueTo = async (page: Page, title: string) => {
  // Until the dictation snapshot arrives the step shows only its label, and
  // Continue there leaves the step: read the heading once a screen is drawn.
  await expect(page.locator("[data-dictation-screen]")).toBeVisible();
  for (const screen of SCREENS) {
    if ((await heading(page).textContent()) === title) {
      return;
    }
    await page
      .getByRole("button", { exact: true, name: en.onboarding.continue })
      .click();
    await expect(heading(page)).not.toHaveText(screen.title);
  }
  await expect(heading(page)).toHaveText(title);
};

const expectFits = async (page: Page) => {
  expect(await windowGeometryViolations(page, WINDOW_EDGE_INSET)).toEqual([]);
  const controls = await controlMetrics(page, "main");
  expect(
    new Set(controls.map(({ scale }) => scale)).size,
    JSON.stringify(controls),
  ).toBeLessThanOrEqual(1);
};

for (const scheme of ["light", "dark"] as const) {
  for (const [index, screen] of SCREENS.entries()) {
    test(`dictation setup ${index + 1}, ${screen.name}, fits the window (${scheme})`, async ({
      page,
    }) => {
      await openOnboardingWindow(page, STEP, {
        dictation: DICTATION,
        language: "en",
        platform: "mac",
        scheme,
      });
      await continueTo(page, screen.title);

      await expect(
        page.locator(`[data-dictation-screen=${screen.name}]`),
      ).toBeVisible();
      await expect(
        page.locator("[data-slot=step][aria-current=step]"),
      ).toHaveText(setup.screens[screen.name]);
      await expectFits(page);
    });
  }

  test(`dictation setup names the speaker's own Claude account (${scheme})`, async ({
    page,
  }) => {
    await openOnboardingWindow(page, STEP, {
      dictation: {
        ...DICTATION,
        cleanupComputerMiss: null,
        destination: "cloud",
        destinationChosen: true,
      },
      language: "en",
      platform: "mac",
      scheme,
    });
    await continueTo(page, setup.cleanup.title);

    await expect(page.getByText(setup.cleanup.computer)).toBeVisible();
    await expectFits(page);
  });

  test(`dictation setup with stella AI chosen shows the model and its warning (${scheme})`, async ({
    page,
  }) => {
    await openOnboardingWindow(page, STEP, {
      dictation: {
        ...DICTATION,
        cloudModel: "elevenlabs-direct/scribe-v3",
        destination: "cloud",
        destinationChosen: true,
      },
      language: "en",
      platform: "mac",
      scheme,
    });
    await continueTo(page, setup.transcription.title);

    await expect(page.getByRole("radio", { checked: true })).toHaveValue(
      "cloud",
    );
    await expect(
      page.getByText(
        en.dictation.destination.retentionSummary.replace(
          "{provider}",
          "ElevenLabs",
        ),
      ),
    ).toBeVisible();
    await expectFits(page);
  });
}

for (const platform of [
  "mac",
  "windows",
] as const satisfies readonly DesktopTestPlatform[]) {
  test(`the microphone screen asks for Accessibility only on a Mac (${platform})`, async ({
    page,
  }) => {
    await openOnboardingWindow(page, STEP, {
      dictation: DICTATION,
      language: "en",
      platform,
      scheme: "light",
    });

    await expect(
      page.getByText(en.onboarding.dictationMicrophone),
    ).toBeVisible();
    await expect(
      page.getByText(en.onboarding.dictationAccessibility),
    ).toHaveCount(platform === "mac" ? 1 : 0);
  });
}

test("once allowed, the microphone can be chosen and tested, and says whether it hears you", async ({
  page,
}) => {
  await openOnboardingWindow(page, STEP, {
    dictation: DICTATION,
    language: "en",
    platform: "mac",
    scheme: "light",
  });
  const card = page.locator("[data-permission=microphone]");
  await expect(card.getByRole("combobox")).toHaveCount(0);
  await card.getByRole("button", { name: en.settings.permissionAllow }).click();
  await expect(card.getByRole("combobox")).toHaveText(
    "System default (AirPods Pro 3)",
  );

  await card
    .getByRole("button", { name: en.dictation.microphone.test })
    .click();
  const testStarts = async () =>
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_test_microphone_start",
    );
  await expect.poll(testStarts).toEqual([
    {
      args: { id: null, testId: expect.any(String) },
      command: "dictation_test_microphone_start",
    },
  ]);
  const testId = (await testStarts())[0]?.args["testId"];
  await emitTauriEvent(page, "dictation-microphone-level", {
    testId,
    device: "AirPods Pro 3",
    finished: false,
    levelDb: -20,
    peakDb: -14,
    status: "hearing",
  });
  await expect(card.getByText(en.dictation.microphone.hearing)).toBeVisible();
  await expect(
    card.getByRole("meter", { name: en.dictation.microphone.level }),
  ).toBeVisible();
  await expectFits(page);

  // The name comes back with the test's end, to choose another one.
  await card
    .getByRole("button", { name: en.dictation.microphone.stopTest })
    .click();
  await expect(card.getByRole("combobox")).toBeVisible();
});

test("the transcription choice writes the destination Settings reads", async ({
  page,
}) => {
  await openOnboardingWindow(page, STEP, {
    dictation: DICTATION,
    language: "en",
    platform: "mac",
    scheme: "light",
  });
  await continueTo(page, setup.transcription.title);
  const destinations = async () =>
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "dictation_set_destination",
    );
  const cloud = page.getByRole("radio", {
    name: setup.transcription.cloudTitle,
  });
  const local = page.getByRole("radio", {
    name: setup.transcription.localTitle,
  });
  // stella AI is suggested; nothing is saved by showing it.
  await expect(cloud).toBeChecked();
  expect(await destinations()).toEqual([]);

  await local.check();
  await expect(local).toBeChecked();
  await cloud.check();
  await expect(cloud).toBeChecked();

  await expect.poll(destinations).toEqual([
    { args: { destination: "local" }, command: "dictation_set_destination" },
    { args: { destination: "cloud" }, command: "dictation_set_destination" },
  ]);
});

const LABELLED_MODEL = {
  displayName: "Scribe",
  id: "elevenlabs-direct/scribe",
  provider: "ElevenLabs",
};

test("a model outside the region is not suggested, and says so once chosen", async ({
  page,
}) => {
  await openOnboardingWindow(page, STEP, {
    cloudModels: {
      defaultModelId: null,
      models: [{ ...LABELLED_MODEL, outsideRegion: true, retainsData: false }],
      unavailable: null,
    },
    dictation: DICTATION,
    language: "en",
    platform: "mac",
    scheme: "light",
  });
  await continueTo(page, setup.transcription.title);
  await expect(page.getByRole("radio", { checked: true })).toHaveValue("local");

  await page
    .getByRole("radio", { name: setup.transcription.cloudTitle })
    .check();

  await expect(
    page.getByText(en.dictation.destination.outsideRegion, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(LABELLED_MODEL.provider, { exact: true }),
  ).toBeVisible();
  await expectFits(page);
});

test("stella AI waits until its models are read", async ({ page }) => {
  await openOnboardingWindow(page, STEP, {
    // Never answered: the list stays on its way.
    cloudModels: "pending",
    dictation: { ...DICTATION, destination: "cloud", destinationChosen: true },
    language: "en",
    platform: "mac",
    scheme: "light",
  });
  await continueTo(page, setup.transcription.title);
  const cloud = page.getByRole("radio", {
    name: setup.transcription.cloudTitle,
  });
  const primary = page.locator("[data-step-action=primary]");
  await expect(primary).toBeDisabled();

  await page
    .getByRole("radio", { name: setup.transcription.localTitle })
    .check();
  await expect(cloud).toBeDisabled();
  await expect(primary).toBeEnabled();
});

test("a model whose provider keeps the audio is used only once it is picked", async ({
  page,
}) => {
  await openOnboardingWindow(page, STEP, {
    cloudModels: {
      defaultModelId: LABELLED_MODEL.id,
      models: [{ ...LABELLED_MODEL, outsideRegion: false, retainsData: true }],
      unavailable: null,
    },
    dictation: DICTATION,
    language: "en",
    platform: "mac",
    scheme: "light",
  });
  await continueTo(page, setup.transcription.title);
  await expect(page.getByRole("radio", { checked: true })).toHaveValue("local");

  await page
    .getByRole("radio", { name: setup.transcription.cloudTitle })
    .check();

  const primary = page.locator("[data-step-action=primary]");
  await expect(primary).toBeDisabled();
  await page
    .getByRole("combobox", { name: en.dictation.destination.model })
    .click();
  await page.getByRole("option", { name: LABELLED_MODEL.displayName }).click();
  await expect(primary).toBeEnabled();
  await expect(page.getByText(setup.transcription.cloudBody)).toHaveCount(0);
  await expect(
    page.getByText(en.dictation.destination.retainsData, { exact: true }),
  ).toHaveCount(0);
  const summary = en.dictation.destination.retentionSummary.replace(
    "{provider}",
    () => LABELLED_MODEL.provider,
  );
  const warning = page.getByRole("alert").filter({ hasText: summary });
  const line = warning.getByRole("button", { name: summary });
  await expect(line).toBeVisible();
  await expectFits(page);

  const appearance = await warning.evaluate((root) => {
    const style = getComputedStyle(root);
    const dot = root.querySelector('[aria-hidden="true"]');
    const range = document.createRange();
    range.selectNodeContents(root.querySelector("button") ?? root);
    return {
      background: style.backgroundColor,
      border: style.borderWidth,
      dot: dot?.matches(".bg-warning.rounded-full"),
      lines: range.getClientRects().length,
      tag: root.querySelector('[data-slot="badge"]') !== null,
      text: root.textContent,
    };
  });
  expect(appearance).toEqual({
    background: "rgba(0, 0, 0, 0)",
    border: "0px",
    dot: true,
    lines: 1,
    tag: false,
    text: summary,
  });
  await line.click();
  await expect(
    page.getByText(
      en.dictation.destination.retainsDataWarning.replaceAll(
        "{provider}",
        () => LABELLED_MODEL.provider,
      ),
      { exact: true },
    ),
  ).toBeVisible();
});

test("without stella AI for the account the transcription screen offers this computer alone", async ({
  page,
}) => {
  await openOnboardingWindow(page, STEP, {
    dictation: { ...DICTATION, cloudAccess: "unavailable" },
    language: "en",
    platform: "mac",
    scheme: "light",
  });
  await continueTo(page, setup.transcription.titleLocal);

  await expect(page.getByRole("radio")).toHaveCount(1);
  // The picture beside the step names stella AI; the choice must not.
  await expect(
    page.locator("main").getByText(setup.transcription.cloudTitle),
  ).toHaveCount(0);
  await expectFits(page);
});
