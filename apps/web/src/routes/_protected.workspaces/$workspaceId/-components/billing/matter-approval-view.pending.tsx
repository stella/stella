import type { ReactNode } from "react";

import { Heading } from "@stll/ui/heading";

import { EntryRows } from "@/components/billing/entry-row.pending";
import { PendingText } from "@/components/pending-text";
import { TimeReviewRowSkeleton } from "@/features/time-review/time-review-row.pending";

import { BillingLeadPending, BillingSection } from "./billing-page.pending";

/** Parts the approved work, which may still be returned, from what waits. */
export const ApprovedBand = ({ children }: { children: ReactNode }) => (
  <div className="bg-muted-subtle border-y px-4 py-2 first:border-t-0">
    <Heading level={4} tone="muted" variant="note">
      {children}
    </Heading>
  </div>
);

export const MatterApprovalSkeleton = () => (
  <div aria-hidden="true" className="flex flex-col gap-6">
    <BillingLeadPending detail={false} />
    <BillingSection title={<PendingText id="billing.approval.timeEntries" />}>
      <EntryRows>
        <TimeReviewRowSkeleton frame="plain" />
        <TimeReviewRowSkeleton frame="plain" />
        <TimeReviewRowSkeleton frame="plain" />
      </EntryRows>
    </BillingSection>
  </div>
);
