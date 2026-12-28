// The iOS cover can appear before React mounts. Bundle a template image for
// each spelling and let UIKit tint it with the current label colour.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

import { UI_LOCALES } from "../packages/locales/src/languages";
import {
  STELLA_WORDMARK,
  wordmarkPaths,
} from "../packages/ui/src/components/stella-wordmark.shared";

export const resourceDirectory = path.resolve(
  import.meta.dirname,
  "../apps/mobile/modules/device-privacy/ios/Resources",
);

const svg = (locale: string) => {
  const paths = wordmarkPaths(locale).map(({ d, transform }) =>
    transform === undefined
      ? `<path d="${d}"/>`
      : `<path d="${d}" transform="${transform}"/>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${STELLA_WORDMARK.viewBox}">${paths.join("")}</svg>`;
};

export const shieldWordmarks = () => {
  const fallback = svg("en");
  const images = new Map([["wordmark.png", fallback]]);
  for (const locale of UI_LOCALES) {
    const artwork = svg(locale);
    if (artwork !== fallback) {
      images.set(`wordmark-${locale}.png`, artwork);
    }
  }
  return images;
};

export const renderWordmark = async (artwork: string) =>
  sharp(Buffer.from(artwork)).png().toBuffer();

if (import.meta.main) {
  for (const [name, artwork] of shieldWordmarks()) {
    await writeFile(
      path.join(resourceDirectory, name),
      await renderWordmark(artwork),
    );
  }
}
