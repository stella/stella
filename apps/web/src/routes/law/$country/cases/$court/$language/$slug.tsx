import { createFileRoute } from "@tanstack/react-router";

import { publicDecisionSearchSchema } from "@/routes/law/-case-detail-search";
import { PublicLanguageDecisionPage } from "@/routes/law/-case-detail.page";
import { DecisionReaderPending } from "@/routes/law/-case-detail.pending";
import { publicDecisionHead } from "@/routes/law/-public-decision-head";
import { loadPublicDecisionRoute } from "@/routes/law/-public-decision-route";

export const Route = createFileRoute(
  "/law/$country/cases/$court/$language/$slug",
)({
  validateSearch: publicDecisionSearchSchema,
  loaderDeps: ({ search }) => search,
  loader: loadPublicDecisionRoute,
  head: publicDecisionHead,
  component: PublicLanguageDecisionPage,
  pendingComponent: DecisionReaderPending,
});
