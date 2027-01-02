import type { ReactElement } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { cn } from "@stll/ui/utils";

const TITLE_WIDTHS = ["w-48", "w-40", "w-56", "w-36", "w-44"];

/** A placeholder row's title: a bar on the `text-sm` title's line. */
export const RowTitlePending = ({ index }: { index: number }) => (
  <span className="text-sm">
    <FaceLabelPending
      className={cn(TITLE_WIDTHS[index % TITLE_WIDTHS.length])}
    />
  </span>
);

/** `count` placeholder rows, each drawn by `row` (with its index). */
export const KnowledgeRowsPending = ({
  count,
  row,
}: {
  count: number;
  row: (index: number) => ReactElement;
}) => (
  <ul
    aria-hidden="true"
    className="divide-y"
    data-slot="knowledge-rows-pending"
  >
    {Array.from({ length: count }, (_, index) => row(index))}
  </ul>
);
