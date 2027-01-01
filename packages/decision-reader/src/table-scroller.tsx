import { useRef, useState } from "react";
import type { CSSProperties, PointerEvent, ReactNode } from "react";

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

/** What of a table is out of its box, and how much its box shows, in pixels. */
type Overflow = { left: number; right: number; view: number };

/** Only reads, so that hundreds of tables are laid out once, not one by one. */
const overflowOf = (box: HTMLElement): Overflow | null => {
  const { clientWidth: view, scrollLeft, scrollWidth } = box;
  const hidden = scrollWidth - view;
  if (hidden <= 0) {
    return null;
  }
  // A right-to-left box runs from 0 at its right edge down to -hidden.
  const left =
    getComputedStyle(box).direction === "rtl"
      ? hidden + scrollLeft
      : scrollLeft;
  return { left, right: hidden - left, view };
};

/** Above the width of the fade, which takes the smaller of the two. */
const MAX_FADE_PX = 64;

type FadeStyle = CSSProperties & {
  "--scroll-fade-left": string;
  "--scroll-fade-right": string;
};

const fadeStyleOf = ({ left, right }: Overflow): FadeStyle => ({
  "--scroll-fade-left": `${String(Math.min(left, MAX_FADE_PX))}px`,
  "--scroll-fade-right": `${String(Math.min(right, MAX_FADE_PX))}px`,
});

const MIN_THUMB_PX = 16;

/** Where the thumb stands and how long it is, as shares of the bar. */
const thumbOf = ({ left, right, view }: Overflow) => {
  const length = Math.max(view / (left + view + right), MIN_THUMB_PX / view);
  return { length, start: (left / (left + right)) * (1 - length) };
};

type TableScrollBarProps = {
  box: HTMLElement | null;
  overflow: Overflow | null;
};

/**
 * For the pointer and the eye; the keyboard and a screen reader use the box.
 * In the window while the table is: a tall table's own end is out of sight.
 * The negative margin lays the bar over the space under the table.
 */
const TableScrollBar = ({ box, overflow }: TableScrollBarProps) => {
  const heldAt = useRef(0);
  const thumb = overflow === null ? null : thumbOf(overflow);
  const scrollBy = (bar: HTMLElement, pixels: number) => {
    if (box === null || overflow === null || thumb === null) {
      return;
    }
    const travel = bar.clientWidth * (1 - thumb.length);
    box.scrollBy({
      behavior: "instant",
      left: (pixels / travel) * (overflow.left + overflow.right),
    });
  };
  return (
    <div
      aria-hidden
      className={cn(
        "sticky bottom-0 m-1 -mt-2.5 h-1.5 touch-none print:hidden",
        thumb === null && "hidden",
      )}
      data-orientation="horizontal"
      data-slot="scroll-area-scrollbar"
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || thumb === null) {
          return;
        }
        event.preventDefault();
        const bar = event.currentTarget;
        bar.setPointerCapture(event.pointerId);
        heldAt.current = event.clientX;
        if (event.target === bar) {
          const middle =
            bar.getBoundingClientRect().left +
            (thumb.start + thumb.length / 2) * bar.clientWidth;
          scrollBy(bar, event.clientX - middle);
        }
      }}
      onPointerMove={(event: PointerEvent<HTMLDivElement>) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          scrollBy(event.currentTarget, event.clientX - heldAt.current);
          heldAt.current = event.clientX;
        }
      }}
    >
      <div
        className="bg-foreground/20 absolute inset-y-0 rounded-full"
        data-slot="scroll-area-thumb"
        style={
          thumb === null
            ? undefined
            : {
                left: `${String(thumb.start * 100)}%`,
                width: `${String(thumb.length * 100)}%`,
              }
        }
      />
    </div>
  );
};

type TableScrollerProps = { children: ReactNode; label: string };

/**
 * A court's table has the columns it has, and a narrow reader cannot always
 * hold them. It scrolls inside its own box rather than widening the page, and
 * says so: a fade alone shows nothing where the edge falls between two
 * columns, so the scroll bar stays in view while there is more. Paper is as
 * wide as it will ever be and shows neither.
 *
 * The box is the browser's own and holds every table, so nothing is cut
 * before a script runs, and a table that stops fitting keeps its element: a
 * landing, Find and a selection hold on to it. The bar and the role are there
 * from the start and only classes change: an element or a role that comes
 * later makes the page's `:has()` rules restyle the whole document.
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
        if (next !== null || known !== null) {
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
    <div className="flow-root print:block" data-reader-table="">
      <div
        aria-label={overflow === null ? undefined : label}
        className={cn(
          // Whatever brings a cell into view stops short of the faded edge.
          "focus-visible:ring-ring scroll-px-6 scrollbar-none overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset print:overflow-visible",
          overflow !== null && [SCROLL_EDGE_FADE_CLASS, "print:mask-none"],
        )}
        data-slot="scroll-area-viewport"
        ref={setBox}
        role="group"
        style={overflow === null ? undefined : fadeStyleOf(overflow)}
        tabIndex={overflow === null ? undefined : 0}
      >
        {children}
      </div>
      <TableScrollBar box={box} overflow={overflow} />
    </div>
  );
};
