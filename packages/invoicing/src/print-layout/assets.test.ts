import { panic } from "better-result";
import { expect, test } from "bun:test";
import path from "node:path";

import manifest from "../../package.json" with { type: "json" };

const packageRoot = path.resolve(import.meta.dir, "../..");
const entry = (target: string) => path.resolve(packageRoot, target);

// Build the public entry points, not the application. An import of an
// otherwise unused asset can disappear when tree shaking is enabled.
test("a split Bun bundle carries the layout sources and the compiler fonts", async () => {
  const entrypoints = [
    manifest.exports["./print-layout"],
    manifest.exports["./print-session"],
    manifest.exports["./fonts/inter-regular"],
    manifest.exports["./print-worker"],
  ].map(entry);
  const result = await Bun.build({
    entrypoints,
    target: "bun",
    splitting: true,
    naming: { asset: "[name].[ext]" },
  });
  expect(result.success).toBe(true);
  expect(result.logs.filter((message) => message.level === "error")).toEqual(
    [],
  );
  const assets = result.outputs.filter((output) => output.kind === "asset");
  const expected = [
    ...new Bun.Glob("**/*.{typ,ttf}").scanSync({ cwd: import.meta.dir }),
  ];
  expect(expected.length).toBeGreaterThan(0);
  expect(assets.map((asset) => path.basename(asset.path)).toSorted()).toEqual(
    expected.map((file) => path.basename(file)).toSorted(),
  );
  await Promise.all(
    expected.map(async (file) => {
      const bundled = assets.find(
        (asset) => path.basename(asset.path) === path.basename(file),
      );
      if (!bundled) {
        panic(`Missing print asset ${file}`);
      }
      const source = await Bun.file(path.join(import.meta.dir, file)).bytes();
      expect(source.byteLength).toBeGreaterThan(0);
      expect(
        Bun.deepEquals(new Uint8Array(await bundled.arrayBuffer()), source),
      ).toBe(true);
    }),
  );
});
