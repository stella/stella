import { preloadModule } from "react-dom";

import { rootRouteId } from "@tanstack/react-router";
import { bootChainPreloads } from "virtual:stella-boot-chain-preloads";

import {
  bootChainPreloadHrefs,
  DOCUMENT_RENDERING,
} from "@/boot/chain-preloads";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";
import type { AppFrameScope } from "@/routes/-app-frame-scope";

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

type PreloadBootChainOptions = {
  pathname: string;
  nonce: string | undefined;
  /** The interface locale the document renders in. */
  locale: string;
  /** The frame the matched routes select. */
  frame: AppFrameScope;
  /** The matched routes, root first. */
  routeIds: readonly string[];
  manifestRoutes: ManifestRoutes | undefined;
};

/**
 * Links the chunks this document imports before it shows content, so they
 * download beside the entry. Call it while rendering the document: React
 * writes the links into its head.
 */
export const preloadBootChain = ({
  pathname,
  nonce,
  locale,
  frame,
  routeIds,
  manifestRoutes,
}: PreloadBootChainOptions) => {
  const rendering = isPublicSsrPath(pathname)
    ? DOCUMENT_RENDERING.server
    : DOCUMENT_RENDERING.client;
  const bootChain = bootChainPreloadHrefs({
    table: bootChainPreloads,
    document: { rendering, frame, locale },
  });
  // Start links the root route's chunks (the entry) on every document, but
  // a matched route's own only for routes it renders on the server, so a
  // client-rendered document links those itself.
  const routes =
    rendering === DOCUMENT_RENDERING.client
      ? routeIds
          .filter((routeId) => routeId !== rootRouteId)
          .flatMap((routeId) => routePreloadHrefs(manifestRoutes?.[routeId]))
      : [];
  for (const href of new Set([...bootChain, ...routes])) {
    preloadModule(href, { as: "script", nonce });
  }
};
