import { FaceLabelPending } from "@stll/ui/control-face";

/** The line of facts, loaded or not. */
export const OVERVIEW_FACTS_CLASS =
  "text-muted-foreground flex min-h-5 flex-wrap gap-x-5 gap-y-1 text-sm tabular-nums";

export const OverviewFactsPending = () => (
  <div className={OVERVIEW_FACTS_CLASS}>
    <FaceLabelPending className="w-24" />
    <FaceLabelPending className="w-28" />
  </div>
);
