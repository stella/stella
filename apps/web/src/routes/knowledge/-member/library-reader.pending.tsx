import { Skeleton } from "@stll/ui/skeleton";

import { framePendingView } from "@/routes/-pending-view.logic";

export const LibraryReaderPending = framePendingView(() => (
  <div className="flex h-full min-h-0">
    <div className="hidden w-72 shrink-0 flex-col gap-3 border-e p-4 lg:flex">
      <Skeleton className="h-5 w-36" />
      <Skeleton className="h-4 w-52" />
      <Skeleton className="h-4 w-44" />
      <Skeleton className="h-4 w-48" />
    </div>
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-6 py-8">
      <Skeleton className="h-7 w-72" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-11/12" />
      <Skeleton className="h-4 w-4/5" />
    </div>
  </div>
));
