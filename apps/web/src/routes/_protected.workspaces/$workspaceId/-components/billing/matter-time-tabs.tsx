import { useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";

import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";

import { useMatterExpensesReviewGrant } from "./matter-expense-review-access";
import {
  MATTER_TIME_ACCESS,
  MATTER_TIME_TAB_LABELS,
  matterTimeTabs,
} from "./matter-time-tabs.logic";
import type { MatterTimeTab } from "./matter-time-tabs.logic";

/** Whether the member approves time or expenses in the matter. */
export const useApprovesInMatter = (workspaceId: string): boolean => {
  const approvesTime = usePermissions(MATTER_TIME_ACCESS.approvals);
  const approvesExpenses = useMatterExpensesReviewGrant(workspaceId) !== null;
  return approvesTime || approvesExpenses;
};

type MatterTimeTabsProps = { active: MatterTimeTab; workspaceId: string };

/**
 * The matter's time, its expenses and what waits for approval, each at its own
 * address; only those the member may open, and nothing where that is one.
 */
export const MatterTimeTabs = ({
  active,
  workspaceId,
}: MatterTimeTabsProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const tabs = matterTimeTabs({
    approvals: useApprovesInMatter(workspaceId),
    expenses: usePermissions(MATTER_TIME_ACCESS.expenses),
    personal: usePermissions(MATTER_TIME_ACCESS.personal),
  });
  const params = { workspaceId };
  const open = async (tab: MatterTimeTab) => {
    switch (tab) {
      case "personal":
        await navigate({
          to: "/workspaces/$workspaceId/timesheets",
          params,
        });
        return;
      case "expenses":
        await navigate({
          to: "/workspaces/$workspaceId/expenses",
          params,
        });
        return;
      case "approvals":
        await navigate({
          to: "/workspaces/$workspaceId/timesheets",
          params,
          search: { view: "approvals" },
        });
        return;
      default:
        tab satisfies never;
        panic("Unknown matter time tab");
    }
  };
  return (
    tabs.length > 1 && (
      <Tabs
        onValueChange={(tab: MatterTimeTab) =>
          detached(open(tab), "matter-time-tabs.open")
        }
        value={active}
      >
        <TabsList size="sm">
          {tabs.map((tab) => (
            <TabsTab key={tab} value={tab}>
              {t(MATTER_TIME_TAB_LABELS[tab])}
            </TabsTab>
          ))}
        </TabsList>
      </Tabs>
    )
  );
};
