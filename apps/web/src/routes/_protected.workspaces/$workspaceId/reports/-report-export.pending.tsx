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
  status,
  label,
}: {
  action?: ReactNode;
  children?: ReactNode;
  lead: ReactNode;
  status?: ReactNode;
  label?: ReactNode;
}) => (
  <ScrollArea axis="vertical" className="h-full">
    <section
      aria-live="polite"
      className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6 sm:px-10 sm:pt-22"
    >
      <div className="flex flex-col gap-2 wrap-anywhere">
        {status !== undefined && (
          <p className="text-muted-foreground">{status}</p>
        )}
        <Heading level={1} variant="display">
          {lead}
        </Heading>
        {children}
      </div>
      {label !== undefined ? (
        <div className="flex items-center gap-4 border-y py-5">
          <div className="flex min-w-0 flex-1 items-center gap-4 font-medium wrap-anywhere">
            {label}
          </div>
          {action}
        </div>
      ) : (
        action !== undefined && <div className="flex">{action}</div>
      )}
    </section>
  </ScrollArea>
);

export const ReportExportRecoveryPending = framePendingView(() => (
  <ReportExportRecoveryShell lead={<FaceLabelPending className="w-56" />} />
));
