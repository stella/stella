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

import { HELD_FADE_PX, heldColumnsOf, NONE_HELD } from "./table-sideways";
import type { HeldColumns } from "./table-sideways";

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

type WideTable = HeldColumns &
  ScrollEdgeFade & {
    /**
     * How far other columns have gone under the held ones, up to the width of
     * the fade. Every cell inherits it, so a value that went on changing would
     * restyle the whole table on each frame of a scroll.
     */
    scrolled: number;
  };

type HeldStyle = {
  "--reader-held-start"?: string;
  "--reader-scrolled"?: string;
};

const isWide = (box: HTMLElement) =>
  box.scrollWidth - box.clientWidth > ROUNDING_PX;

const wideTableOf = (box: HTMLElement, columns: HeldColumns): WideTable => {
  const fade = scrollEdgeFadeOf(box);
  if (columns.held === "none") {
    return { ...fade, ...columns, scrolled: 0 };
  }
  const startFade =
    getComputedStyle(box).direction === "rtl"
      ? "--scroll-fade-right"
      : "--scroll-fade-left";
  return {
    ...fade,
    // The box's own fade would cover the held columns; theirs is beside them.
    [startFade]: "0px",
    ...columns,
    scrolled: Math.min(Math.abs(box.scrollLeft), HELD_FADE_PX),
  };
};

const isSameTable = (first: WideTable, second: WideTable): boolean =>
  first.held === second.held &&
  first.heldWidth === second.heldWidth &&
  first.scrolled === second.scrolled &&
  first.secondStart === second.secondStart &&
  first["--scroll-fade-left"] === second["--scroll-fade-left"] &&
  first["--scroll-fade-right"] === second["--scroll-fade-right"];

const FULL_ROW_CELL_SELECTOR = "[data-reader-full-row] > *";

/** A row of one cell fades where the box begins, and alone needs to know how
 *  far that is. */
const placeFullRowFades = (box: HTMLElement) => {
  const distance = `${Math.abs(box.scrollLeft)}px`;
  for (const cell of box.querySelectorAll<HTMLElement>(
    FULL_ROW_CELL_SELECTOR,
  )) {
    cell.style.setProperty("--reader-row-scrolled", distance);
  }
};

const styleOf = ({
  held,
  heldWidth,
  scrolled,
  secondStart,
  ...fade
}: WideTable): CSSProperties & HeldStyle & ScrollEdgeFade =>
  held === "none"
    ? fade
    : {
        ...fade,
        "--reader-held-start": `${secondStart}px`,
        "--reader-scrolled": `${scrolled}px`,
        // Whatever brings a cell into view stops short of the held columns
        // and the fade beside them.
        scrollPaddingInlineStart: `calc(${heldWidth}px + 2rem)`,
      };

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
  const wide = useObservedValue<HTMLDivElement, WideTable | null>(
    box,
    (node, emit) => {
      let isShown = false;
      let columns = NONE_HELD;
      let shown: WideTable | null = null;
      const show = () => {
        if (!isShown) {
          return;
        }
        if (columns.held !== "none") {
          placeFullRowFades(node);
        }
        const next = wideTableOf(node, columns);
        if (shown === null || !isSameTable(shown, next)) {
          shown = next;
          emit(next);
        }
      };
      // Only reads, so that hundreds of tables are laid out once, not one by
      // one, and not again while one scrolls.
      const measure = () => {
        const wasShown = isShown;
        isShown = isWide(node);
        columns = isShown ? heldColumnsOf(node) : NONE_HELD;
        show();
        // Most tables fit from the start and have nothing to say.
        if (wasShown && !isShown) {
          shown = null;
          emit(null);
        }
      };
      measure();
      // A narrower pane changes the box, a late font the table.
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      if (node.firstElementChild !== null) {
        observer.observe(node.firstElementChild);
      }
      node.addEventListener("scroll", show, { passive: true });
      return () => {
        observer.disconnect();
        node.removeEventListener("scroll", show);
      };
    },
    [],
    null,
  );
  return (
    <div
      aria-label={wide === null ? undefined : label}
      className={cn(
        // Whatever brings a cell into view stops short of the faded edge.
        "scrollbar-persistent focus-visible:ring-ring scroll-px-6 overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset print:overflow-visible",
        wide !== null && [SCROLL_EDGE_FADE_CLASS, "print:mask-none"],
      )}
      data-reader-held={
        wide === null || wide.held === "none" ? undefined : wide.held
      }
      data-reader-scrolled={
        wide !== null && wide.scrolled >= 1 ? "" : undefined
      }
      data-reader-table=""
      ref={setBox}
      role="group"
      style={wide === null ? undefined : styleOf(wide)}
      tabIndex={wide === null ? undefined : 0}
    >
      {children}
    </div>
  );
};
