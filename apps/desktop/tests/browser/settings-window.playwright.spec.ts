import { expect, test } from "@playwright/test";

import {
  SETTINGS_WINDOW_MIN_HEIGHT,
  SETTINGS_WINDOW_MIN_WIDTH,
} from "../desktop-window-sizes";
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

test("custom words keep their spacing and offer import and both export formats", async ({
  page,
}) => {
  await openSettingsWindow(page, "dictation", {
    platform: "mac",
    language: "en",
    scheme: "light",
  });
  await page.getByRole("tab", { name: "Words and fixes" }).click();
  const word = page.getByRole("button", { name: "Libeňská, 2 misheard forms" });
  await word.scrollIntoViewIfNeeded();
  const group = page.locator("[data-slot=list-group]").filter({ has: word });
  const input = group.getByRole("textbox", { name: "Add a word or name" });
  const gap = await input.evaluate((element) => {
    const row = element.closest("li");
    return row
      ? element.getBoundingClientRect().top - row.getBoundingClientRect().top
      : 0;
  });
  expect(gap).toBeGreaterThanOrEqual(12);
  const inset = await word.evaluate((el) => {
    const row = el.closest("ul")?.closest("li");
    return row
      ? el.getBoundingClientRect().top - row.getBoundingClientRect().top
      : 0;
  });
  expect(inset).toBeGreaterThanOrEqual(12);
  await group.getByRole("button", { name: "Word options" }).click();
  await expect(page.getByRole("menuitem", { name: /^Import/u })).toBeVisible();
  await page.getByRole("menuitem", { name: "Export" }).hover();
  await expect(page.getByRole("menuitem", { name: "CSV file" })).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: /^Text file/u }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(word).toHaveText("Libeňská");
  const remove = group.getByRole("button", { name: "Remove Libeňská" });
  const initial = await word.boundingBox();
  await word.hover();
  await expect(remove).toHaveCSS("opacity", "1");
  expect(await word.boundingBox()).toEqual(initial);
  const action = await remove.boundingBox();
  expect(initial && action && initial.x + initial.width <= action.x).toBe(true);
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

for (const language of ["en", "de", "hu", "pl", "ar"]) {
  test(`dictation pickers stay beside their names at minimum size (${language})`, async ({
    page,
  }) => {
    await openSettingsWindow(page, "dictation", {
      language,
      platform: "mac",
      scheme: "light",
      width: SETTINGS_WINDOW_MIN_WIDTH,
    });
    await page.setViewportSize({
      width: SETTINGS_WINDOW_MIN_WIDTH,
      height: SETTINGS_WINDOW_MIN_HEIGHT,
    });
    const tabs = page.getByRole("tablist").getByRole("tab");
    const groups = [
      ["key-mode", "microphone", "while-dictating"],
      ["destination", "cloud-model", "language-row"],
      ["cleanup-style", "translate-to", "cleanup-model"],
      ["app-settings"],
    ];
    for (const [index, names] of groups.entries()) {
      await tabs.nth(index).click();
      for (const name of names) {
        const label = page.locator(`#dictation-${name}-label`);
        await expect(label).toBeVisible();
        const picker = page
          .locator("[data-slot=settings-row]")
          .filter({ has: label })
          .locator(
            "[data-slot=settings-row-control] :is([data-slot=select-trigger], [data-slot=combobox-input], [data-slot=toggle-group])",
          );
        await expect(picker).toBeVisible();
        const fits = await picker.evaluate((element) => {
          const control = element.closest("[data-slot=settings-row-control]");
          const title = control?.parentElement?.querySelector(
            "[data-slot=settings-row-title]",
          );
          if (!control || !title?.parentElement) {
            return false;
          }
          const text = title.parentElement.getBoundingClientRect();
          const field = element.getBoundingClientRect();
          return (
            element.checkVisibility({ opacityProperty: true }) &&
            field.width > 0 &&
            (text.right <= field.left || field.right <= text.left) &&
            Math.abs(text.top + text.bottom - field.top - field.bottom) <= 2 &&
            title.scrollWidth <= title.clientWidth &&
            control.scrollWidth <= control.clientWidth &&
            control.parentElement?.scrollWidth ===
              control.parentElement?.clientWidth
          );
        });
        expect(fits, name).toBe(true);
      }
    }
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
      await page
        .getByRole("tab", {
          name: language === "en" ? "Per app" : "حسب التطبيق",
        })
        .click();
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

for (const platform of ["mac", "windows"] as const) {
  for (const language of ["en", "ar"] as const) {
    test(`dictation tabs follow the keyboard and preserve drafts (${language}, ${platform})`, async ({
      page,
    }) => {
      await openSettingsWindow(page, "dictation", {
        language,
        platform,
        scheme: "dark",
        width: SETTINGS_WINDOW_MIN_WIDTH,
      });
      const tabs = page.getByRole("tablist").getByRole("tab");
      await expect(tabs).toHaveCount(5);
      const warning =
        language === "en"
          ? "Keeps audio and transcript"
          : "يحتفظ بالصوت والنص المكتوب";
      const transcription = tabs.nth(1);
      const visibleLabel = async (index: number) => {
        const tab = tabs.nth(index);
        const label = (await tab.textContent())?.trim() ?? "";
        expect(label).not.toBe("");
        await expect(tab).toHaveText(label, { useInnerText: true });
        return label;
      };
      const warningLabel = `${await visibleLabel(1)}, ${warning}`;
      await expect(transcription).toHaveAccessibleName(warningLabel);
      await transcription.hover();
      await expect(page.locator("[data-slot=tooltip-popup]")).toContainText(
        "ElevenLabs",
      );
      await page.mouse.move(0, 0);
      await tabs.first().focus();
      for (let index = 0; index < 5; index += 1) {
        const tab = tabs.nth(index);
        if (index > 0) {
          await page.keyboard.press(
            language === "ar" ? "ArrowLeft" : "ArrowRight",
          );
          await expect(tab).toBeFocused();
          await page.keyboard.press(index % 2 === 0 ? "Enter" : "Space");
        }
        await expect(tab).toHaveAttribute("aria-selected", "true");
        // The scroller rounds its offset to whole pixels. Check the
        // complete label, independent of the tab's fractional border.
        await expect(tab).toBeInViewport();
        await expect
          .poll(async () =>
            tab.evaluate((element) => {
              const strip = element.parentElement?.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(element);
              const label = range.getBoundingClientRect();
              return (
                strip !== undefined &&
                label.left >= strip.left &&
                label.right <= strip.right
              );
            }),
          )
          .toBe(true);
        const panel = page.getByRole("tabpanel");
        await expect(panel).toHaveAccessibleName(
          index === 1 ? warningLabel : await visibleLabel(index),
        );
        await expect(
          transcription.locator("span[aria-hidden=true]"),
        ).toBeInViewport();
        if (index === 1) {
          await expect(panel.getByRole("alert")).toBeVisible();
          if (language === "en") {
            await expect(panel.getByText("Outside your region")).toBeVisible();
            await expect(
              panel.getByRole("combobox", { name: "Transcription model" }),
            ).toHaveAccessibleDescription(/Outside your region.*ElevenLabs/u);
          }
        }
        await expect(
          panel.locator("[data-slot=settings-row]").first(),
        ).toBeVisible();
      }
      const input = page.getByRole("tabpanel").getByRole("textbox").first();
      await input.fill("Libeň");
      await tabs.first().click();
      await tabs.last().click();
      await expect(input).toHaveValue("Libeň");
    });
  }
}

test("dictation phrase help opens from the keyboard without changing the setting", async ({
  page,
}) => {
  await openSettingsWindow(page, "dictation", {
    language: "en",
    platform: "mac",
    scheme: "light",
  });
  const name = "Finish by voice";
  const toggle = page.getByRole("switch", { name, exact: true });
  const help = page.getByRole("button", { name, exact: true });
  await expect(toggle).toHaveAccessibleDescription(/One phrase per line/u);
  await help.focus();
  await page.keyboard.press("Enter");
  const card = page.locator("[data-slot=dotted-detail-card]");
  await expect(card).toContainText("One phrase per line");
  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await expect(help).toBeFocused();
  await expect(toggle).toBeChecked();
});

test("dictation keeps forty words reachable and hands focus to the next word on removal", async ({
  page,
}) => {
  await openSettingsWindow(page, "dictation", {
    language: "en",
    platform: "windows",
    scheme: "light",
    width: SETTINGS_WINDOW_MIN_WIDTH,
  });
  await page.getByRole("tab", { name: "Words and fixes" }).click();
  const panel = page.getByRole("tabpanel");
  const input = panel.getByRole("textbox", { name: "Add a word or name" });
  const list = panel.getByRole("list", { name: "Custom words" });
  await expect(list.getByRole("listitem")).toHaveCount(3);
  for (let index = 4; index <= 40; index += 1) {
    const value =
      index === 40
        ? "InternationalCommercialArbitrationAndMediationCentre"
        : `Document ${index}`;
    await input.fill(value);
    await input.press("Enter");
    await expect(input).toHaveValue("");
  }
  await expect(list.getByRole("listitem")).toHaveCount(40);
  expect(
    await list.evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBeLessThanOrEqual(1);
  const remove = panel.getByRole("button", { name: "Remove Libeňská" });
  await remove.focus();
  await expect(remove).toBeInViewport();
  await remove.press("Enter");
  await expect(list.getByRole("listitem")).toHaveCount(39);
  await expect(
    panel.getByRole("button", { name: /^custom terms list,/u }),
  ).toBeFocused();
});
