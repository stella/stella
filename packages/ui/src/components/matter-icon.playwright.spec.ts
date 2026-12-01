import { expect, test } from "@playwright/test";

const fixture = "/src/components/fixtures/matter-icon.fixture.html";

test("every matter swatch has AA letter contrast in each palette and mode", async ({
  page,
}) => {
  await page.goto(fixture);
  const tiles = page.locator('[data-slot="matter-tile"]');
  await expect(tiles.first()).toBeVisible();

  for (const palette of ["", "palette-flexoki", "palette-nord"]) {
    for (const dark of [false, true]) {
      await page.locator("html").evaluate(
        (root, settings) => {
          root.setAttribute("class", settings.palette);
          root.classList.toggle("dark", settings.dark);
        },
        { dark, palette },
      );

      const colours = await tiles.evaluateAll((elements) => {
        const canvas = document.createElement("canvas");
        canvas.width = 1;
        canvas.height = 1;
        const context = canvas.getContext("2d");
        if (context === null) {
          return [];
        }
        const read = (colour: string) => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = colour;
          context.fillRect(0, 0, 1, 1);
          return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
        };

        return elements.flatMap((element) => {
          const letter = element.querySelector("text");
          const background = element.querySelector("rect");
          return letter === null || background === null
            ? []
            : [
                {
                  foreground: read(getComputedStyle(letter).fill),
                  background: read(getComputedStyle(background).fill),
                },
              ];
        });
      });
      // All 16 picker swatches plus the two custom-colour extremes.
      expect(colours.length).toBeGreaterThanOrEqual(18);
      expect(
        new Set(colours.map(({ background }) => background.join(","))).size,
      ).toBeGreaterThan(10);
      for (const { foreground, background } of colours) {
        const fg = luminance(foreground);
        const bg = luminance(background);
        expect(
          (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});

const luminance = (channels: readonly number[]) => {
  let total = 0;
  for (const [index, weight] of [0.2126, 0.7152, 0.0722].entries()) {
    const channel = (channels[index] ?? 0) / 255;
    const linear =
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    total += weight * linear;
  }
  return total;
};
