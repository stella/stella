import type { ReactNode } from "react";

import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import { cn } from "@stll/ui/utils";

import {
  LEGAL_READER_PAGE_TOP_CLASS_NAME,
  READER_PAGE_COLUMN_CLASS_NAME,
} from "@/components/legal-reader/legal-reader-controls.pending";
import { READER_BODY_STYLE } from "@/components/legal-reader/reader-text.pending";

export const LibraryReadingPaper = ({
  children,
  ref,
}: {
  children: ReactNode;
  ref?: React.Ref<HTMLDivElement>;
}) => (
  <div
    ref={ref}
    className={cn(
      "reader-paper min-h-full pb-28",
      READER_PAGE_COLUMN_CLASS_NAME,
      LEGAL_READER_PAGE_TOP_CLASS_NAME,
    )}
    data-slot="reader-document-column"
  >
    <div
      className={cn(
        LEGAL_TEXT_CLASS_NAME,
        "text-card-foreground mx-auto max-w-[700px] text-start sm:px-8",
      )}
      style={{
        ...READER_BODY_STYLE,
        fontSize: "calc(18px * var(--reader-text-scale, 1))",
      }}
    >
      {children}
    </div>
  </div>
);
