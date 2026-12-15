import { env } from "@/env";

export const externalApiOrigin = (): string => env.VITE_API_URL;

export const browserApiBaseUrl = (): string =>
  env.VITE_BROWSER_API_URL ?? externalApiOrigin();

export type BrowserApiOrigin = "same-origin" | "cross-origin";

/**
 * Whether the browser reaches the API through this web origin (the env
 * schema requires a browser API URL to share the app's origin), so the API's
 * cookies also arrive at this server.
 */
export const browserApiOrigin = (): BrowserApiOrigin =>
  env.VITE_BROWSER_API_URL === undefined ? "cross-origin" : "same-origin";

export const browserAuthBaseUrl = (): string => {
  if (env.VITE_BROWSER_API_URL === undefined) {
    return externalApiOrigin();
  }
  return new URL(env.VITE_BROWSER_API_URL).origin;
};

/** The auth base on the web app's own origin, or undefined when the browser
 *  calls auth on the API's origin. */
export const sameOriginAuthBaseUrl = (): string | undefined =>
  env.VITE_BROWSER_API_URL === undefined ? undefined : browserAuthBaseUrl();

export const browserApiRootUrl = (path: `/${string}`): string => {
  if (env.VITE_BROWSER_API_URL === undefined) {
    return new URL(path, externalApiOrigin()).toString();
  }
  return `${env.VITE_BROWSER_API_URL}${path}`;
};

// File URLs the API returns (content grants) are built on its public origin.
// A same-origin build reaches the API only through the /api path (and its CSP
// allows only that), so map those URLs onto the browser API base. URLs on any
// other origin (storage presigned URLs) are returned unchanged.
export const mapApiUrlToBrowserBase = (
  url: string,
  {
    apiOrigin,
    browserApiBase,
  }: { apiOrigin: string; browserApiBase: string | undefined },
): string => {
  if (browserApiBase === undefined) {
    return url;
  }
  const parsed = URL.parse(url);
  if (parsed === null || parsed.origin !== new URL(apiOrigin).origin) {
    return url;
  }
  return `${browserApiBase}${parsed.pathname}${parsed.search}${parsed.hash}`;
};

/** Whether the browser asks the API itself for this URL, not another origin. */
export const isBrowserApiUrl = (url: string): boolean =>
  URL.parse(toBrowserApiUrl(url))?.origin ===
  new URL(browserApiBaseUrl()).origin;

export const toBrowserApiUrl = (url: string): string =>
  mapApiUrlToBrowserBase(url, {
    apiOrigin: externalApiOrigin(),
    browserApiBase: env.VITE_BROWSER_API_URL,
  });
