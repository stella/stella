import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";

import {
  renderWordmark,
  resourceDirectory,
  shieldWordmarks,
  writeShieldWordmarks,
} from "./generate-shield-wordmarks";

test("the iOS cover bundles the shared wordmark templates", async () => {
  const images = shieldWordmarks();
  const files = (await readdir(resourceDirectory)).filter(
    (name) => name.startsWith("wordmark") && name.endsWith(".png"),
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

test("regeneration retires only obsolete language templates", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "shield-templates-"));
  try {
    await writeFile(path.join(dir, "wordmark-zz.png"), "old");
    await writeFile(path.join(dir, "fluted-glass.png"), "glass");
    await writeFile(path.join(dir, "wordmark-preview.png"), "preview");
    await writeShieldWordmarks(dir);
    expect((await readdir(dir)).toSorted()).toEqual(
      [
        "fluted-glass.png",
        "wordmark-preview.png",
        ...shieldWordmarks().keys(),
      ].toSorted(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
