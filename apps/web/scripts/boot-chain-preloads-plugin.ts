// Hands the server the client chunks of each boot chain module
// (src/lib/boot-chain-preloads.ts), so the document head can link them and
// they download beside the entry instead of one after another.
import { panic } from "better-result";
import path from "node:path";
import type { Plugin } from "vite";

import type {
  BootChainModule,
  BootChainPreloads,
} from "../src/lib/boot-chain-preloads";
import {
  BOOT_CHAIN_MODULES,
  mapBootChainModules,
} from "../src/lib/boot-chain-preloads";

const BOOT_CHAIN_PRELOADS_MODULE = "virtual:stella-boot-chain-preloads";
const RESOLVED_MODULE = `\0${BOOT_CHAIN_PRELOADS_MODULE}`;

type ClientChunk = {
  fileName: string;
  isEntry: boolean;
  imports: readonly string[];
  moduleIds: readonly string[];
};

const staticClosure = (
  roots: readonly string[],
  chunks: ReadonlyMap<string, ClientChunk>,
): Set<string> => {
  const reached = new Set<string>();
  const pending = [...roots];
  for (let fileName = pending.pop(); fileName; fileName = pending.pop()) {
    if (!reached.has(fileName)) {
      reached.add(fileName);
      const chunk =
        chunks.get(fileName) ??
        panic(`The client build imports ${fileName}, which it did not emit`);
      pending.push(...chunk.imports);
    }
  }
  return reached;
};

type BootChainChunksOptions = {
  chunks: readonly ClientChunk[];
  /** Absolute module id of each boot chain module. */
  moduleIds: Readonly<Record<BootChainModule, string>>;
};

/**
 * Each boot chain module's chunk with its static imports, less the chunks the
 * entry already loads (Start links those itself). A module in no chunk is a
 * build bug.
 */
export const bootChainChunks = ({
  chunks,
  moduleIds,
}: BootChainChunksOptions): Record<BootChainModule, string[]> => {
  const byFileName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const eager = staticClosure(
    chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName),
    byFileName,
  );
  const chunkOfModule = new Map(
    chunks.flatMap((chunk) =>
      chunk.moduleIds.map((id) => [id, chunk.fileName] as const),
    ),
  );
  return mapBootChainModules((module) => {
    const id = moduleIds[module];
    const root =
      chunkOfModule.get(id) ??
      panic(`No client chunk holds the boot chain module ${id}`);
    return [...staticClosure([root], byFileName)]
      .filter((fileName) => !eager.has(fileName))
      .toSorted();
  });
};

export const bootChainPreloadsPlugin = (): Plugin => {
  let preloads: BootChainPreloads | undefined;
  return {
    name: "stella-boot-chain-preloads",
    // Only the server reads the table; a client import fails to resolve.
    resolveId(id) {
      return id === BOOT_CHAIN_PRELOADS_MODULE &&
        this.environment.name !== "client"
        ? RESOLVED_MODULE
        : undefined;
    },
    load(id) {
      if (id !== RESOLVED_MODULE) {
        return undefined;
      }
      const table: BootChainPreloads =
        this.environment.config.command === "serve"
          ? { kind: "unbundled" }
          : (preloads ??
            panic("The server built before the client recorded its chunks"));
      return `export const bootChainPreloads = ${JSON.stringify(table)};`;
    },
    generateBundle(_options, bundle) {
      if (
        this.environment.name !== "client" ||
        this.environment.config.command !== "build"
      ) {
        return;
      }
      const { base, root } = this.environment.config;
      const files = bootChainChunks({
        chunks: Object.values(bundle).flatMap((output) =>
          output.type === "chunk" ? [output] : [],
        ),
        moduleIds: mapBootChainModules((module) =>
          path.join(root, BOOT_CHAIN_MODULES[module].source),
        ),
      });
      preloads = {
        kind: "bundled",
        urls: mapBootChainModules((module) =>
          files[module].map((fileName) => `${base}${fileName}`),
        ),
      };
    },
  };
};
