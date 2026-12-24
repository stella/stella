import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";

import tauriConfig from "../src-tauri/tauri.conf.json" with { type: "json" };

const TAURI_DIR = path.join(import.meta.dir, "../src-tauri");
const FONTS_DIR = path.join(
  import.meta.dir,
  "../../../packages/brand/src/fonts",
);

test("the installed app carries the licence of every typeface it ships", () => {
  const licences = readdirSync(FONTS_DIR).filter((file) =>
    file.endsWith(".txt"),
  );
  expect(licences.length).toBeGreaterThan(0);
  expect(
    Object.fromEntries(
      Object.entries(tauriConfig.bundle.resources).map(([source, target]) => [
        path.resolve(TAURI_DIR, source),
        target,
      ]),
    ),
  ).toEqual(
    Object.fromEntries(
      licences.map((file) => [
        path.join(FONTS_DIR, file),
        path.posix.join("licences", file),
      ]),
    ),
  );
});
