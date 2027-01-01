import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";

import type { TableCell } from "@stll/legal-ast/document-ast";
import { useObservedValue } from "@stll/ui/effects-dom";
import { SCROLL_EDGE_FADE_CLASS } from "@stll/ui/scroll-edge-fade";
import { cn } from "@stll/ui/utils";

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

/** Above the width of the fade, which takes the smaller of the two. */
const MAX_FADE_PX = 64;

/**
 * How much of a table is out of its box on each side, as far as the fade
 * needs to know: scrolling through the middle changes nothing.
 */
type Overflow = { left: number; right: number };

/** Only reads, so that hundreds of tables are laid out once, not one by one. */
const overflowOf = (box: HTMLElement): Overflow | null => {
  const hidden = box.scrollWidth - box.clientWidth;
  if (hidden <= 0) {
    return null;
  }
  // A right-to-left box runs from 0 at its right edge down to -hidden.
  const left =
    getComputedStyle(box).direction === "rtl"
      ? hidden + box.scrollLeft
      : box.scrollLeft;
  return {
    left: Math.min(left, MAX_FADE_PX),
    right: Math.min(hidden - left, MAX_FADE_PX),
  };
};

type FadeStyle = CSSProperties & {
  "--scroll-fade-left": string;
  "--scroll-fade-right": string;
};

const fadeStyleOf = ({ left, right }: Overflow): FadeStyle => ({
  "--scroll-fade-left": `${String(left)}px`,
  "--scroll-fade-right": `${String(right)}px`,
});

type TableScrollerProps = { children: ReactNode; label: string };

/**
 * A court's table has the columns it has, and a narrow reader cannot always
 * hold them. It scrolls inside its own box rather than widening the page, and
 * says so with a bar that stays and a fade that is there in the middle of a
 * tall table too. Paper is as wide as it will ever be and shows neither.
 *
 * The box is the browser's own and holds every table, so nothing is cut
 * before a script runs, and a table that stops fitting keeps its element: a
 * landing, Find and a selection hold on to it. The role is there from the
 * start: one that comes later makes the page's `:has()` rules restyle the
 * whole document.
 */
export const TableScroller = ({ children, label }: TableScrollerProps) => {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const overflow = useObservedValue<HTMLDivElement, Overflow | null>(
    box,
    (node, emit) => {
      let known: Overflow | null = null;
      const measure = () => {
        const next = overflowOf(node);
        // Most tables fit from the start and have nothing to say.
        if (next?.left !== known?.left || next?.right !== known?.right) {
          known = next;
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
  return (
    <div
      aria-label={overflow === null ? undefined : label}
      className={cn(
        // Whatever brings a cell into view stops short of the faded edge.
        "scrollbar-persistent focus-visible:ring-ring scroll-px-6 overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset print:overflow-visible",
        overflow !== null && [SCROLL_EDGE_FADE_CLASS, "print:mask-none"],
      )}
      data-reader-table=""
      ref={setBox}
      role="group"
      style={overflow === null ? undefined : fadeStyleOf(overflow)}
      tabIndex={overflow === null ? undefined : 0}
    >
      {children}
    </div>
  );
};
