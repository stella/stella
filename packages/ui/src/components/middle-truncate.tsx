"use client";

import { cn } from "../lib/utils";
import {
  endDirectionOf,
  graphemesOf,
  splitForMiddleTruncate,
} from "./middle-truncate.logic";

type MiddleTruncateProps = {
  value: string;
  className?: string;
};

/**
 * One line of text that, when it does not fit, gives up its middle and keeps
 * its end: `Smlouva o dílo – revize…klienta.docx`. For names whose end tells
 * them apart (file names, versions, case numbers), where a trailing ellipsis
 * would cut exactly that part. With no room for the whole tail either, the
 * tail gives up its start, after the ellipsis: `…enta.docx`.
 *
 * The cut part clips at a whole character and the ellipsis sits flush against
 * the text instead of after a gap or half a glyph. The ellipsis is generated
 * content with empty alternative text: the element's text and accessible name
 * stay the full value.
 */
export const MiddleTruncate = ({ value, className }: MiddleTruncateProps) => {
  // A value that stays in one piece is all tail: its end still wins.
  const { head, tail } = splitForMiddleTruncate(value) ?? {
    head: "",
    tail: value,
  };
  return (
    <span
      className={cn(
        "inline-flex max-w-full min-w-0 items-baseline overflow-hidden whitespace-pre [unicode-bidi:isolate]",
        className,
      )}
      data-slot="middle-truncate"
      dir="auto"
      title={value}
    >
      <span
        className="peer min-w-0 overflow-hidden"
        // Either part can change the available head width.
        key={value}
        ref={fitWhileMounted}
      >
        {head}
      </span>
      {/* Never wider than the root, so its ellipsis stays in view and only
          the text after it is cut, at its start. */}
      <span className="flex max-w-full shrink-0 peer-data-overflow:before:shrink-0 peer-data-overflow:before:content-['…'_/_'']">
        <span className="flex min-w-0 justify-end overflow-hidden">
          <span className="shrink-0">{tail}</span>
        </span>
      </span>
    </span>
  );
};

// Observes the root, not the head: showing the ellipsis resizes the head, and
// an observer that resizes its own target re-notifies within the frame and
// reports a ResizeObserver loop. The root keeps its width while the head and
// tail trade space inside it.
//
// React calls a ref with null only where attaching it left no cleanup, so
// every way out of an attached one returns its cleanup.
function fitWhileMounted(head: HTMLSpanElement | null) {
  if (head === null) {
    return undefined;
  }
  fit(head);
  const root = head.parentElement;
  if (root === null) {
    return () => undefined;
  }
  let frame: number | undefined;
  const scheduleFit = () => {
    if (frame !== undefined) {
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = undefined;
      fit(head);
    });
  };
  // The ellipsis can change intrinsic size; write after observer delivery.
  const observer = new ResizeObserver(scheduleFit);
  observer.observe(root);
  // A document without a font engine, such as a test DOM, loads no font.
  const fonts = "fonts" in document ? document.fonts : undefined;
  fonts?.addEventListener("loadingdone", scheduleFit);
  return () => {
    observer.disconnect();
    fonts?.removeEventListener("loadingdone", scheduleFit);
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    }
  };
}

/** Layout rounds text widths; a smaller overflow cuts nothing. */
const OVERFLOW_TOLERANCE_PX = 1;

const widthOf = (box: Element | Range) => box.getBoundingClientRect().width;

/**
 * Shows the ellipsis when the value does not fit, and moves the cut to a whole
 * grapheme: at the end of the head, or, when even the tail has no room, at the
 * start of the tail. Clipping and translating do not change layout, so the
 * observed size stays the width the parts are given.
 */
function fit(head: HTMLElement) {
  const tail = head.nextElementSibling;
  const tailClip = tail?.firstElementChild;
  const tailText = tailClip?.firstElementChild;
  if (
    !(tail instanceof HTMLElement) ||
    !(tailClip instanceof HTMLElement) ||
    !(tailText instanceof HTMLElement)
  ) {
    return;
  }
  // Measure without the ellipsis: it takes width from the text while shown,
  // so a stale one would keep the text cut after it fits again.
  delete head.dataset["overflow"];
  head.style.clipPath = "";
  tail.style.translate = "";
  tail.removeAttribute("dir");
  tailText.style.unicodeBidi = "";
  tailText.style.translate = "";
  const tailOverflows = () =>
    widthOf(tailText) - widthOf(tailClip) >= OVERFLOW_TOLERANCE_PX;
  if (head.scrollWidth <= head.clientWidth && !tailOverflows()) {
    return;
  }
  head.dataset["overflow"] = "";
  if (tailOverflows()) {
    fitTail({ tail, tailClip, tailText });
  } else {
    fitHead(head, tail);
  }
}

