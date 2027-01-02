import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";

import type { TableCell } from "@stll/legal-ast/document-ast";
import { useObservedValue } from "@stll/ui/effects-dom";
import {
  SCROLL_EDGE_FADE_CLASS,
  scrollEdgeFadeOf,
} from "@stll/ui/scroll-edge-fade";
import type { ScrollEdgeFade } from "@stll/ui/scroll-edge-fade";
import { cn } from "@stll/ui/utils";

/**
 * What the scrolling box is called: the table's first words, usually its
 * headings. They tell two tables apart, and are spoken in the text's language.
 * A table of empty cells has no words, and its box then has no name.
 */
export const tableScrollerLabel = (
  rows: readonly (readonly Pick<TableCell, "plainText">[])[],
): string | undefined => {
  for (const row of rows) {
    const label = row
      .map(({ plainText }) => plainText.trim())
      .filter((text) => text !== "")
      .join(", ");
    if (label !== "") {
      return label;
    }
  }
  return undefined;
};

/** Sizes are rounded to whole pixels: a table that fits can seem 1 px wider. */
const ROUNDING_PX = 1;

/** Only reads, so that hundreds of tables are laid out once, not one by one. */
const wideFadeOf = (box: HTMLElement): ScrollEdgeFade | null =>
  box.scrollWidth - box.clientWidth > ROUNDING_PX
    ? scrollEdgeFadeOf(box)
    : null;

type TableScrollerProps = { children: ReactNode; label: string | undefined };

/**
 * A court's table has the columns it has, and a narrow reader cannot always
 * hold them. It scrolls inside its own box rather than widening the page, and
 * says so with a bar that stays (in Firefox as the system setting has it) and
 * a fade that is there in the middle of a tall table too. Paper is as wide as
 * it will ever be and shows neither.
 *
 * The box is the browser's own and holds every table, so nothing is cut
 * before a script runs, and a table that stops fitting keeps its element: a
 * landing, Find and a selection hold on to it. The role is there from the
 * start: one that comes later makes the page's `:has()` rules restyle the
 * whole document.
 */
export const TableScroller = ({ children, label }: TableScrollerProps) => {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const wide = useObservedValue<HTMLDivElement, ScrollEdgeFade | null>(
    box,
    (node, emit) => {
      let wasWide = false;
      const measure = () => {
        const next = wideFadeOf(node);
        // Most tables fit from the start and have nothing to say.
        if (next !== null || wasWide) {
          wasWide = next !== null;
          emit(next);
        }
      };
      measure();
      // A narrower pane changes the box, a late font the table.
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      if (node.firstElementChild !== null) {
        observer.observe(node.firstElementChild);
      }
      node.addEventListener("scroll", measure, { passive: true });
      return () => {
        observer.disconnect();
        node.removeEventListener("scroll", measure);
      };
    },
    [],
    null,
  );
  const style: (CSSProperties & ScrollEdgeFade) | undefined = wide ?? undefined;
  return (
    <div
      aria-label={wide === null ? undefined : label}
      className={cn(
        // Whatever brings a cell into view stops short of the faded edge.
        "scrollbar-persistent focus-visible:ring-ring scroll-px-6 overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset print:overflow-visible",
        wide !== null && [SCROLL_EDGE_FADE_CLASS, "print:mask-none"],
      )}
      data-reader-table=""
      ref={setBox}
      role="group"
      style={style}
      tabIndex={wide === null ? undefined : 0}
    >
      {children}
    </div>
  );
};
