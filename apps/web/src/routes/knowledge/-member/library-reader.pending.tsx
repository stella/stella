import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import {
  LEGAL_READER_LAYOUT_CLASS_NAME,
  LegalReaderControlsPending,
  ReaderScrollViewport,
} from "@/components/legal-reader/legal-reader-controls.pending";
import { ReaderParagraphsPending } from "@/components/legal-reader/reader-text.pending";
import { LibraryReadingPaper } from "@/features/library/components/library-reading-paper.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

export const LibraryReaderPending = framePendingView(() => (
  <div className="@container flex h-full min-h-0 flex-col">
    <div className="flex h-10 shrink-0 items-center border-b px-4">
      <Skeleton className="h-4 w-36" />
    </div>
    <div className="flex min-h-0 flex-1">
      <div className="hidden w-64 shrink-0 flex-col gap-3 border-e p-4 @min-[64rem]:flex">
        <Skeleton className="h-5 w-36" />
        <Skeleton className="h-4 w-52" />
        <Skeleton className="h-4 w-44" />
        <Skeleton className="h-4 w-48" />
      </div>
      <div className={cn("min-w-0 flex-1", LEGAL_READER_LAYOUT_CLASS_NAME)}>
        <LegalReaderControlsPending />
        <ReaderScrollViewport>
          <LibraryReadingPaper>
            <ReaderParagraphsPending />
          </LibraryReadingPaper>
        </ReaderScrollViewport>
      </div>
    </div>
  </div>
));
