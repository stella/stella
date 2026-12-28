// The pictures that show the brand's glass where no code can draw it: the
// phone's bundled image, the installers' backgrounds and the shared link card.
//
// `fluted-glass.shared.ts` is the only drawing of the glass. The record beside
// this script says which drawing and which layout each picture was rendered
// from, and `brand-glass-images.test.ts` fails once any of them moves on alone.
//
// Usage (needs `rsvg-convert` and `ffmpeg`):
//   bun scripts/brand-glass-images.ts --write   render every picture
//   bun scripts/brand-glass-images.ts --print   print the rays as an SVG

import { panic } from "better-result";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import { flutedGlassSvg } from "../packages/ui/src/components/fluted-glass.shared";

const REPOSITORY = path.resolve(import.meta.dir, "..");
const RECORD = "scripts/brand-glass-images.json";

const PHONE_IMAGE =
  "apps/mobile/modules/device-privacy/ios/Resources/fluted-glass.png";
/** A tall phone's shape at 2x; every device covers its screen with it. */
const PHONE_SIZE = { height: 1688, width: 780 };

/** The pictures whose layout an app owns, each drawn on the glass. */
const RENDERERS = [
  ["bash", "apps/desktop/dmg/render-background.sh"],
  ["bash", "apps/desktop/nsis/render-images.sh"],
  ["bun", "apps/landing/scripts/render-og-card.ts"],
] as const;

export const GLASS_IMAGES = [
  PHONE_IMAGE,
  "apps/desktop/dmg/background.png",
  "apps/desktop/dmg/background@2x.png",
  "apps/desktop/nsis/sidebar.bmp",
  "apps/landing/public/images/og-card.png",
] as const;

/** Everything besides the drawing that decides how a picture looks. */
const LAYOUTS = [
  "apps/desktop/dmg/background.svg",
  "apps/desktop/dmg/render-background.sh",
  "apps/desktop/nsis/render-images.sh",
  "apps/desktop/nsis/stella-wordmark.svg",
  "apps/landing/public/brand/stella-wordmark.svg",
  "apps/landing/scripts/render-og-card.ts",
  "apps/landing/src/lib/og-card-text.ts",
  "apps/landing/src/lib/og-card.ts",
] as const;

const hashes = async (files: readonly string[]) =>
  Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [
        file,
        sha256Hex(await Bun.file(path.join(REPOSITORY, file)).bytes()),
      ]),
    ),
  );

/** The drawing, the layouts and the pictures as they are now. */
export const readGlassRecord = async () => ({
  artwork: sha256Hex(flutedGlassSvg()),
  images: await hashes(GLASS_IMAGES),
  layouts: await hashes(LAYOUTS),
  phone: PHONE_SIZE,
});

const run = (command: readonly string[], stdin?: string) => {
  const { exitCode, stderr } = Bun.spawnSync([...command], {
    cwd: REPOSITORY,
    stderr: "pipe",
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
  });
  if (exitCode !== 0) {
    panic(`${command.join(" ")} failed: ${stderr.toString()}`);
  }
};

const write = async () => {
  run(
    [
      "rsvg-convert",
      `--width=${PHONE_SIZE.width}`,
      `--height=${PHONE_SIZE.height}`,
      `--output=${PHONE_IMAGE}`,
    ],
    flutedGlassSvg(),
  );
  for (const renderer of RENDERERS) {
    run(renderer);
  }
  writeFileSync(
    path.join(REPOSITORY, RECORD),
    `${JSON.stringify(await readGlassRecord(), null, 2)}\n`,
  );
};

if (import.meta.main) {
  switch (process.argv.at(2) ?? "") {
    case "--print":
      process.stdout.write(flutedGlassSvg());
      break;
    case "--write":
      await write();
      break;
    default:
      panic("Pass --write to render the pictures or --print for the SVG.");
  }
}
