import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
    const bundled = await readFile(path.join(resourceDirectory, name));
    const expected = await renderWordmark(artwork);
    expect(Buffer.from(expected).equals(bundled)).toBe(true);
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
