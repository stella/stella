import { useDecisionAnalysis } from "@/features/case-law/components/case-viewer/analysis/use-decision-analysis";
import { DECISION_AI_MODE } from "@/features/case-law/components/case-viewer/decision-ai-mode";
import type { DecisionAnalysisKey } from "@/features/case-law/queries/decision-analysis";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useAIActionAvailability } from "@/lib/organization/feature-access/capability-actions";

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
  const availability = useAIActionAvailability("case-law.analysis", {
    enabled: eligible,
  });
  const available = eligible && availability === "available";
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
    return eligible && availability === "pending"
      ? DECISION_AI_MODE.pending
      : DECISION_AI_MODE.gated;
  })();
  return { state: analysis.state, generate, available, chatMode };
};
