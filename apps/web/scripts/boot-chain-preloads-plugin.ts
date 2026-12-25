import { panic } from "better-result";
import path from "node:path";
import type { Plugin } from "vite";

// Hands the server the client chunks of each boot chain module
// (src/boot/chain-preloads.ts), so the document head can link them and
// they download beside the entry instead of one after another.
import { pushEach } from "@stll/collections";

import type {
  BootChainModule,
  BootChainPreloads,
} from "../src/boot/chain-preloads";
import {
  BOOT_CHAIN_MODULES,
  mapBootChainModules,
} from "../src/boot/chain-preloads";

const BOOT_CHAIN_PRELOADS_MODULE = "virtual:stella-boot-chain-preloads";
const RESOLVED_MODULE = `\0${BOOT_CHAIN_PRELOADS_MODULE}`;

type ClientChunk = {
  fileName: string;
  isEntry: boolean;
  isDynamicEntry: boolean;
  /** The module whose exports the chunk serves, when it is an entry. */
  facadeModuleId: string | null;
  /** Every module the chunk carries. */
  moduleIds: readonly string[];
  imports: readonly string[];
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
      pushEach(pending, chunk.imports);
    }
  }
  return reached;
};

/**
 * The chunks an `import()` of a module loads: its dynamic entry chunk, which
 * may be a facade re-exporting code the bundler placed in another chunk (so
 * the module's code chunk alone would miss it), with its static imports,
 * less the chunks the entry already loads (Start links those itself). A
 * module the entry already loads may have no dynamic entry chunk, and its
 * `import()` loads nothing new; any other module without one is a build bug.
 */
export const lazyImportChunks = (chunks: readonly ClientChunk[]) => {
  const byFileName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const eager = staticClosure(
    chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName),
    byFileName,
  );
  const importedChunk = new Map(
    chunks.flatMap((chunk) =>
      chunk.isDynamicEntry && chunk.facadeModuleId !== null
        ? [[chunk.facadeModuleId, chunk.fileName] as const]
        : [],
    ),
  );
  const eagerModules = new Set(
    chunks.flatMap((chunk) =>
      eager.has(chunk.fileName) ? chunk.moduleIds : [],
    ),
  );
  return (moduleIds: readonly string[]): string[] =>
    [
      ...staticClosure(
        moduleIds.flatMap((id) => {
          const imported = importedChunk.get(id);
          if (imported !== undefined) {
            return [imported];
          }
          return eagerModules.has(id)
            ? []
            : panic(`No client chunk is the dynamic import of ${id}`);
        }),
        byFileName,
      ),
    ]
      .filter((fileName) => !eager.has(fileName))
      .toSorted();
};

type BootChainChunksOptions = {
  chunks: readonly ClientChunk[];
  /** Absolute module id of each boot chain module. */
  moduleIds: Readonly<Record<BootChainModule, string>>;
};

/** The chunks each boot chain module's `import()` loads. */
export const bootChainChunks = ({
  chunks,
  moduleIds,
}: BootChainChunksOptions): Record<BootChainModule, string[]> => {
  const chunksOf = lazyImportChunks(chunks);
  return mapBootChainModules((module) => chunksOf([moduleIds[module]]));
};

// `loadLocaleMessages` (src/i18n/i18n-store.ts) loads a locale's domains
// through the generated loaders and the folio editor catalog itself.
const CATALOG_LOADERS_SOURCE = "src/i18n/langs/loaders.gen.ts";
const CATALOG_STORE_SOURCE = "src/i18n/i18n-store.ts";
const DOMAIN_CATALOG_PATH = /\/namespaces\/(?<locale>[^/]+)\/[^/]+\.json$/u;
const folioCatalogSpecifier = (locale: string) =>
  `@stll/folio-react/messages/${locale}`;

/**
 * The catalogs the generated loaders import, by locale. Read from the bundle:
 * importing the loaders here would make every catalog a dependency of the
 * Vite config, and each text edit would restart the dev server.
 */
