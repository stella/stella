import { expect, test } from "bun:test";

const manifest: {
  peerDependencies: Record<string, string>;
  devDependencies: Record<string, string>;
} = await Bun.file(new URL("../package.json", import.meta.url)).json();

const dragPackages = (dependencies: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(dependencies).filter(([name]) =>
      name.startsWith("@atlaskit/"),
    ),
  );

test("hosts are asked for the drag-and-drop versions this package is tested with", () => {
  const asked = dragPackages(manifest.peerDependencies);

  expect(Object.keys(asked)).not.toBeEmpty();
  expect(asked).toEqual(dragPackages(manifest.devDependencies));
});
