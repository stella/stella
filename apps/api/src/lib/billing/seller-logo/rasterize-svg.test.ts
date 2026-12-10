import { describe, expect, test } from "bun:test";

import { SELLER_LOGO_INVALID_REASON } from "@stll/api-contract/seller-logo";

import { SELLER_LOGO_PIXEL_BOX, SELLER_LOGO_PRINT } from "./print-size";
import { rasterizeSvgLogo } from "./rasterize-svg";

const svg = (body: string, size = 'width="400" height="200"') =>
  new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" ${size}>${body}</svg>`,
  );

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pixelsFor = (mm: number) =>
  Math.ceil((mm / 25.4) * SELLER_LOGO_PRINT.dpi);

describe("SVG seller logos", () => {
  test("render at the largest printed height's resolution, trimmed to the drawing", async () => {
    // A 4:1 drawing in a padded canvas: the padding is cropped away.
    const result = await rasterizeSvgLogo(
      svg('<rect x="100" y="50" width="200" height="50"/>'),
    );
    const logo = result.unwrap();
    expect([...logo.png.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
    expect(logo.heightPx).toBe(pixelsFor(SELLER_LOGO_PRINT.maxHeightMm));
    expect(logo.heightPx).toBe(SELLER_LOGO_PIXEL_BOX.height);
    expect(logo.widthPx).toBe(pixelsFor(SELLER_LOGO_PRINT.maxHeightMm) * 4);
  });

  test.each([
    ["a white backdrop", '<rect width="600" height="600" fill="#fff"/>'],
    [
      "a near-white backdrop",
      '<rect width="600" height="600" fill="#fafafa"/>',
    ],
    ["no backdrop", ""],
  ])(
    "a small mark on %s is trimmed to the mark and drawn at full resolution",
    async (_label, backdrop) => {
      const logo = (
        await rasterizeSvgLogo(
          svg(
            `${backdrop}<rect x="230" y="280" width="140" height="40" fill="#111"/>`,
            'width="600" height="600"',
          ),
        )
      ).unwrap();
      expect(logo.heightPx).toBe(SELLER_LOGO_PIXEL_BOX.height);
      expect(logo.widthPx / logo.heightPx).toBeCloseTo(140 / 40, 1);
    },
  );

  test("a white mark on transparency keeps its own outline", async () => {
    const logo = (
      await rasterizeSvgLogo(
        svg('<rect x="100" y="50" width="200" height="50" fill="#fff"/>'),
      )
    ).unwrap();
    expect(logo.widthPx / logo.heightPx).toBeCloseTo(4, 1);
  });

  test("a drawing wider than the header box fills its width instead", async () => {
    const logo = (
      await rasterizeSvgLogo(
        svg('<rect width="2000" height="10"/>', 'width="2000" height="10"'),
      )
    ).unwrap();
    expect(logo.widthPx).toBe(pixelsFor(SELLER_LOGO_PRINT.maxWidthMm));
    expect(logo.heightPx).toBeLessThan(
      pixelsFor(SELLER_LOGO_PRINT.maxHeightMm),
    );
  });

  test("a huge declared canvas still renders into the bounded box", async () => {
    const logo = (
      await rasterizeSvgLogo(
        svg(
          '<rect width="100000" height="100000"/>',
          'width="100000" height="100000"',
        ),
      )
    ).unwrap();
    expect(logo.heightPx).toBe(pixelsFor(SELLER_LOGO_PRINT.maxHeightMm));
  });

  test("text renders with the bundled face", async () => {
    const logo = (
      await rasterizeSvgLogo(
        svg('<text x="10" y="100" font-size="40">Kancelář</text>'),
      )
    ).unwrap();
    expect(logo.widthPx).toBeGreaterThan(logo.heightPx);
  });

  test.each([
    ["<svg", SELLER_LOGO_INVALID_REASON.unreadableSvg],
    [
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="https://example.com/a.png" width="10" height="10"/></svg>',
      SELLER_LOGO_INVALID_REASON.externalReference,
    ],
    [
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
      SELLER_LOGO_INVALID_REASON.emptyDrawing,
    ],
  ])("refuses %p", async (markup, reason) => {
    const result = await rasterizeSvgLogo(new TextEncoder().encode(markup));
    expect(result.isErr() && result.error.reason).toBe(reason);
  });
});
