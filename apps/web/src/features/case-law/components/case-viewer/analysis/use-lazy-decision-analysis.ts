import { useQuery } from "@tanstack/react-query";

import { useDecisionAnalysis } from "@/features/case-law/components/case-viewer/analysis/use-decision-analysis";
import { DECISION_AI_MODE } from "@/features/case-law/components/case-viewer/decision-ai-mode";
import type { DecisionAnalysisKey } from "@/features/case-law/queries/decision-analysis";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";

type UseLazyDecisionAnalysisOptions = DecisionAnalysisKey & {
  documentReady: boolean;
  textAllowsDerivedAi: boolean;
  mode: "enabled" | "gated";
};

/** The reader and inspector share the authenticated, versioned lazy generation path. */
export const useLazyDecisionAnalysis = ({
  documentReady,
  textAllowsDerivedAi,
  mode,
  ...key
}: UseLazyDecisionAnalysisOptions) => {
  const user = useMaybeAuthenticatedUser();
  const eligible =
    mode === "enabled" && user !== null && documentReady && textAllowsDerivedAi;
  const availability = useQuery({
    ...aiAvailabilityOptions({
      organizationId: user?.activeOrganizationId ?? "",
      userId: user?.id ?? "",
    }),
    enabled: eligible,
  });
  const available =
    eligible && !availability.isError && availability.data?.available === true;
  const analysis = useDecisionAnalysis({ ...key, enabled: available });
  const generate = () => {
    if (!available) {
      return;
    }
    analysis.generate();
  };
  const chatMode = (() => {
    if (available) {
      return DECISION_AI_MODE.enabled;
    }
    // Not known yet is not a refusal: a member is asked for nothing.
    return eligible && availability.isPending
      ? DECISION_AI_MODE.pending
      : DECISION_AI_MODE.gated;
  })();
  return { state: analysis.state, generate, available, chatMode };
};
