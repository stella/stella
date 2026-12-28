import type { ReactNode } from "react";

import { TabsFace } from "@stll/ui/control-face";
import { ListDayHeading, ListItemSkeleton } from "@stll/ui/list-shell";
import { InlineSkeleton } from "@stll/ui/skeleton";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

export const InboxShell = ({ children }: { children: ReactNode }) => (
  <div className="relative flex min-h-0 flex-1">{children}</div>
);

export const InboxRowsPending = () => (
  <div data-slot="inbox-rows" aria-busy="true">
    <ListDayHeading>
      <InlineSkeleton className="w-16" />
    </ListDayHeading>
    <ul className="divide-y border-b">
      {[0, 1, 2].map((index) => (
        <ListItemSkeleton index={index} key={index} />
      ))}
    </ul>
  </div>
);

const InboxPendingView = () => (
  <InboxShell>
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <div className="px-4 pt-2" data-slot="inbox-tabs">
        <div className="py-0.5">
          <TabsFace
            tabs={[
              {
                key: "needs",
                label: (
                  <PendingText
                    id="inbox.personal.needsYou"
                    barClassName="w-16"
                  />
                ),
              },
              {
                key: "others",
                label: (
                  <PendingText
                    id="inbox.personal.withOthers"
                    barClassName="w-20"
                  />
                ),
              },
              {
                key: "done",
                label: <PendingText id="common.done" barClassName="w-10" />,
              },
            ]}
          />
        </div>
      </div>
      <InboxRowsPending />
    </div>
  </InboxShell>
);
export const InboxPending = framePendingView(InboxPendingView);
