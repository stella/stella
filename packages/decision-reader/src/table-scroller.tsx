import { useState } from "react";
import type { ReactNode } from "react";

import type { TableCell } from "@stll/legal-ast/document-ast";
import { useObservedValue } from "@stll/ui/effects-dom";
import { ScrollArea, ScrollAreaContent } from "@stll/ui/scroll-area";

/**
 * What the scrolling box is called: the table's first words, usually its
 * headings. They tell two tables apart, and are spoken in the text's language.
 */
export const tableScrollerLabel = (
  rows: readonly (readonly Pick<TableCell, "plainText">[])[],
): string => {
  for (const row of rows) {
    const label = row
      .map(({ plainText }) => plainText.trim())
      .filter((text) => text !== "")
      .join(", ");
    if (label !== "") {
      return label;
    }
  }
  return "";
};

/**
 * In the window while the table is: a tall table's own end is out of sight.
 * The negative margin lays the bar over the space under the table.
 */
const TABLE_SCROLLBAR_CLASS = "sticky! -mt-2.5 opacity-100 print:hidden";

/**
 * The page scrolls on under a pointer that rests on the table, and whatever
 * brings a cell into view stops short of the faded edge.
 */
const TABLE_VIEWPORT_CLASS =
  "scroll-px-6 overscroll-auto focus-visible:ring-offset-0 focus-visible:ring-inset print:overflow-visible! print:mask-none";

type TableScrollerProps = { children: ReactNode; label: string };

/**
 * A court's table has the columns it has, and a narrow reader cannot always
 * hold them. It scrolls inside its own box rather than widening the page, and
 * says so: a fade alone shows nothing where the edge falls between two
 * columns, so the scroll bar stays in view while there is more. Paper is as
 * wide as it will ever be and shows neither.
 */
export const TableScroller = ({ children, label }: TableScrollerProps) => {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  // The text's own, which the document's root states once; the interface
  // around it may run the other way.
  const direction = useObservedValue<HTMLDivElement, "ltr" | "rtl">(
    viewport,
    (node, emit) => {
      emit(getComputedStyle(node).direction === "rtl" ? "rtl" : "ltr");
      return () => undefined;
    },
    [],
    "ltr",
  );
  return (
    <ScrollArea
      className="h-auto print:block"
      data-reader-table=""
      direction={direction}
      scrollFade
      scrollbarClassName={TABLE_SCROLLBAR_CLASS}
      viewportClassName={TABLE_VIEWPORT_CLASS}
      viewportLabel={label}
      viewportRef={setViewport}
    >
      {/* A late font widens the table and leaves the box as it is. */}
      <ScrollAreaContent axis="both">{children}</ScrollAreaContent>
    </ScrollArea>
  );
};
