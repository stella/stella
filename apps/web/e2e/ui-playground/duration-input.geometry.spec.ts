/**
 * A duration and what was understood stay whole in every language.
 *
 * The bench at `/dev?visual=duration-input` puts the time entry form's
 * duration field, in each interface language, into a box as wide as the
 * form's dialog on a desktop and as the narrowest phone.
 */

import { getUiLocaleDirection, UI_LOCALES } from "@stll/locales";

import {
  expect,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 320, height: 844 },
] as const;

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.width} px wide`, () => {
    test.use({ viewport });
    test("the duration and its reading fit the field in every language", async ({
      page,
    }) => {
      await page.goto("/dev?visual=duration-input", {
        waitUntil: "domcontentloaded",
      });
      const sections = page.locator(
        '[data-playground-section^="duration-input:"]',
      );
      await expect(sections).toHaveCount(UI_LOCALES.length);
      await waitForStableGeometry(page, sections.last());

      const fields = await sections.locator("input").evaluateAll((inputs) =>
        inputs.map((input) => {
          if (!(input instanceof HTMLInputElement)) {
            throw new TypeError("The bench rendered no input.");
          }
          const style = getComputedStyle(input);
          // An input reports no width for its text, so the same text is drawn
          // in the same face beside it.
          const text = document.createElement("span");
          text.textContent = input.value;
          text.style.font = style.font;
          text.style.fontVariantNumeric = style.fontVariantNumeric;
          text.style.letterSpacing = style.letterSpacing;
          text.style.position = "absolute";
          document.body.append(text);
          const needed = text.getBoundingClientRect().width;
          text.remove();
          const field = input.closest("section")?.lang ?? "";
          const note = document.querySelector(
            `[id="${input.getAttribute("aria-describedby") ?? ""}"]`,
          );
          const expected = ["hour", "minute"]
            .map((unit) =>
              new Intl.NumberFormat(field, {
                style: "unit",
                unit,
                unitDisplay: "short",
              }).format(45),
            )
            .join(" ");
          return {
            field,
            text: input.value,
            refused: input.getAttribute("aria-invalid") === "true",
            // Digits can run left to right even when aligned to the right.
            startsRight:
              style.textAlign === "right" ||
              (style.textAlign === "start" && style.direction === "rtl"),
            readingDirection: note && getComputedStyle(note).direction,
            readingFits:
              note?.textContent === expected &&
              note.clientWidth > 0 &&
              note.clientHeight > 0 &&
              note.scrollWidth <= note.clientWidth &&
              note.scrollHeight <= note.clientHeight,
            spare:
              input.clientWidth -
              Number.parseFloat(style.paddingInlineStart) -
              Number.parseFloat(style.paddingInlineEnd) -
              needed,
          };
        }),
      );

      expect(fields).toHaveLength(UI_LOCALES.length);
      expect(
        fields.filter(
          ({ readingFits, refused, text }) =>
            text === "" || !readingFits || refused,
        ),
      ).toEqual([]);
      expect(fields.map(({ readingDirection }) => readingDirection)).toEqual(
        UI_LOCALES.map((locale) => getUiLocaleDirection(locale)),
      );
      expect(fields.filter(({ spare }) => spare < 0)).toEqual([]);
      expect(
        fields
          .filter(({ startsRight }) => startsRight)
          .map(({ field }) => field),
      ).toEqual(
        UI_LOCALES.filter((locale) => getUiLocaleDirection(locale) === "rtl"),
      );

      const picker = page.locator('[data-slot="popover-popup"]');
      for (const locale of UI_LOCALES) {
        const section = page.locator(
          `[data-playground-section="duration-input:${locale}"]`,
        );
        const input = section.getByRole("textbox");
        await input.press("Tab");
        await expect(section.getByRole("button")).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(picker).toBeVisible();
        await waitForStableGeometry(page, picker);
        const parts = await picker.getByRole("textbox").evaluateAll(
          (boxes, language) =>
            boxes.map((box) => {
              const group = box.closest('[data-slot="input-group"]');
              const label = group?.querySelector(
                '[data-slot="input-group-addon"]',
              );
              const name = box.getAttribute("aria-label");
              if (
                !(box instanceof HTMLInputElement) ||
                !group ||
                !label ||
                !name
              ) {
                throw new Error("Missing duration part or label");
              }
              const bounds = group.getBoundingClientRect();
              return {
                name,
                correct:
                  box.value === new Intl.NumberFormat(language).format(45) &&
                  label.textContent === name,
                fits:
                  bounds.left >= 0 &&
                  bounds.right <= window.innerWidth &&
                  group.scrollWidth <= group.clientWidth &&
                  box.clientWidth > 0 &&
                  box.scrollWidth <= box.clientWidth &&
                  label.scrollWidth <= label.clientWidth &&
                  label.scrollHeight <= label.clientHeight,
              };
            }),
          locale,
        );
        expect(new Set(parts.map(({ name }) => name)).size, locale).toBe(2);
        expect(
          parts.filter(({ correct, fits }) => !correct || !fits),
          locale,
        ).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(picker).toBeHidden();
        await expect(input).toBeFocused();
      }
    });
  });
}
