import { createFileRoute } from "@tanstack/react-router";

import { KNOWLEDGE_CATALOGUE_PATHS } from "@/lib/knowledge/knowledge-catalogues";
import { pageTitle } from "@/lib/page-title";
import { routePresentation } from "@/routes/-route-presentation";
import "@/routes/knowledge/-components/catalogue/tool-detail-inspector-registration";
import { toolsSearchSchema } from "@/features/knowledge/views/tools/tools-search.logic";
import { turnAwaySignedOutVisitor } from "@/routes/knowledge/-knowledge-member-route";
import { ToolsPage } from "@/routes/knowledge/-member/tools.page";
import { ToolsPending } from "@/routes/knowledge/-member/tools.pending";

// The organization's tools: what it has installed, connected and
// recommended. The published list every visitor reads (and crawlers index)
// lives at `/knowledge/tools/catalogue`.
export const Route = createFileRoute("/knowledge/tools")({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "knowledge.sections.tools.title",
      to: "/knowledge/tools",
    }),
  },
  validateSearch: toolsSearchSchema,
  beforeLoad: async ({ context: { queryClient } }) => {
    await turnAwaySignedOutVisitor({
      queryClient,
      visitor: { kind: "catalogue", to: KNOWLEDGE_CATALOGUE_PATHS.tools },
    });
  },
  head: () => ({
    meta: [{ title: pageTitle("knowledge.sections.tools.title") }],
  }),
  component: ToolsPage,
  pendingComponent: ToolsPending,
});
