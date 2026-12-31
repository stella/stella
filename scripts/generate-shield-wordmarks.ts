// The iOS cover can appear before React mounts. Bundle a template image for
// each spelling and let UIKit tint it with the current label colour.
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

let wasmReady: Promise<void> | undefined;

const loadWasm = async (): Promise<void> => {
  const bytes = await readFile(
    fileURLToPath(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm")),
  );
  await initWasm(bytes);
};

const ensureWasm = async (): Promise<void> => {
  wasmReady ??= loadWasm();
  await wasmReady;
};

export const renderWordmark = async (artwork: string): Promise<Uint8Array> => {
  await ensureWasm();
  const resvg = new Resvg(artwork);
  try {
    const rendered = resvg.render();
    try {
      return rendered.asPng();
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
};

// UIKit tries a locale-specific template first. An obsolete one would
// continue to take precedence over the shared default.
export const writeShieldWordmarks = async (directory: string) => {
  const images = shieldWordmarks();
  for (const [name, artwork] of images) {
    await writeFile(path.join(directory, name), await renderWordmark(artwork));
  }
  for (const name of await readdir(directory)) {
    if (
      /^wordmark-[a-z]{2}(?:-[A-Z]{2})?\.png$/u.test(name) &&
      !images.has(name)
    ) {
      await unlink(path.join(directory, name));
    }
  }
};

if (import.meta.main) {
  await writeShieldWordmarks(resourceDirectory);
}
