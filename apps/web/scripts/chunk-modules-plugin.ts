// Records which modules each client chunk carries, for the startup bundle
// gates (scripts/bundle-startup-build.ts). Sourcemaps list only modules with
// mapped source: a JSON module (a message catalog) has none, so a map cannot
// show that a chunk inlines one.
import { panic } from "better-result";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

import { repoRelativePath } from "@stll/portable-path";

/** Written beside `dist/client`, so it is never served. */
export const CHUNK_MODULES_FILE = "client-chunk-modules.json";

/** Output file (`assets/x.js`) to app-relative module id to rendered bytes. */
export type ChunkModules = Record<string, Record<string, number>>;

export const chunkModulesPlugin = (): Plugin => {
  let root = "";
  return {
    name: "stella-chunk-modules",
    apply: "build",
    applyToEnvironment: (environment) => environment.name === "client",
    configResolved: (config) => {
      root = config.root;
    },
    writeBundle: ({ dir }, bundle) => {
      const outDir = dir ?? panic("The client build has no output directory");
      const record: ChunkModules = Object.fromEntries(
        Object.values(bundle).flatMap((output) =>
          output.type === "chunk"
            ? [
                [
                  output.fileName,
                  Object.fromEntries(
                    Object.entries(output.modules)
                      // Virtual modules (`\0…`) have no file to name.
                      .filter(([id]) => path.isAbsolute(id))
                      .map(([id, module]) => [
                        repoRelativePath(root, id),
                        module.renderedLength,
                      ]),
                  ),
                ],
              ]
            : [],
        ),
      );
      writeFileSync(
        path.join(outDir, "..", CHUNK_MODULES_FILE),
        JSON.stringify(record),
      );
    },
  };
};
