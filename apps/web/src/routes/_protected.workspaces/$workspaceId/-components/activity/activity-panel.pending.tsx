import { Heading } from "@stll/ui/heading";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";

/** As tall with its controls as without them, so nothing below moves. */
export const ACTIVITY_HEADING_ROW_CLASS =
  "mb-2.5 flex min-h-7 flex-wrap items-center justify-between gap-2 ps-1 pointer-coarse:min-h-11";

export const ACTIVITY_SURFACE_CLASS =
  "bg-background ring-border overflow-hidden rounded-xl shadow-xs/5 ring-1";

/** A row: when, then what happened. */
export const ACTIVITY_ROW_CLASS =
  "grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 px-4";

const ACTIVITY_ROWS_PENDING = [
  { key: "a", width: "w-24" },
  { key: "b", width: "w-32" },
  { key: "c", width: "w-28" },
] as const;

export const ActivityTimelineSkeleton = () => (
  <div aria-hidden="true" className={ACTIVITY_SURFACE_CLASS}>
    <div className="py-2">
      {ACTIVITY_ROWS_PENDING.map(({ key, width }) => (
        <div className={cn(ACTIVITY_ROW_CLASS, "min-h-14 py-2.5")} key={key}>
          <Skeleton className="mt-1 h-2 w-12" />
          <div>
            <Skeleton className="h-3 w-40" />
            <Skeleton className={cn("mt-3 h-3", width)} />
          </div>
        </div>
      ))}
    </div>
  </div>
);

/** The matter's activity before its data, under the heading it keeps. */
export const ActivityPanelPending = () => (
  <section>
    <div className={ACTIVITY_HEADING_ROW_CLASS}>
      <Heading level={2} variant="label">
        <PendingText id="workspaces.overview.activity.title" />
      </Heading>
    </div>
    <ActivityTimelineSkeleton />
  </section>
);
