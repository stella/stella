import { FaceLabelPending } from "@stll/ui/control-face";

/** One suggested entry while the day's are read. */
export const TimeSuggestionRowPending = () => (
  <div
    aria-busy="true"
    aria-hidden="true"
    className="flex min-h-14 items-center gap-3 px-4 py-2.5"
  >
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <FaceLabelPending className="w-56 max-w-full" />
      <FaceLabelPending className="w-32 max-w-full" />
    </div>
    <FaceLabelPending className="w-10" />
  </div>
);
