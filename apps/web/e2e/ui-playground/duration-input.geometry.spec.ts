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
          return {
            field: input.closest("section")?.lang ?? "",
            text: input.value,
            refused: input.getAttribute("aria-invalid") === "true",
            startsRight: style.direction === "rtl",
            reading:
              document.querySelector(
                `[id="${input.getAttribute("aria-describedby") ?? ""}"]`,
              )?.textContent ?? "",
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
          ({ reading, refused, text }) =>
            text === "" || reading === "" || refused,
        ),
      ).toEqual([]);
      expect(fields.filter(({ spare }) => spare < 0)).toEqual([]);
      expect(
        fields
          .filter(({ startsRight }) => startsRight)
          .map(({ field }) => field),
      ).toEqual(
        UI_LOCALES.filter((locale) => getUiLocaleDirection(locale) === "rtl"),
      );
    });
  });
}
