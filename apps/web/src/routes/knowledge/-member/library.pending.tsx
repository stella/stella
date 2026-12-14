import { Skeleton } from "@stll/ui/skeleton";

import { framePendingView } from "@/routes/-pending-view.logic";

export const LibraryPending = framePendingView(() => (
  <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-8">
    <div className="flex items-start justify-between gap-4">
      <div className="space-y-2">
        <Skeleton className="h-7 w-32" />
        <Skeleton className="h-4 w-72" />
      </div>
      <Skeleton className="h-8 w-28" />
    </div>
    <div className="flex flex-col divide-y rounded-lg border">
      {Array.from({ length: 3 }, (_, index) => (
        <div key={index} className="space-y-2 p-4">
          <Skeleton className="h-5 w-64" />
          <Skeleton className="h-4 w-48" />
        </div>
      ))}
    </div>
  </div>
));
