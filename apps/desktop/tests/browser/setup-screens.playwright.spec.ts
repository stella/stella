import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { panic } from "better-result";

import en from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  ONBOARDING_SCREENS,
  openOnboardingWindow,
} from "./desktop-window-harness";
import { DICTATION_READY } from "./fixtures/desktop-window-snapshots";

// What `conventions-ux` asks of every setup screen, measured on the rendered
// window: a title read at a glance, one line that says why, a picture of the
// product, and one main action that never moves.

/** The screens of the tour; the others open on their own. */
const TOUR_SCREENS = ONBOARDING_SCREENS.filter(({ snapshot }) => {
  const mode: { type: string } = snapshot.mode;
  return mode.type === "tour";
});

/** How much larger the title is than the text under it. */
const TITLE_STEP = 1.8;
const MAX_TITLE_LINES = 2;
const MAX_REASON_LINES = 2;
/** The least of the stage a picture covers; less reads as empty. */
const MIN_PICTURE_SHARE = 0.2;

const measure = async (page: Page) =>
  await page.evaluate(() => {
    const lines = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set(
        [...range.getClientRects()].map(({ bottom }) => Math.round(bottom)),
      ).size;
    };
    const title = document.querySelector("h1");
    const reason = title?.nextElementSibling;
    const stage = document.querySelector("[data-slot=setup-stage]");
    if (!title || !reason || !stage) {
      return null;
    }
    const field = stage.getBoundingClientRect();
    // The part of each piece inside the stage: a piece may run off its edge.
    const pictures = [...stage.querySelectorAll("[data-setup-scene] > *")].map(
      (piece) => {
        const box = piece.getBoundingClientRect();
        const width =
          Math.min(box.right, field.right) - Math.max(box.left, field.left);
        const height =
          Math.min(box.bottom, field.bottom) - Math.max(box.top, field.top);
        return (
          (Math.max(0, width) * Math.max(0, height)) /
          (field.width * field.height)
        );
      },
    );
    const size = (element: Element) =>
      Number.parseFloat(getComputedStyle(element).fontSize);
    return {
      actions: [...document.querySelectorAll("[data-step-action=primary]")].map(
        (action) => {
          const { bottom, right } = action.getBoundingClientRect();
          return { bottom: Math.round(bottom), right: Math.round(right) };
        },
      ),
      picture: Math.max(0, ...pictures),
      reasonLines: lines(reason),
      titleLines: lines(title),
      titleStep: size(title) / size(reason),
    };
  });

for (const language of ["en", "de"] as const) {
  test(`setup screens lead with a short title, its reason and a picture, and keep one main action in place (${language})`, async ({
    page,
  }) => {
    const places = new Set<string>();
    for (const { name, snapshot } of TOUR_SCREENS) {
      await test.step(name, async () => {
        await openOnboardingWindow(page, snapshot, {
          language,
          platform: "mac",
          scheme: "light",
        });
        await expect(page.locator("[data-step-action=primary]")).toHaveCount(1);
        await expect(page.locator("[data-setup-scene]")).toHaveCount(1);
        const screen = await measure(page);
        expect.soft(screen, name).not.toBeNull();
        if (screen === null) {
          return;
        }
        expect
          .soft(screen.titleLines, name)
          .toBeLessThanOrEqual(MAX_TITLE_LINES);
        expect
          .soft(screen.reasonLines, name)
          .toBeLessThanOrEqual(MAX_REASON_LINES);
        expect.soft(screen.titleStep, name).toBeGreaterThanOrEqual(TITLE_STEP);
        expect
          .soft(screen.picture, name)
          .toBeGreaterThanOrEqual(MIN_PICTURE_SHARE);
        for (const place of screen.actions) {
          places.add(JSON.stringify(place));
        }
      });
    }
    expect([...places], "the main action moved between screens").toHaveLength(
      1,
    );
  });
}

const screenOf = (step: string) =>
  TOUR_SCREENS.find(({ snapshot }) => snapshot.step === step)?.snapshot ??
  panic(`No setup screen shows ${step}.`);

const ENGLISH = { language: "en", platform: "mac", scheme: "light" } as const;

test("a permission is asked only on the screen of the feature that uses it", async ({
  page,
}) => {
  const asked: Record<string, string[]> = {};
  for (const { snapshot } of TOUR_SCREENS) {
    await openOnboardingWindow(page, snapshot, ENGLISH);
    asked[snapshot.step] = await page
      .locator("main [data-permission]")
      .evaluateAll((rows: HTMLElement[]) =>
        rows.map((row) => row.dataset["permission"] ?? ""),
      );
  }
  expect(asked).toMatchObject({
    connect: [],
    dictation: ["microphone", "accessibility"],
    done: ["notifications", "openAtLogin"],
    tryIt: [],
    welcome: [],
  });
});

test("a setting the organization decided says so instead of looking broken", async ({
  page,
}) => {
  await openOnboardingWindow(page, screenOf("dictation"), {
    ...ENGLISH,
    dictation: {
      ...DICTATION_READY,
      cloudAccess: "managed",
      destination: "local",
      destinationChosen: true,
    },
  });
  await page
    .getByRole("button", { exact: true, name: en.onboarding.continue })
    .click();
  const answer = page.locator("label", {
    hasText: en.onboarding.dictationSetup.transcription.cloudTitle,
  });
  await expect(answer.getByRole("radio")).toBeDisabled();
  await expect(answer.getByRole("note")).toHaveText(
    en.onboarding.setByOrganization,
  );
});

test("the picture follows a choice at once", async ({ page }) => {
  await openOnboardingWindow(page, screenOf("dictation"), ENGLISH);
  await page
    .getByRole("button", { exact: true, name: en.onboarding.continue })
    .click();
  const spoken = page.locator("[data-slot=setup-stage] [data-setup-focus]", {
    hasText: en.onboarding.scenes.heard,
  });
  await expect(spoken).toHaveAttribute("data-setup-focus", "gone");
  await page
    .getByRole("switch", {
      name: en.dictation.cleanup.title,
    })
    .click();
  await expect(spoken).toHaveAttribute("data-setup-focus", "shown");
});
