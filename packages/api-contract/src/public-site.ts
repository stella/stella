/**
 * Every address on the public site (`apps/landing`) that product code links
 * to. `apps/landing/src/lib/public-site-links.test.ts` proves each path is a
 * page or file the landing build emits, and the
 * `public-site-links/no-public-site-literal` lint rule keeps site URLs out
 * of every other product module.
 */
export const PUBLIC_SITE_ORIGIN = "https://stll.app";

/** Canonical paths: a page ends in `/` (the site builds `<path>/index.html`
 *  and redirects the slashless form), a file names its extension. */
export const PUBLIC_SITE_PATHS = {
  home: "/",
  terms: "/terms/",
  support: "/support/",
  changelog: "/changelog/",
  docs: "/docs/",
  connectAiAssistantDocs: "/docs/get-started/connect-ai-assistant/",
  cliDocs: "/docs/get-started/cli/",
  cliMcpProduct: "/product/cli-mcp/",
  // Export manifests name it in `$schema`, and JSON Schema tooling fetches it.
  dataExportSchema: "/schemas/stella-data-export.v1.schema.json",
} as const satisfies Record<string, `/${string}`>;

export type PublicSitePage = keyof typeof PUBLIC_SITE_PATHS;

export const publicSiteUrl = <Page extends PublicSitePage>(page: Page) =>
  `${PUBLIC_SITE_ORIGIN}${PUBLIC_SITE_PATHS[page]}` as const;
