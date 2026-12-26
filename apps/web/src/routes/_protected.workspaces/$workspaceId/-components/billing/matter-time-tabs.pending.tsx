import { TabsFace } from "@stll/ui/control-face";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";

import {
  MATTER_TIME_ACCESS,
  MATTER_TIME_TAB_LABELS,
  matterTimeTabs,
} from "./matter-time-tabs.logic";
import type { MatterTimeTab } from "./matter-time-tabs.logic";

/** The tabs the member's role gets, before their other access is read. */
export const MatterTimeTabsFace = ({ active }: { active: MatterTimeTab }) => {
  const queryClient = usePendingCache();
  const grants = (tab: MatterTimeTab) =>
    tab === active ||
    (queryClient !== null &&
      cachedRoleGrants(queryClient, MATTER_TIME_ACCESS[tab]));
  const tabs = matterTimeTabs({
    approvals: grants("approvals"),
    expenses: grants("expenses"),
    personal: grants("personal"),
  });
  return (
    tabs.length > 1 && (
      <TabsFace
        activeIndex={tabs.indexOf(active)}
        size="sm"
        tabs={tabs.map((tab) => ({
          key: tab,
          label: <PendingText id={MATTER_TIME_TAB_LABELS[tab]} />,
        }))}
      />
    )
  );
};
