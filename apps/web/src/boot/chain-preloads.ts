import { panic } from "better-result";

import { APP_FRAME_SCOPE } from "../routes/-app-frame-scope";
import type { AppFrameScope } from "../routes/-app-frame-scope";

/** How the server renders a document (see `routes/__root.tsx` `ssr`). */
export const DOCUMENT_RENDERING = {
  server: "server",
  client: "client",
} as const;

type DocumentRendering =
  (typeof DOCUMENT_RENDERING)[keyof typeof DOCUMENT_RENDERING];

const EVERY_FRAME = Object.values(APP_FRAME_SCOPE);

/**
 * The lazily imported modules a document waits on, one after another, before
 * it shows content: the client runtime (every document hydrates through it),
 * then, on a client-rendered document, the session read and the document
 * locale, and the pickers of the sign-in frame. Each import starts only once
 * the module before it has downloaded and run, so the server links their
 * chunks from the document head instead.
 * scripts/boot-chain-preloads-plugin.ts maps each source to its chunks.
 */
export const BOOT_CHAIN_MODULES = {
  "client-runtime": {
    source: "src/client-runtime.tsx",
    documents: [DOCUMENT_RENDERING.server, DOCUMENT_RENDERING.client],
    frames: EVERY_FRAME,
  },
  "auth-queries": {
    source: "src/lib/auth-queries.ts",
    documents: [DOCUMENT_RENDERING.client],
    frames: EVERY_FRAME,
  },
  "auth-client": {
    source: "src/lib/auth-client.ts",
    documents: [DOCUMENT_RENDERING.client],
    frames: EVERY_FRAME,
  },
  "client-document-locale": {
    source: "src/i18n/client-document-locale.ts",
    documents: [DOCUMENT_RENDERING.client],
    frames: EVERY_FRAME,
  },
  // `routes/-app-frame-host.tsx` renders them in the frame the matched
  // routes' `appFrame` selects.
  "auth-frame-pickers": {
    source: "src/routes/-auth-frame-pickers.tsx",
    documents: [DOCUMENT_RENDERING.client],
    frames: [APP_FRAME_SCOPE.auth],
  },
  "knowledge-public-frame": {
    source: "src/routes/-knowledge-public-frame.tsx",
    documents: [DOCUMENT_RENDERING.server],
    frames: [APP_FRAME_SCOPE.published],
  },
} as const satisfies Record<
  string,
  {
    source: string;
    documents: readonly DocumentRendering[];
    frames: readonly AppFrameScope[];
  }
>;

export type BootChainModule = keyof typeof BOOT_CHAIN_MODULES;

/** A value for every boot chain module, in chain order. */
export const mapBootChainModules = <T>(
  valueOf: (module: BootChainModule) => T,
): Record<BootChainModule, T> => ({
  "client-runtime": valueOf("client-runtime"),
  "auth-queries": valueOf("auth-queries"),
  "auth-client": valueOf("auth-client"),
  "client-document-locale": valueOf("client-document-locale"),
  "auth-frame-pickers": valueOf("auth-frame-pickers"),
  "knowledge-public-frame": valueOf("knowledge-public-frame"),
});

const BOOT_CHAIN_ORDER = Object.values(mapBootChainModules((module) => module));

/**
 * The client chunks of each boot chain module, and of each interface
 * locale's message catalogs (every domain `loadLocaleMessages` loads), which
 * the build writes into the server bundle. Development serves source
 * modules, so there is no chunk to link.
 */
export type BootChainPreloads =
  | { kind: "unbundled" }
  | {
      kind: "bundled";
      urls: Record<BootChainModule, readonly string[]>;
      catalogs: Readonly<Record<string, readonly string[]>>;
    };

/** What a document needs before it shows content. */
type BootChainDocument = {
  rendering: DocumentRendering;
  /** The frame the matched routes select. */
  frame: AppFrameScope;
  /** The interface locale whose catalogs a client-rendered document loads. */
  locale: string;
};

type BootChainPreloadHrefsOptions = {
  table: BootChainPreloads;
  document: BootChainDocument;
};

/** The chunk URLs a document links, without repeats. */
export const bootChainPreloadHrefs = ({
  table,
  document: { rendering, frame, locale },
}: BootChainPreloadHrefsOptions): string[] => {
  switch (table.kind) {
    case "unbundled":
      return [];
    case "bundled": {
      const modules = BOOT_CHAIN_ORDER.filter(
        (module) =>
          BOOT_CHAIN_MODULES[module].documents.some(
            (document) => document === rendering,
          ) &&
          BOOT_CHAIN_MODULES[module].frames.some((scope) => scope === frame),
      ).flatMap((module) => table.urls[module]);
      // Server-rendered documents keep their own catalog loading.
      const catalogs =
        rendering === DOCUMENT_RENDERING.client
          ? (table.catalogs[locale] ??
            panic(`The build recorded no message catalogs for ${locale}`))
          : [];
      return [...new Set([...modules, ...catalogs])];
    }
    default:
      table satisfies never;
      return panic("Unknown boot chain preload table");
  }
};

/** Start's client manifest entry of a route (`router.ssr.manifest`). */
type ManifestRoute = { preloads?: (string | { href: string })[] };
type ManifestRoutes = Readonly<Record<string, ManifestRoute | undefined>>;

/** A route's chunks; a route without its own has none listed. */
const routePreloadHrefs = (route: ManifestRoute | undefined): string[] =>
  route?.preloads !== undefined
    ? route.preloads.map((link) =>
        typeof link === "string" ? link : link.href,
      )
    : [];

type DocumentPreloadHrefsOptions = BootChainPreloadHrefsOptions & {
  /** The matched routes, root first. */
  routeIds: readonly string[];
  manifestRoutes: ManifestRoutes | undefined;
  /** What Start's head already links. */
  linkedByStart: ReadonlySet<string>;
};

/**
 * The chunk URLs a document links beside Start's own, each once: the boot
 * chain and, on a client-rendered document, the matched routes' chunks,
 * which Start links only for routes it renders on the server.
 */
export const documentPreloadHrefs = ({
  table,
  document,
  routeIds,
  manifestRoutes,
  linkedByStart,
}: DocumentPreloadHrefsOptions): string[] => {
  const routes =
    document.rendering === DOCUMENT_RENDERING.client
      ? routeIds.flatMap((routeId) =>
          routePreloadHrefs(manifestRoutes?.[routeId]),
        )
      : [];
  return [
    ...new Set([...bootChainPreloadHrefs({ table, document }), ...routes]),
  ].filter((href) => !linkedByStart.has(href));
};
