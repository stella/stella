import { useRouter, useRouterState, useTags } from "@tanstack/react-router";
import { bootChainPreloads } from "virtual:stella-boot-chain-preloads";

import {
  DOCUMENT_RENDERING,
  documentPreloadHrefs,
} from "@/boot/chain-preloads";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";
import { matchedAppFrameScope } from "@/routes/-app-frame-scope";

type BootChainLinksProps = {
  nonce: string | undefined;
  /** The interface locale the document renders in. */
  locale: string;
};

const linkHref = (attrs: unknown): string | undefined =>
  typeof attrs === "object" &&
  attrs !== null &&
  "rel" in attrs &&
  attrs.rel === "modulepreload" &&
  "href" in attrs &&
  typeof attrs.href === "string"
    ? attrs.href
    : undefined;

/**
 * Links the chunks this document imports before it shows content, so they
 * download beside the entry. Server only: React hoists the links into the
 * document head, and the client never renders this.
 *
 * They are low priority, as Start links the entry: the stylesheet and the
 * parser-blocking scripts of the head come first, so the first paint does
 * not wait behind them, and the entry shares the line with them evenly.
 */
export const BootChainLinks = ({ nonce, locale }: BootChainLinksProps) => {
  const router = useRouter();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const routeIds = useRouterState({
    select: (state) => state.matches.map((match) => match.routeId),
  });
  const frame = useRouterState({
    select: (state) => matchedAppFrameScope(state.matches),
  });
  const linkedByStart = new Set(
    useTags().flatMap((tag) => {
      const href = tag.tag === "link" ? linkHref(tag.attrs) : undefined;
      return href === undefined ? [] : [href];
    }),
  );
  const hrefs = documentPreloadHrefs({
    table: bootChainPreloads,
    document: {
      rendering: isPublicSsrPath(pathname)
        ? DOCUMENT_RENDERING.server
        : DOCUMENT_RENDERING.client,
      frame,
      locale,
    },
    routeIds,
    manifestRoutes: router.ssr?.manifest?.routes,
    linkedByStart,
  });
  return hrefs.map((href) => (
    <link
      key={href}
      rel="modulepreload"
      href={href}
      fetchPriority="low"
      nonce={nonce}
    />
  ));
};
