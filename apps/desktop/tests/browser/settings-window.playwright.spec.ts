import { expect, test } from "@playwright/test";

import { SETTINGS_WINDOW_MIN_WIDTH } from "../desktop-window-sizes";
import {
  controlMetrics,
  openSettingsWindow,
  scrollSettingsPaneToEnd,
  SETTINGS_PAGES,
  unexpectedNativeCalls,
  WINDOW_EDGE_INSET,
  WINDOW_VARIANTS,
  windowGeometryViolations,
  wordingForAnotherSystem,
} from "./desktop-window-harness";

// Drawn at twice its size, as on a Retina display.
test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

test("custom words and transfer actions have space above them", async ({
  page,
}) => {
  await openSettingsWindow(page, "dictation", {
    platform: "mac",
    language: "en",
    scheme: "light",
  });
  const word = page.getByRole("button", { name: "Libeňská, 2 misheard forms" });
  await word.scrollIntoViewIfNeeded();
  const group = page.locator("[data-slot=list-group]").filter({ has: word });
  const actions = group.getByRole("button", { name: /^Import/u });
  for (const control of [word, actions]) {
    const inset = await control.evaluate((el) => {
      const list = el.closest("[data-slot=list-group]")?.querySelector("ul");
      const row = Array.from(list?.children ?? []).find((child) =>
        child.contains(el),
      );
      return row
        ? el.getBoundingClientRect().top - row.getBoundingClientRect().top
        : 0;
    });
    expect(inset).toBeGreaterThanOrEqual(12);
  }
  await expect(word).toHaveText("Libeňská");
  await word.hover();
  await expect(page.locator("[data-slot=tooltip-popup]")).toContainText(
    "2 misheard forms",
  );
});

const PAGE_VARIANTS = SETTINGS_PAGES.flatMap((tab) =>
  WINDOW_VARIANTS.map((variant) => ({ tab, variant })),
);

for (const { tab, variant } of PAGE_VARIANTS) {
  test(`settings ${tab} keeps its content inside the window and its controls on one scale (${variant.language}, ${variant.platform}, ${variant.scheme})`, async ({
    page,
  }) => {
    await openSettingsWindow(page, tab, variant);

    expect(await windowGeometryViolations(page, WINDOW_EDGE_INSET)).toEqual([]);
    expect(await wordingForAnotherSystem(page, variant.platform)).toEqual([]);
    // Neighbouring rows read as one list only when their buttons and
    // fields share one height and one type size.
    const controls = await controlMetrics(page, "[data-slot=settings-page]");
    expect(
      new Set(controls.map(({ scale }) => scale)).size,
      JSON.stringify(controls),
    ).toBeLessThanOrEqual(1);

    // A pane longer than the window scrolls inside its frame; its end
    // keeps the same edges.
    if (await scrollSettingsPaneToEnd(page)) {
      expect(await windowGeometryViolations(page, WINDOW_EDGE_INSET)).toEqual(
        [],
      );
    }
  });
}

for (const variant of WINDOW_VARIANTS) {
  test(`AI and agents fits the note about an agent still at work (${variant.language}, ${variant.platform}, ${variant.scheme})`, async ({
    page,
  }) => {
    await openSettingsWindow(page, "agents", {
      ...variant,
      agentsPhase: "notEnded",
    });

    await expect(page.getByRole("status").first()).not.toBeEmpty();
    expect(await windowGeometryViolations(page, WINDOW_EDGE_INSET)).toEqual([]);
  });
}

for (const platform of ["windows", "mac"] as const) {
  for (const language of ["en", "ar"] as const) {
    test(`per-app dictation names both choices (${language}, ${platform})`, async ({
      page,
    }) => {
      await openSettingsWindow(page, "dictation", {
        language,
        platform,
        scheme: "light",
        width: SETTINGS_WINDOW_MIN_WIDTH,
      });
      const row = page.locator("[data-slot=settings-row]").filter({
        has: page.getByRole("combobox").nth(1),
      });
      await expect(row).toHaveCount(1);
      await row.scrollIntoViewIfNeeded();
      const controls = row.getByRole("combobox");
      await expect(controls).toHaveCount(2);
      const captions: [string, string] =
        language === "en"
          ? ["Clean up", "Dictation language"]
          : ["التنقيح", "لغة الإملاء"];
      const group = language === "en" ? "Code editors" : "محررات الشيفرة";
      const target = platform === "windows" ? "Example Editor" : group;
      await expect(row).toHaveCSS(
        "direction",
        language === "ar" ? "rtl" : "ltr",
      );
      const checkCaption = async (i: 0 | 1) => {
        const name = captions[i];
        const control = controls.nth(i);
        await expect(control).toBeInViewport({ ratio: 1 });
        await expect(control).toHaveAccessibleName(`${name} ${target}`);
        const caption = row.getByText(name, { exact: true });
        await expect(caption).toBeInViewport({ ratio: 1 });
        const box = await caption.evaluate((element) => {
          const { left, right, bottom } = element.getBoundingClientRect();
          return {
            left,
            right,
            bottom,
            overflow:
              element.scrollWidth > element.clientWidth ||
              element.scrollHeight > element.clientHeight,
          };
        });
        expect(box.overflow).toBe(false);
        const bounds = await control.evaluate((el) => {
          const { left, top } = el.getBoundingClientRect();
          return { left, top };
        });
        expect(box.bottom).toBeLessThanOrEqual(bounds.top);
        expect(Math.abs(box.left - bounds.left)).toBeLessThanOrEqual(2);
        const value = control.locator("[data-slot=select-value]");
        expect(
          await value.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(0);
        return box;
      };
      const cleanup = await checkCaption(0);
      const dictationLanguage = await checkCaption(1);
      const left = language === "ar" ? dictationLanguage : cleanup;
      const right = language === "ar" ? cleanup : dictationLanguage;
      expect(left.right).toBeLessThanOrEqual(right.left);
      await expect(row.getByRole("button")).toBeInViewport({ ratio: 1 });
    });
  }
}
