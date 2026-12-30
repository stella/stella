// The mobile app's icon: the web's favicon, drawn edge to edge.
//
// `apps/web/public/favicon.svg` is the brand mark on its blue tile with the
// tile's corners rounded. iOS rounds an app icon itself and refuses one with
// transparency, so the icon is the same drawing with square corners,
// rasterized to the 1024-pixel opaque PNG that Expo builds every size from.

import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { panic } from "better-result";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { encodeRgbPng } from "@stll/png-encode";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const FAVICON = path.join(REPO_ROOT, "apps/web/public/favicon.svg");
const OUTPUT = path.join(REPO_ROOT, "apps/mobile/assets/icon.png");
const SIZE = 1024;

/** The favicon's tile: its first `<rect>` tag. */
const TILE = /<rect\b[^>]*>/u;

/** The favicon with its tile's corners squared and drawn at the icon's size. */
export const appIconSvg = (favicon: string): string => {
  const squared = favicon.replace(TILE, (tile) =>
    tile.replace(/\srx="[\d.]+"/u, ""),
  );
  if (squared === favicon) {
    return panic("The favicon has no rounded tile to square");
  }
  return squared.replace(
    "<svg ",
    () => `<svg width="${SIZE}" height="${SIZE}" `,
  );
};

/** The tile's colour, which fills the PNG so it carries no alpha channel. */
const tileColour = (favicon: string): string =>
  /\sfill="(#[\da-f]{6})"/iu.exec(TILE.exec(favicon)?.[0] ?? "")?.[1] ??
  panic("The favicon's tile has no fill colour");

const rgbaToRgb = (rgba: Uint8Array): Uint8Array => {
  const pixelCount = rgba.length / 4;
  const rgb = new Uint8Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i += 1) {
    rgb[i * 3] = rgba[i * 4] ?? 0;
    rgb[i * 3 + 1] = rgba[i * 4 + 1] ?? 0;
    rgb[i * 3 + 2] = rgba[i * 4 + 2] ?? 0;
  }
  return rgb;
};

const main = async () => {
  const wasmPath = fileURLToPath(
    import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"),
  );
  await initWasm(await readFile(wasmPath));

  const favicon = await readFile(FAVICON, "utf-8");
  const resvg = new Resvg(appIconSvg(favicon), {
    background: tileColour(favicon),
  });
  try {
    const rendered = resvg.render();
    try {
      const png = encodeRgbPng({
        height: rendered.height,
        rgb: rgbaToRgb(rendered.pixels),
        width: rendered.width,
      });
      await writeFile(OUTPUT, png);
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
};

if (import.meta.main) {
  await main();
}
