import { env } from "@/api/env";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { createJinaFetcher } from "@/api/lib/web-search/jina";
import { createNativeUrlFetcher } from "@/api/lib/web-search/native-reader";
import { createTavilyProvider } from "@/api/lib/web-search/tavily";
import { selectedWebServices } from "@/api/lib/web-search/tool-services/choices";
import type {
  ToolDeployment,
  WebChoices,
} from "@/api/lib/web-search/tool-services/choices";
import type { UrlFetcher, WebSearchProvider } from "@/api/lib/web-search/types";

import { createExaReader, createExaSearch } from "./exa";
import type { ExaCredential } from "./exa";

/** The historic search and fetch slots belong exclusively to Tavily and Jina. */
export type WebSearchKeys = {
  searchUnreadable?: boolean;
  readUnreadable?: boolean;
  choices?: WebChoices;
  exa?: ExaCredential;
  searchApiKey?: string | null | undefined;
  fetchApiKey?: string | null | undefined;
};

export type ResolvedWebSearchProviders = {
  webSearchProvider: WebSearchProvider | null;
  urlFetcher: UrlFetcher | null;
};

/**
 * Platform deploy configuration for web search. Passed explicitly so
 * the resolver stays pure and unit-testable; `webSearchDeployConfigFromEnv`
 * supplies the live values.
 */
export type WebSearchDeployConfig = ToolDeployment & {
  platformSearchApiKey: string | undefined;
  platformFetchApiKey: string | undefined;
};

/** Null means the job is unavailable. A missing key or disabled choice
 * never authorizes another supplier to perform this job. */
export const resolveWebSearchProviders = (
  deploy: WebSearchDeployConfig,
  keys?: WebSearchKeys,
): ResolvedWebSearchProviders => {
  const selected = selectedWebServices(deploy, keys?.choices);
  if (
    keys?.searchUnreadable ||
    (selected.search === "tavily" && keys?.searchApiKey?.trim() === "")
  ) {
    selected.search = null;
  }
  if (
    keys?.readUnreadable ||
    (selected.read === "jina" && keys?.fetchApiKey?.trim() === "")
  ) {
    selected.read = null;
  }
  const tavily = keys?.searchApiKey ?? deploy.platformSearchApiKey;
  const jina = keys?.fetchApiKey ?? deploy.platformFetchApiKey;
  const exa = keys?.exa;
  let webSearchProvider: WebSearchProvider | null = null;
  let urlFetcher: UrlFetcher | null = null;
  if (selected.search === "tavily" && tavily) {
    webSearchProvider = createTavilyProvider({ apiKey: tavily });
  } else if (selected.search === "exa" && exa?.apiKey.trim()) {
    webSearchProvider = createExaSearch(exa);
  }
  if (selected.read === "native") {
    urlFetcher = createNativeUrlFetcher();
  } else if (selected.read === "jina") {
    urlFetcher = createJinaFetcher({ apiKey: jina || undefined });
  } else if (selected.read === "exa" && exa?.apiKey.trim()) {
    urlFetcher = createExaReader(exa);
  }
  return { webSearchProvider, urlFetcher };
};

export const webSearchDeployConfigFromEnv = (): WebSearchDeployConfig => ({
  featureEnabled: isDeploymentFeatureEnabled("FEATURE_WEB_SEARCH"),
  exaEnabled: env.WEB_EXA_ENABLED,
  searchProvider: env.WEB_SEARCH_PROVIDER,
  fetchProvider: env.WEB_FETCH_PROVIDER,
  platformSearchApiKey: env.TAVILY_API_KEY,
  platformFetchApiKey: env.JINA_API_KEY,
});

export const resolveWebSearchProvidersFromEnv = (
  keys?: WebSearchKeys,
): ResolvedWebSearchProviders =>
  resolveWebSearchProviders(webSearchDeployConfigFromEnv(), keys);
