import type { ReactNode } from "react";

import { INBOX_LIST } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ArrowLeftIcon } from "@stll/ui/icons";
import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";

import { PendingText } from "@/components/pending-text";

export const InboxTabs = ({
  view,
  needsYou,
  others,
  onSelect,
}: {
  view: InboxList;
  needsYou?: ReactNode;
  others?: ReactNode;
  onSelect?: (view: InboxList) => void;
}) =>
  view === INBOX_LIST.LATER ? (
    <div className="flex items-center gap-2 p-2">
      <Button variant="ghost" onClick={() => onSelect?.(INBOX_LIST.NEEDS_YOU)}>
        <DirectionalIcon icon={ArrowLeftIcon} />
        <PendingText id="common.back" barClassName="w-12" />
      </Button>
      <Heading level={2} variant="section">
        <PendingText id="inbox.personal.later" barClassName="w-16" />
      </Heading>
    </div>
  ) : (
    <Tabs
      value={view}
      onValueChange={(value: unknown) => {
        if (
          value === INBOX_LIST.NEEDS_YOU ||
          value === INBOX_LIST.WITH_OTHERS ||
          value === INBOX_LIST.DONE
        ) {
          onSelect?.(value);
        }
      }}
    >
      <TabsList variant="underline">
        <TabsTab disabled={!onSelect} value={INBOX_LIST.NEEDS_YOU}>
          <PendingText id="inbox.personal.needsYou" barClassName="w-16" />
          {needsYou}
        </TabsTab>
        <TabsTab disabled={!onSelect} value={INBOX_LIST.WITH_OTHERS}>
          <PendingText id="inbox.personal.withOthers" barClassName="w-20" />
          {others}
        </TabsTab>
        <TabsTab disabled={!onSelect} value={INBOX_LIST.DONE}>
          <PendingText id="common.done" barClassName="w-10" />
        </TabsTab>
      </TabsList>
    </Tabs>
  );
