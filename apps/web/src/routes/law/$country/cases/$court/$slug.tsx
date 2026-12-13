import { createFileRoute } from "@tanstack/react-router";

import { publicDecisionSearchSchema } from "@/routes/law/-case-detail-search";
import { PublicDecisionPage } from "@/routes/law/-case-detail.page";
import { DecisionReaderPending } from "@/routes/law/-case-detail.pending";
import { publicDecisionHead } from "@/routes/law/-public-decision-head";
import { loadPublicDecisionRoute } from "@/routes/law/-public-decision-route";

export const Route = createFileRoute("/law/$country/cases/$court/$slug")({
  validateSearch: publicDecisionSearchSchema,
  loaderDeps: ({ search }) => search,
  loader: loadPublicDecisionRoute,
  head: publicDecisionHead,
  component: PublicDecisionPage,
  pendingComponent: DecisionReaderPending,
});
