import { DesktopAIActionsCard } from "./desktop-ai-actions-card";
import {
  LocalRunApprovalCeilingCard,
  useLocalRunApprovalCeiling,
} from "./local-run-approval-ceiling-card";
import { WhereAIRunsFrame } from "./where-ai-runs-section.pending";

/** Whether AI runs on members' computers, and what chat may do there. */
export const WhereAIRunsSection = () => {
  const ceiling = useLocalRunApprovalCeiling();
  return (
    <WhereAIRunsFrame>
      <DesktopAIActionsCard />
      {ceiling.status === "offered" && (
        <LocalRunApprovalCeilingCard
          reread={ceiling.reread}
          selected={ceiling.selected}
        />
      )}
    </WhereAIRunsFrame>
  );
};