export const domainCatalogsByLocale = (
  importedIds: Iterable<string>,
): Map<string, string[]> => {
  const byLocale = new Map<string, string[]>();
  for (const id of importedIds) {
    const locale =
      DOMAIN_CATALOG_PATH.exec(id.replaceAll("\\", "/"))?.groups?.["locale"] ??
      panic(`${CATALOG_LOADERS_SOURCE} imports ${id}, which is no catalog`);
    const ids = byLocale.get(locale);
    if (ids === undefined) {
      byLocale.set(locale, [id]);
    } else {
      ids.push(id);
    }
  }
  const domainCounts = new Set([...byLocale.values()].map((ids) => ids.length));
  if (domainCounts.size !== 1) {
    panic(`${CATALOG_LOADERS_SOURCE} imports different domains per locale`);
  }
  return byLocale;
};

export const bootChainPreloadsPlugin = (): Plugin => {
  let preloads: BootChainPreloads | undefined;
  return {
    name: "stella-boot-chain-preloads",
    // Only the server reads the table; a client import fails to resolve.
    // The dev dependency scan reads client sources before Start strips
    // their server-only code, so it meets the import: a resolved virtual id
    // is external to it, while an unresolved one aborts the whole scan. The
    // scan runs in the client environment and marks its resolves with
    // `scan`, which Vite passes to plugins but leaves out of the hook type.
    resolveId(id, _importer, options) {
      return id === BOOT_CHAIN_PRELOADS_MODULE &&
        (this.environment.name !== "client" ||
          ("scan" in options && options.scan === true))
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
    async generateBundle(_options, bundle) {
      if (
        this.environment.name !== "client" ||
        this.environment.config.command !== "build"
      ) {
        return;
      }
      const { base, root } = this.environment.config;
      const chunks = Object.values(bundle).flatMap((output) =>
        output.type === "chunk" ? [output] : [],
      );
      const files = bootChainChunks({
        chunks,
        moduleIds: mapBootChainModules((module) =>
          path.join(root, BOOT_CHAIN_MODULES[module].source),
        ),
      });
      // Each catalog is resolved as its loader imports it, and must be one
      // of that loader's dynamic imports: a renamed path fails the build
      // instead of linking nothing.
      const dynamicImportsOf = (source: string) => {
        const id = path.join(root, source);
        return {
          id,
          imports: new Set(
            this.getModuleInfo(id)?.dynamicallyImportedIds ??
              panic(`The client build did not load ${source}`),
          ),
        };
      };
      const loaders = dynamicImportsOf(CATALOG_LOADERS_SOURCE);
      const store = dynamicImportsOf(CATALOG_STORE_SOURCE);
      const resolveCatalog = async (
        specifier: string,
        importer: { id: string; imports: ReadonlySet<string> },
      ) => {
        const resolved = await this.resolve(specifier, importer.id);
        const id =
          resolved?.id ?? panic(`The client build cannot resolve ${specifier}`);
        return importer.imports.has(id)
          ? id
          : panic(`${importer.id} does not import ${specifier} dynamically`);
      };
      const chunksOf = lazyImportChunks(chunks);
      const catalogs = Object.fromEntries(
        await Promise.all(
          [...domainCatalogsByLocale(loaders.imports)].map(
            async ([locale, domainCatalogs]) => {
              const moduleIds = [
                ...domainCatalogs,
                await resolveCatalog(folioCatalogSpecifier(locale), store),
              ];
              return [
                locale,
                chunksOf(moduleIds).map((fileName) => `${base}${fileName}`),
              ] as const;
            },
          ),
        ),
      );
      preloads = {
        kind: "bundled",
        urls: mapBootChainModules((module) =>
          files[module].map((fileName) => `${base}${fileName}`),
        ),
        catalogs,
      };
    },
  };
};
