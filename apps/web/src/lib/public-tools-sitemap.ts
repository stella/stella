import { isPublicKnowledgeSitemapEnabled } from "@/lib/knowledge/public-knowledge-launch";
import {
  assertSitemapXmlWithinProtocolLimits,
  escapeSitemapXml,
  SITEMAP_XML_RESPONSE_HEADERS,
  TOOLS_SITEMAP_PATH,
} from "@/lib/public-sitemap";
import { createPublicToolsCanonicalUrl } from "@/lib/public-tools-seo";
import { publicToolCrawlPaths } from "@/public-crawl-policy";

export { SITEMAP_XML_RESPONSE_HEADERS, TOOLS_SITEMAP_PATH };

type PublicToolsSitemapOptions = {
  publicToolsIndexingEnabled?: boolean;
};

export const createPublicToolsSitemapXml = ({
  publicToolsIndexingEnabled = isPublicKnowledgeSitemapEnabled(),
}: PublicToolsSitemapOptions = {}): string => {
  if (!publicToolsIndexingEnabled) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
</urlset>
`;
  }

  const entries = publicToolCrawlPaths()
    .map(
      (path) => `  <url>
    <loc>${escapeSitemapXml(createPublicToolsCanonicalUrl(path))}</loc>
  </url>`,
    )
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</urlset>
`;

  assertSitemapXmlWithinProtocolLimits(xml);

  return xml;
};
