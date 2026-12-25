import { FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";

import { OverviewFactsPending } from "@/components/overview-facts.pending";

/** The overview's page: its own scroll column, sized to the view's body. */
export const OVERVIEW_VIEW_CLASS =
  "@container flex flex-1 flex-col gap-8 overflow-y-auto px-4 py-6 tabular-nums sm:px-8 sm:py-8";

/**
 * The overview before its data: the line of facts and the agenda's leading
 * line. What stands below depends on reads still in flight, so it joins once
 * they load and nothing above it moves.
 */
export const OverviewViewPending = () => (
  <div aria-hidden="true" className={OVERVIEW_VIEW_CLASS}>
    <OverviewFactsPending />
    <div>
      <div className="mb-2 flex h-7 items-center">
        <Heading level={2} variant="label">
          <FaceLabelPending className="w-28" />
        </Heading>
      </div>
      <Heading level={3} variant="title">
        <FaceLabelPending className="w-64" />
      </Heading>
    </div>
  </div>
);
