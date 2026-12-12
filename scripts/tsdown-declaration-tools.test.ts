import { expect, test } from "bun:test";
import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";

const trackedTsdownConfigs = () => {
  const configs = trackedPaths(process.cwd(), {
    pathspecs: ["**/tsdown.config.ts"],
  });
  expect(configs.length).toBeGreaterThan(0);
  return configs;
};

test("every declaration tool is resolved from and declared by its workspace", async () => {
  for (const configPath of trackedTsdownConfigs()) {
    const source = await Bun.file(configPath).text();
    if (!/generator:\s*["'](?:tsgo|tsrs)["']/u.test(source)) {
      continue;
    }

    expect(
      source,
      `${configPath}: resolve declaration tools from the package; fixed paths into node_modules are not allowed`,
    ).not.toMatch(/path:\s*[^\n]*node_modules/u);

    const toolPackages = [
      ...source.matchAll(
        /moduleUrl:\s*import\.meta\.resolve\(["']([^"']+)["']\)/gu,
      ),
    ].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
    expect(
      toolPackages,
      `${configPath}: resolve the declaration API from this workspace`,
    ).not.toHaveLength(0);

    const packageJsonPath = path.join(path.dirname(configPath), "package.json");
    const manifest: unknown = await Bun.file(packageJsonPath).json();

    for (const toolPackage of toolPackages) {
      expect(
        manifest,
        `${configPath}: ${toolPackage} must be declared by this workspace`,
      ).toMatchObject({ devDependencies: { [toolPackage]: "catalog:" } });
    }
  }
});
