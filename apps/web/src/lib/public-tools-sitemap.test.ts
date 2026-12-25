import { describe, expect, test } from "bun:test";

Object.assign(import.meta.env, {
  VITE_API_URL: "http://localhost:3001",
  VITE_PUBLIC_APP_URL: "http://localhost:3000",
});

const { createPublicToolsSitemapXml, TOOLS_SITEMAP_PATH } =
  await import("@/lib/public-tools-sitemap");
const { createPublicLawSitemapIndexXml } =
  await import("@/lib/public-law-sitemap");

describe("public tools sitemap", () => {
  test("dark-launched tools sitemap publishes no tool URLs", () => {
    const xml = createPublicToolsSitemapXml({
      publicToolsIndexingEnabled: false,
    });

    expect(xml).toContain("<urlset");
    expect(xml).not.toContain("/tools");
  });

  test("enabled tools sitemap lists the static browse surfaces", () => {
    const xml = createPublicToolsSitemapXml({
      publicToolsIndexingEnabled: true,
    });

    expect(xml).toContain(
      "<loc>http://localhost:3000/knowledge/tools/catalogue</loc>",
    );
    expect(xml).toContain(
      "<loc>http://localhost:3000/knowledge/tools/contribute</loc>",
    );
    // An organization's own page beside the list is never published.
    expect(xml).not.toContain(
      "<loc>http://localhost:3000/knowledge/tools</loc>",
    );
    expect(xml).not.toContain("organization");
    expect(xml).not.toContain("workspace");
  });

  test("root sitemap index registers the tools sitemap when tools indexing is on", () => {
    const withTools = createPublicLawSitemapIndexXml([], {
      publicLawIndexingEnabled: false,
      publicToolsIndexingEnabled: true,
    });
    expect(withTools).toContain(
      `<loc>http://localhost:3000${TOOLS_SITEMAP_PATH}</loc>`,
    );

    const withoutTools = createPublicLawSitemapIndexXml([], {
      publicLawIndexingEnabled: false,
      publicToolsIndexingEnabled: false,
    });
    expect(withoutTools).not.toContain(TOOLS_SITEMAP_PATH);
  });
});
