import { useTranslations } from "use-intl";

import { SettingsDetails } from "@/routes/_protected.settings/-components/settings-fold";

import { DesktopAIActionsCard } from "./desktop-ai-actions-card";
import {
  LocalRunApprovalCeilingCard,
  useLocalRunApprovalCeiling,
} from "./local-run-approval-ceiling-card";
import { WhereAIRunsFrame } from "./where-ai-runs-section.pending";

/** Whether AI runs on members' computers, and what chat may do there. */
export const WhereAIRunsSection = () => {
  const t = useTranslations("settings.organization");
  const ceiling = useLocalRunApprovalCeiling();
  return (
    <WhereAIRunsFrame
      details={
        <SettingsDetails
          details={[
            {
              text: t("desktopAIActions.description"),
              title: t("desktopAIActions.title"),
            },
            ...(ceiling.status === "offered"
              ? [
                  {
                    text: t("localRuns.description"),
                    title: t("localRuns.title"),
                  },
                ]
              : []),
          ]}
        />
      }
    >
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
