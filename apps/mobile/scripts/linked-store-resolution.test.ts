import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dir, "..");

// Bun's isolated linker with `globalStore` links a package without workspace
// dependencies to a shared store outside the checkout:
//   node_modules/.bun/<pkg> -> <store>/<pkg>-<hash>
// A package that stays inside the checkout reaches such a dependency through
// a relative link into that entry. Metro has to follow both links to resolve
// a package subpath, as `@stll/folio-core` does for `@stll/docx-core/ops`.
const writeFile = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const linkedStoreWorkspace = (root: string) => {
  const store = path.join(root, "store", "@fixture+docx@1.0.0+a-0");
  const docx = path.join(store, "node_modules", "@fixture", "docx");
  writeFile(
    path.join(docx, "package.json"),
    JSON.stringify({
      exports: { "./ops": "./dist/ops/index.js" },
      name: "@fixture/docx",
      version: "1.0.0",
    }),
  );
  writeFile(path.join(docx, "dist", "ops", "index.js"), "export {};\n");
  const runtime = path.join(root, "store", "runtime@1.0.0-0", "modules");
  writeFile(path.join(runtime, "empty-module.js"), "\n");

  const workspace = path.join(root, "workspace");
  const bunStore = path.join(workspace, "node_modules", ".bun");
  const folioEntry = path.join(bunStore, "@fixture+folio@1.0.0+a");
  const folio = path.join(folioEntry, "node_modules", "@fixture", "folio");
  writeFile(
    path.join(folio, "package.json"),
    JSON.stringify({
      exports: { ".": "./dist/markdown/index.js" },
      name: "@fixture/folio",
      version: "1.0.0",
    }),
  );
  const origin = path.join(folio, "dist", "markdown", "index.js");
  writeFile(origin, 'export * from "@fixture/docx/ops";\n');
  symlinkSync(store, path.join(bunStore, "@fixture+docx@1.0.0+a"));
  symlinkSync(
    "../../../@fixture+docx@1.0.0+a/node_modules/@fixture/docx",
    path.join(folioEntry, "node_modules", "@fixture", "docx"),
  );
  mkdirSync(path.join(workspace, "node_modules", "@fixture"));
  symlinkSync(
    "../.bun/@fixture+folio@1.0.0+a/node_modules/@fixture/folio",
    path.join(workspace, "node_modules", "@fixture", "folio"),
  );
  writeFile(
    path.join(workspace, "package.json"),
    JSON.stringify({ private: true, workspaces: ["apps/*"] }),
  );
  const projectRoot = path.join(workspace, "apps", "mobile");
  writeFile(
    path.join(projectRoot, "package.json"),
    JSON.stringify({ name: "mobile", private: true }),
  );
  writeFile(path.join(projectRoot, "index.js"), 'import "@fixture/folio";\n');
  return {
    expected: path.join(docx, "dist", "ops", "index.js"),
    origin,
    projectRoot,
    runtime,
    workspace,
  };
};

// Builds Metro's dependency graph the way `expo export` and `expo start` do:
// the app's Metro config, Expo's file map with the on-demand file system, and
// the watch folders each command keeps.
const RESOLVE = `
const path = require('node:path');
const fixture = JSON.parse(process.env.FIXTURE);
const createFileMapModule = require('@expo/metro/metro/node-haste/DependencyGraph/createFileMap');
const expoFileMap = require('@expo/cli/build/src/start/server/metro/createFileMap-fork');
Object.defineProperty(createFileMapModule, 'default', { value: expoFileMap.default });
const graphModule = require('@expo/metro/metro/node-haste/DependencyGraph');
const DependencyGraph = graphModule.default ?? graphModule;
const { getDefaultConfig, mergeConfig } = require('@expo/metro/metro-config');
(async () => {
  const resolved = {};
  for (const [command, watchFolders] of Object.entries(fixture.watchFolders)) {
    const config = mergeConfig(
      await getDefaultConfig(process.cwd()),
      require('./metro.config.cjs'),
      {
        cacheStores: [],
        fileMapCacheDirectory: path.join(fixture.cache, command),
        projectRoot: fixture.projectRoot,
        reporter: { update() {} },
        resetCache: true,
        server: { unstable_serverRoot: fixture.workspace },
        watchFolders,
      },
    );
    config.resolver.unstable_onDemandFilesystem = true;
    const graph = new DependencyGraph(config, { watch: false });
    await graph.ready();
    try {
      resolved[command] = graph.resolveDependency(
        fixture.origin,
        { data: { asyncType: null, isESMImport: true, isOptional: false, key: 'ops', locs: [] }, name: '@fixture/docx/ops' },
        'ios',
        {},
      ).filePath;
    } catch (error) {
      resolved[command] = String(error.message).split('\\n')[0];
    } finally {
      await graph.end();
    }
  }
  process.stdout.write(JSON.stringify(resolved));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

test("Metro resolves a package subpath through links into Bun's global store", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "linked-store-")));
  try {
    const fixture = linkedStoreWorkspace(root);
    const result = spawnSync(process.execPath, ["-e", RESOLVE], {
      cwd: APP_ROOT,
      encoding: "utf-8",
      env: {
        ...process.env,
        FIXTURE: JSON.stringify({
          cache: path.join(root, "cache"),
          origin: fixture.origin,
          projectRoot: fixture.projectRoot,
          watchFolders: {
            export: [fixture.projectRoot, fixture.runtime],
            start: [
              fixture.projectRoot,
              path.join(fixture.workspace, "node_modules"),
              fixture.runtime,
            ],
          },
          workspace: fixture.workspace,
        }),
      },
      maxBuffer: 2 ** 30,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      export: fixture.expected,
      start: fixture.expected,
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
