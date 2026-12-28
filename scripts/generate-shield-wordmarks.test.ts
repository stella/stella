import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

import {
  renderWordmark,
  resourceDirectory,
  shieldWordmarks,
} from "./generate-shield-wordmarks";

test("the iOS cover bundles the shared wordmark templates", async () => {
  const images = shieldWordmarks();
  const files = (await readdir(resourceDirectory)).filter((name) =>
    name.startsWith("wordmark"),
  );
  expect(files.toSorted()).toEqual([...images.keys()].toSorted());
  expect(images.has("wordmark-ar.png")).toBe(true);
  for (const [name, artwork] of images) {
    const mask = await sharp(path.join(resourceDirectory, name))
      .extractChannel("alpha")
      .raw()
      .toBuffer();
    const expected = await sharp(await renderWordmark(artwork))
      .extractChannel("alpha")
      .raw()
      .toBuffer();
    expect(mask.equals(expected)).toBe(true);
  }
});
