import { createPathMatcher } from "@stll/ssr-kit";

import { isPublicToolDownloadPath } from "@/lib/knowledge/public-tools-path";
import { isPublicSsrPath } from "@/lib/public-ssr-paths";

export const isSsrDocumentRequest = (request: Request): boolean => {
  if (request.method !== "GET") {
    return false;
  }
  const { pathname } = new URL(request.url);
  if (isPublicToolDownloadPath(pathname)) {
    return false;
  }
  return (
    isPublicSsrPath(pathname) ||
    request.headers.get("Accept")?.includes("text/html") === true
  );
};

/**
 * Paths the server answers without rendering a page: server functions and
 * the file routes that build their own response. Every other GET or HEAD
 * renders, whatever it accepts: a page asked for without `text/html` is still
 * rendered by the start handler.
 */
export const NON_RENDER_PATHS = [
  { type: "subtree", path: "/_serverFn" },
  { type: "exact", path: "/robots.txt" },
  { type: "exact", path: "/sitemap.xml" },
  { type: "subtree", path: "/sitemaps" },
] as const;

const isNonRenderPath = createPathMatcher(NON_RENDER_PATHS);

/** Whether the server renders a page for this request, so it needs a render slot. */
export const isServerRenderRequest = (request: Request): boolean => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  const { pathname } = new URL(request.url);
  return !isNonRenderPath(pathname) && !isPublicToolDownloadPath(pathname);
};
