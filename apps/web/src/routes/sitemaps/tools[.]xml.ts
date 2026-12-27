import { createFileRoute } from "@tanstack/react-router";

import { isPublicKnowledgeSitemapEnabled } from "@/lib/knowledge/public-knowledge-launch";
import {
  createPublicToolsSitemapXml,
  SITEMAP_XML_RESPONSE_HEADERS,
} from "@/lib/public-tools-sitemap";

export const Route = createFileRoute("/sitemaps/tools.xml")({
  server: {
    handlers: {
      GET: () => {
        if (!isPublicKnowledgeSitemapEnabled()) {
          return new Response("Not Found", { status: 404 });
        }

        return new Response(createPublicToolsSitemapXml(), {
          headers: SITEMAP_XML_RESPONSE_HEADERS,
        });
      },
    },
  },
});
