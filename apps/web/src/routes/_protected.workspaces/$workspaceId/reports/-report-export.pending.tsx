import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";

import { framePendingView } from "@/routes/-pending-view.logic";

/** How the report stands, what that means, and the one thing to do next. */
export const ReportExportRecoveryShell = ({
  action,
  children,
  lead,
}: {
  action?: ReactNode;
  children?: ReactNode;
  lead: ReactNode;
}) => (
  <ScrollArea axis="vertical" className="h-full">
    <section
      aria-live="polite"
      className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-8"
    >
      <div className="flex flex-col gap-1">
        <Heading level={1} variant="title">
          {lead}
        </Heading>
        {children}
      </div>
      {action !== undefined && <div className="flex">{action}</div>}
    </section>
  </ScrollArea>
);

export const ReportExportRecoveryPending = framePendingView(() => (
  <ReportExportRecoveryShell lead={<FaceLabelPending className="w-56" />} />
));
