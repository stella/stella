import { Resvg } from "@resvg/resvg-wasm";
import { describe, expect, test } from "bun:test";

import { cardBackground, renderOgCard } from "./og-card";

// A card whose unsupported background was discarded encoded below 14 kB.
const MINIMUM_GRADIENT_CARD_BYTES = 25_000;
// Maximum-compression PNG encoding varies widely by CPU; this test guards
// rendering fidelity, not latency.
const OG_CARD_RENDER_TIMEOUT_MS = 30_000;
/** From the edge the words start at, past the wordmark's end. */
const CLEAR_WIDTH = 450;
const SAMPLE_STEP = 10;

describe("Open Graph card rendering", () => {
  test(
    "includes the detailed brand gradient",
    async () => {
      const card = await renderOgCard({
        headline: "Legal workspace. Open source.",
      });

      expect(card.byteLength).toBeGreaterThan(MINIMUM_GRADIENT_CARD_BYTES);
    },
    OG_CARD_RENDER_TIMEOUT_MS,
  );

  test("two copies of the module share one renderer", async () => {
    await cardBackground("ltr");
    const specifier = "./og-card.ts?second-copy";
    const copy: { cardBackground: typeof cardBackground } = await import(
      specifier
    );
    expect(copy.cardBackground).not.toBe(cardBackground);
    expect(await copy.cardBackground("ltr")).toBe(await cardBackground("ltr"));
  });

  for (const direction of ["ltr", "rtl"] as const) {
    test(`the wordmark and the start of the words stand on clear ground (${direction})`, async () => {
      // Drawing the background also loads the renderer used below.
      const background = await cardBackground(direction);
      const renderer = new Resvg(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><image width="1200" height="630" href="data:image/png;base64,${background}"/></svg>`,
      );
      const image = renderer.render();
      const { height, pixels, width } = image;
      const clear: number[] = [];
      const glass: number[] = [];
      for (let y = 0; y < height; y += SAMPLE_STEP) {
        for (let x = 0; x < width; x += SAMPLE_STEP) {
          const fromStart = direction === "rtl" ? width - 1 - x : x;
          // Four bytes a pixel, row by row; the rays take most from red.
          const red = pixels[(y * width + x) * 4] ?? 0;
          (fromStart < CLEAR_WIDTH ? clear : glass).push(red);
        }
      }
      image.free();
      renderer.free();
      expect(Math.min(...clear)).toBe(255);
      expect(Math.min(...glass)).toBeLessThan(150);
    });
  }
});
