import { useRef, useState } from "react";
import type { MouseEvent } from "react";

import {
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";
import { ScrollArea, ScrollAreaContent } from "@stll/ui/scroll-area";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

/** Tolerance in CSS pixels for treating the viewport as resting at the bottom. */
const BOTTOM_THRESHOLD_PX = 2;

type DictationPreviewTextProps = {
  text: string;
  className?: string;
  /** Shrink the box width to the widest wrapped line while it fits without scrolling. */
  fitWidth?: boolean;
  onOverflowChange?: (overflowing: boolean) => void;
};

// A constrained fit-content box retains the entire available width after
// wrapping. Measure the actual wrapped line widths so short transcripts stay snug.
const measureLines = (paragraph: HTMLParagraphElement) => {
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  let width = 0;
  for (const rect of range.getClientRects()) {
    width = Math.max(width, rect.width);
  }
  return Math.ceil(width);
};

const preventFocus = (event: MouseEvent) => {
  event.preventDefault();
};

const isAtBottom = (viewport: HTMLDivElement) =>
  viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <=
  BOTTOM_THRESHOLD_PX;

/** Scrollable transcript text shared by the floating pill and the status-icon card. */
export const DictationPreviewText = ({
  text,
  className,
  fitWidth = false,
  onOverflowChange,
}: DictationPreviewTextProps) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const paragraphRef = useRef<HTMLParagraphElement>(null);
  const pinnedRef = useRef(true);
  const lastProgrammaticTopRef = useRef<number | null>(null);
  const overflowingRef = useRef<boolean | null>(null);
  const [overflowing, setOverflowing] = useState(false);

  const reportOverflow = useLatestCallback((next: boolean) => {
    if (overflowingRef.current !== next) {
      overflowingRef.current = next;
      setOverflowing(next);
      onOverflowChange?.(next);
    }
  });

  const clearOverflow = useLatestCallback(() => {
    onOverflowChange?.(false);
  });

  useMountEffect(() => () => {
    overflowingRef.current = null;
    clearOverflow();
  });

  const syncDom = useLatestCallback((): boolean | null => {
    const root = rootRef.current;
    const viewport = viewportRef.current;
    const paragraph = paragraphRef.current;
    if (!root || !viewport || !paragraph) {
      return null;
    }

    const savedTop = viewport.scrollTop;

    if (fitWidth) {
      root.style.width = "";
      const overflows = viewport.scrollHeight > viewport.clientHeight + 1;
      if (!overflows) {
        const widest = measureLines(paragraph);
        if (widest > 0) {
          root.style.width = `${widest}px`;
        }
      }
    }

    const nextOverflowing = viewport.scrollHeight > viewport.clientHeight + 1;

    if (!nextOverflowing) {
      pinnedRef.current = true;
      lastProgrammaticTopRef.current = null;
      return false;
    }

    if (pinnedRef.current) {
      const target = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      if (Math.abs(viewport.scrollTop - target) > 0.5) {
        viewport.scrollTop = target;
        lastProgrammaticTopRef.current = viewport.scrollTop;
      }
    } else if (viewport.scrollTop !== savedTop) {
      viewport.scrollTop = savedTop;
      lastProgrammaticTopRef.current = viewport.scrollTop;
    }
    return true;
  });

  // Sync snug width and auto-follow on text changes, and update React overflow
  // state from the ResizeObserver callback whenever viewport or content resizes.
  useLayoutSyncEffect(() => {
    if (text === "") {
      pinnedRef.current = true;
      lastProgrammaticTopRef.current = null;
    }
    syncDom();
    const viewport = viewportRef.current;
    const paragraph = paragraphRef.current;
    if (!viewport || !paragraph) {
      return undefined;
    }
    const handleScroll = () => {
      if (
        lastProgrammaticTopRef.current !== null &&
        Math.abs(viewport.scrollTop - lastProgrammaticTopRef.current) <= 1
      ) {
        lastProgrammaticTopRef.current = null;
        return;
      }
      lastProgrammaticTopRef.current = null;
      if (viewport.scrollHeight <= viewport.clientHeight + 1) {
        pinnedRef.current = true;
        return;
      }
      pinnedRef.current = isAtBottom(viewport);
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    const observer = new ResizeObserver(() => {
      const next = syncDom();
      if (next !== null) {
        reportOverflow(next);
      }
    });
    observer.observe(viewport);
    observer.observe(paragraph);
    return () => {
      viewport.removeEventListener("scroll", handleScroll);
      observer.disconnect();
    };
  }, [text, fitWidth, syncDom, reportOverflow]);

  return (
    <ScrollArea
      ref={rootRef}
      axis="vertical"
      className={cn("dictation-preview-text relative h-auto w-auto", className)}
      data-overflowing={overflowing}
      onMouseDown={containedEventHandler(preventFocus)}
      scrollbarGutter
      viewportRef={viewportRef}
    >
      <ScrollAreaContent>
        <p dir="auto" ref={paragraphRef}>
          {text}
        </p>
      </ScrollAreaContent>
    </ScrollArea>
  );
};
