import {
  ButtonFace,
  CheckboxFace,
  FaceLabelPending,
} from "@stll/ui/control-face";
import { cn } from "@stll/ui/utils";

import {
  entryRowClass,
  EntryRowContent,
} from "@/components/billing/entry-row.pending";
import type { EntryRowFrame } from "@/components/billing/entry-row.pending";
import { PendingText } from "@/components/pending-text";

export const TimeReviewRowSkeleton = ({ frame }: { frame: EntryRowFrame }) => (
  <li className={cn(entryRowClass(frame))}>
    <EntryRowContent
      decision={
        <ButtonFace size="sm" variant="outline">
          <PendingText barClassName="w-12" id="billing.approve" />
        </ButtonFace>
      }
      details={<FaceLabelPending className="w-40" />}
      figure={<FaceLabelPending className="w-14" />}
      figureDetail={<FaceLabelPending className="w-16" />}
      leading={<CheckboxFace />}
      title={<FaceLabelPending className="w-3/4" />}
    />
  </li>
);
