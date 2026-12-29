import { TabsFace } from "@stll/ui/control-face";
import { Skeleton } from "@stll/ui/skeleton";

import { PendingText } from "@/components/pending-text";
import { MEMORY_TABS } from "@/routes/_protected.settings/-components/account/memory/memory-tabs.logic";

export const MEMORY_TAB_CONTENT_CLASS = "flex flex-col gap-4 pt-4";
export const MemoryRowsPending = () => (
  <ul className="divide-y">
    {["first", "second", "third"].map((key) => (
      <li key={key} className="py-4">
        <Skeleton className="h-5 w-3/4" />
      </li>
    ))}
  </ul>
);
export const MemoryPanelPending = () => (
  <div className="flex flex-col gap-2">
    <TabsFace
      tabs={MEMORY_TABS.map((tab) => ({
        key: tab.key,
        label: <PendingText barClassName="w-12" id={tab.labelKey} />,
      }))}
    />
    <div className={MEMORY_TAB_CONTENT_CLASS}>
      <MemoryRowsPending />
    </div>
  </div>
);
