import { createFileRoute } from "@tanstack/react-router";

import { routePresentation } from "@/routes/-route-presentation";
import { knowledgeLandingSearchSchema } from "@/routes/knowledge/-knowledge-landing-search.logic";
import { KnowledgeLandingPage } from "@/routes/knowledge/-knowledge-landing.page";
import { KnowledgeLandingPending } from "@/routes/knowledge/-knowledge-landing.pending";

export const Route = createFileRoute("/knowledge/")({
  staticData: { presentation: routePresentation({ type: "inherit" }) },
  validateSearch: knowledgeLandingSearchSchema,
  component: KnowledgeLandingPage,
  pendingComponent: KnowledgeLandingPending,
});
