/**
 * Two digits stay whole beside the unit word in every language.
 *
 * The bench at `/dev?visual=duration-input` puts the time entry form's
 * duration field, in each interface language, into a box as wide as the
 * form's dialog on a desktop and as the narrowest phone. The unit words differ
 * in length by half, and the word takes its room from the digits.
 */

import { UI_LOCALES } from "@stll/locales";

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
    test("two digits fit the duration field in every language", async ({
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
          return {
            field: `${input.closest("section")?.lang ?? ""} ${input.ariaLabel ?? ""}`,
            digits: input.value.length,
            spare:
              input.clientWidth -
              Number.parseFloat(style.paddingInlineStart) -
              Number.parseFloat(style.paddingInlineEnd) -
              needed,
          };
        }),
      );

      expect(fields).toHaveLength(UI_LOCALES.length * 2);
      expect(fields.filter(({ digits }) => digits !== 2)).toEqual([]);
      expect(fields.filter(({ spare }) => spare < 0)).toEqual([]);
    });
  });
}
