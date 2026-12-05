import { panic } from "better-result";

/** How the server renders a document (see `routes/__root.tsx` `ssr`). */
export const DOCUMENT_RENDERING = {
  server: "server",
  client: "client",
} as const;

type DocumentRendering =
  (typeof DOCUMENT_RENDERING)[keyof typeof DOCUMENT_RENDERING];

/**
 * The lazily imported modules a document waits on, one after another, before
 * it shows content: the client runtime (every document hydrates through it),
 * then, on a client-rendered document, the session read and the document
 * locale. Each import starts only once the previous module has downloaded and
 * run, so the server links their chunks from the document head instead.
 * scripts/boot-chain-preloads-plugin.ts maps each source to its chunks.
 */
export const BOOT_CHAIN_MODULES = {
  "client-runtime": {
    source: "src/client-runtime.tsx",
    documents: [DOCUMENT_RENDERING.server, DOCUMENT_RENDERING.client],
  },
  "auth-queries": {
    source: "src/lib/auth-queries.ts",
    documents: [DOCUMENT_RENDERING.client],
  },
  "auth-client": {
    source: "src/lib/auth-client.ts",
    documents: [DOCUMENT_RENDERING.client],
  },
  "client-document-locale": {
    source: "src/i18n/client-document-locale.ts",
    documents: [DOCUMENT_RENDERING.client],
  },
} as const;

export type BootChainModule = keyof typeof BOOT_CHAIN_MODULES;

/** A value for every boot chain module, in chain order. */
export const mapBootChainModules = <T>(
  valueOf: (module: BootChainModule) => T,
): Record<BootChainModule, T> => ({
  "client-runtime": valueOf("client-runtime"),
  "auth-queries": valueOf("auth-queries"),
  "auth-client": valueOf("auth-client"),
  "client-document-locale": valueOf("client-document-locale"),
});

const BOOT_CHAIN_ORDER = Object.values(mapBootChainModules((module) => module));

/**
 * The client chunks of each boot chain module, which the build writes into
 * the server bundle. Development serves source modules, so there is no chunk
 * to link.
 */
export type BootChainPreloads =
  | { kind: "unbundled" }
  | { kind: "bundled"; urls: Record<BootChainModule, readonly string[]> };

type BootChainPreloadHrefsOptions = {
  table: BootChainPreloads;
  rendering: DocumentRendering;
};

/** The chunk URLs a document of this rendering links, without repeats. */
export const bootChainPreloadHrefs = ({
  table,
  rendering,
}: BootChainPreloadHrefsOptions): string[] => {
  switch (table.kind) {
    case "unbundled":
      return [];
    case "bundled":
      return [
        ...new Set(
          BOOT_CHAIN_ORDER.filter((module) =>
            BOOT_CHAIN_MODULES[module].documents.some(
              (document) => document === rendering,
            ),
          ).flatMap((module) => table.urls[module]),
        ),
      ];
    default:
      table satisfies never;
      return panic("Unknown boot chain preload table");
  }
};