/** Cuts the head after its last whole grapheme, the tail flush behind it. */
function fitHead(head: HTMLElement, tail: HTMLElement) {
  const text = head.firstChild;
  if (!(text instanceof Text)) {
    return;
  }
  const rtl = getComputedStyle(head).direction === "rtl";
  const box = head.getBoundingClientRect();
  const range = document.createRange();
  const shown = widestThatFits({
    graphemes: graphemesOf(text.data),
    available: box.width,
    // From the inline-start edge, so the cut is right in either direction.
    widthOfLength: (length) => {
      range.setStart(text, 0);
      range.setEnd(text, length);
      const rect = range.getBoundingClientRect();
      return rtl ? box.right - rect.left : rect.right - box.left;
    },
  });
  const slack = box.width - shown;
  if (slack <= 0) {
    return;
  }
  head.style.clipPath = rtl
    ? `inset(-0.25em 0 -0.25em ${String(slack)}px)`
    : `inset(-0.25em ${String(slack)}px -0.25em 0)`;
  tail.style.translate = `${String(rtl ? slack : -slack)}px 0`;
}

type TailParts = {
  tail: HTMLElement;
  tailClip: HTMLElement;
  tailText: HTMLElement;
};

/**
 * Cuts the tail before its first whole grapheme that fits. The tail now fills
 * the root alone, so it takes the direction its end reads in: a Latin extension
 * after an Arabic name keeps its end, not its start. The clip and the ellipsis
 * slide over the slack while the text stays at the end.
 */
function fitTail({ tail, tailClip, tailText }: TailParts) {
  const text = tailText.firstChild;
  if (!(text instanceof Text)) {
    return;
  }
  const available = widthOf(tailClip);
  // Walk whole graphemes from the end, including on older WebViews.
  const parts = graphemesOf(text.data);
  const graphemes = parts.map(
    (_, index) => parts[parts.length - 1 - index] ?? "",
  );
  const range = document.createRange();
  const shownIn = (direction: "ltr" | "rtl") => {
    tail.dir = direction;
    const box = tailText.getBoundingClientRect();
    return widestThatFits({
      graphemes,
      available,
      widthOfLength: (length) => {
        range.setStart(text, text.length - length);
        range.setEnd(text, text.length);
        const rect = range.getBoundingClientRect();
        return direction === "rtl"
          ? rect.right - box.left
          : box.right - rect.left;
      },
    });
  };
  let shown = shownIn(endDirectionOf(text.data));
  if (shown === 0) {
    // Not even the last run fits, and a number after a right-to-left word reads
    // against the word: only digits are left in view, so lay them out as such.
    tailText.style.unicodeBidi = "bidi-override";
    shown = shownIn("ltr");
  }
  const slack = available - shown;
  // With no room for one grapheme, part of the last one says more than none.
  if (slack <= 0 || shown === 0) {
    return;
  }
  const rtl = tail.dir === "rtl";
  tail.style.translate = `${String(rtl ? -slack : slack)}px 0`;
  tailText.style.translate = `${String(rtl ? slack : -slack)}px 0`;
}

type WidestThatFitsOptions = {
  /** In the order they are added, from the edge that stays. */
  graphemes: readonly string[];
  available: number;
  /** The width of the first `length` code units in that order. */
  widthOfLength: (length: number) => number;
};

/** The width of the longest run of whole graphemes within `available`. */
function widestThatFits({
  graphemes,
  available,
  widthOfLength,
}: WidestThatFitsOptions): number {
  // Code-unit length up to and including each grapheme.
  const lengths: number[] = [];
  let length = 0;
  for (const grapheme of graphemes) {
    length += grapheme.length;
    lengths.push(length);
  }
  let shown = 0;
  let fits = 0;
  let over = lengths.length + 1;
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    const width = widthOfLength(lengths[middle - 1] ?? 0);
    if (width <= available) {
      fits = middle;
      shown = width;
    } else {
      over = middle;
    }
  }
  return shown;
}
