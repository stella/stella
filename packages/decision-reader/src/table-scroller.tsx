import { useState } from "react";
import type { ReactNode } from "react";

import type { TableCell } from "@stll/legal-ast/document-ast";
import { useObservedValue } from "@stll/ui/effects-dom";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  SCROLL_EDGE_FADE_CLASS,
  writeScrollEdgeFade,
} from "@stll/ui/scroll-edge-fade";
import { cn } from "@stll/ui/utils";

type TableScroll = "fits" | "ltr" | "rtl";

/**
 * What the scrolling box is called: the table's first words, usually its
 * headings. They tell two tables apart, and are spoken in the text's language.
 */
export const tableScrollerLabel = (
  rows: readonly (readonly Pick<TableCell, "plainText">[])[],
): string =>
  rows
    .map((row) =>
      row
        .map(({ plainText }) => plainText.trim())
        .filter((text) => text !== "")
        .join(", "),
    )
    .find((text) => text !== "") ?? "";

/**
 * In the window while the table is: a tall table's own end is out of sight.
 * The negative margin lays the bar over the space under the table.
 */
const TABLE_SCROLLBAR_CLASS = "sticky! -mt-2.5 opacity-100 print:hidden";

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
  const scroll = useObservedValue<HTMLDivElement, TableScroll>(
    viewport,
    (node, emit) => {
      const measure = () => {
        writeScrollEdgeFade(node);
        if (node.scrollWidth - node.clientWidth <= 1) {
          emit("fits");
          return;
        }
        emit(getComputedStyle(node).direction === "rtl" ? "rtl" : "ltr");
      };
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      // A late font widens the table and leaves the box as it is.
      if (node.firstElementChild) {
        observer.observe(node.firstElementChild);
      }
      node.addEventListener("scroll", measure, { passive: true });
      measure();
      return () => {
        observer.disconnect();
        node.removeEventListener("scroll", measure);
      };
    },
    [],
    "fits",
  );
  const scrolls = scroll !== "fits";

  return (
    <ScrollArea
      className="h-auto"
      data-reader-table=""
      direction={scrolls ? scroll : undefined}
      scrollbarClassName={TABLE_SCROLLBAR_CLASS}
      viewportProps={{
        "aria-label": scrolls ? label : undefined,
        className: cn(
          SCROLL_EDGE_FADE_CLASS,
          // The page scrolls on under a pointer that rests on the table.
          "overscroll-auto focus-visible:ring-offset-0 focus-visible:ring-inset print:overflow-visible! print:mask-none",
        ),
        role: scrolls ? "group" : undefined,
      }}
      viewportRef={setViewport}
    >
      {children}
    </ScrollArea>
  );
};
