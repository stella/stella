import { DesktopAIActionsCard } from "./desktop-ai-actions-card";
import {
  LocalRunApprovalCeilingCard,
  useLocalRunApprovalCeiling,
} from "./local-run-approval-ceiling-card";

/** Whether AI runs on members' computers, and what chat may do there: rows of
 *  the page's "How AI works". */
export const WhereAIRunsRows = () => {
  const ceiling = useLocalRunApprovalCeiling();
  return (
    <DesktopAIActionsCard>
      {ceiling.status === "offered" && (
        <LocalRunApprovalCeilingCard
          reread={ceiling.reread}
          selected={ceiling.selected}
        />
      )}
    </DesktopAIActionsCard>
  );
};
