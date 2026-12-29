import { expect, test } from "bun:test";
import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { readGlassRecord } from "./brand-glass-images";
import record from "./brand-glass-images.json" with { type: "json" };

const REPOSITORY = path.resolve(import.meta.dir, "..");

/** The designer's pictures the glass was drawn from, for the press to load. */
const ORIGINAL_ARTWORK = ["stella", "gradient"].join("-");

/** A logo shades a few shapes; a drawing made of this many gradients is a
 *  backdrop of its own. */
const BACKDROP_GRADIENTS = 8;

test("every picture of the glass is rendered from the one drawing", async () => {
  expect(await readGlassRecord()).toEqual(record);
});

test("the original artwork is only offered on the press page", async () => {
  const readers = trackedPaths(REPOSITORY).filter((file) =>
    /\.(?:astro|css|html|sh|swift|tsx?)$/u.test(file),
  );
  const users = await Promise.all(
    readers.map(async (file) => {
      const source = await Bun.file(path.join(REPOSITORY, file)).text();
      return source.includes(ORIGINAL_ARTWORK) ? [file] : [];
    }),
  );
  expect(users.flat()).toEqual(["apps/landing/src/pages/press.astro"]);
});

test("localized screens leave the script to the shared wordmark", async () => {
  const screens = trackedPaths(REPOSITORY).filter(
    (file) =>
      /^(?:apps\/(?:desktop|mobile|outlook|web)|packages\/ui)\/src\/.*\.tsx?$/u.test(
        file,
      ) &&
      !/^packages\/ui\/src\/components\/stella-wordmark(?:\.native|\.shared)?\.tsx?$/u.test(
        file,
      ),
  );
  expect(screens.length).toBeGreaterThan(0);
  const direct = await Promise.all(
    screens.map(async (file) => {
      const source = await Bun.file(path.join(REPOSITORY, file)).text();
      return /\b(?:StellaWordmarkLatin|StellaWordmarkArabic|STELLA_WORDMARK)\b/u.test(
        source,
      )
        ? [file]
        : [];
    }),
  );
  expect(direct.flat()).toEqual([]);
});

test("no app keeps a drawing of the glass of its own", async () => {
  const drawings = trackedPaths(REPOSITORY).filter((file) =>
    /\.(?:astro|css|html|svg)$/u.test(file),
  );
  const backdrops = await Promise.all(
    drawings.map(async (file) => {
      const svg = await Bun.file(path.join(REPOSITORY, file)).text();
      const gradients = svg.match(/<(?:linear|radial)gradient\b/giu) ?? [];
      return gradients.length >= BACKDROP_GRADIENTS ? [file] : [];
    }),
  );
  expect(drawings.length).toBeGreaterThan(0);
  expect(backdrops.flat()).toEqual([]);
});
