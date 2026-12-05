import { preloadModule } from "react-dom";

import { bootChainPreloads } from "virtual:stella-boot-chain-preloads";

import {
  bootChainPreloadHrefs,
  DOCUMENT_RENDERING,
} from "@/lib/boot-chain-preloads";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";

type PreloadBootChainOptions = {
  pathname: string;
  nonce: string | undefined;
};

/**
 * Links the boot chain chunks this document imports, so they download beside
 * the entry. Call it while rendering the document: React writes the links
 * into its head.
 */
export const preloadBootChain = ({
  pathname,
  nonce,
}: PreloadBootChainOptions) => {
  const hrefs = bootChainPreloadHrefs({
    table: bootChainPreloads,
    rendering: isPublicSsrPath(pathname)
      ? DOCUMENT_RENDERING.server
      : DOCUMENT_RENDERING.client,
  });
  for (const href of hrefs) {
    preloadModule(href, { as: "script", nonce });
  }
};
