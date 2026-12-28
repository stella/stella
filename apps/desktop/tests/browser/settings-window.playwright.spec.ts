import { expect, test } from "@playwright/test";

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
