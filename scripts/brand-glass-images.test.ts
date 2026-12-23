import { expect, test } from "bun:test";
import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { readGlassRecord } from "./brand-glass-images";
import record from "./brand-glass-images.json" with { type: "json" };

const REPOSITORY = path.resolve(import.meta.dir, "..");

/** An icon shades a shape or two; a drawing made of this many gradients is a
 *  backdrop of its own. */
const BACKDROP_GRADIENTS = 4;

test("every picture of the glass is rendered from the one drawing", async () => {
  expect(await readGlassRecord()).toEqual(record);
});

test("no app keeps a drawing of the glass of its own", async () => {
  const drawings = trackedPaths(REPOSITORY).filter((file) =>
    file.endsWith(".svg"),
  );
  const backdrops = await Promise.all(
    drawings.map(async (file) => {
      const svg = await Bun.file(path.join(REPOSITORY, file)).text();
      const gradients = svg.match(/<(?:linear|radial)Gradient\b/gu) ?? [];
      return gradients.length >= BACKDROP_GRADIENTS ? [file] : [];
    }),
  );
  expect(drawings.length).toBeGreaterThan(0);
  expect(backdrops.flat()).toEqual([]);
});
