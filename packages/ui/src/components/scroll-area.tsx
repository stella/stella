"use client";

import type { Ref } from "react";

import { DirectionProvider } from "@base-ui/react/direction-provider";
import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area";

import { cn } from "../lib/utils";

/**
 * Which way the area may scroll. `both` is the primitive's own behaviour: a
 * viewport that scrolls whichever axis its content overflows. `vertical` is
 * for a surface whose inline size belongs to the reader rather than to its
 * content — a resizable pane, a column that can be dragged down to 320px —
 * where a sideways scrollbar means something inside refused to wrap, and the
 * honest answer is to make it wrap. An element that genuinely needs the axis
 * (a wide table, a code block) carries its own `overflow-x-auto` and scrolls
 * locally, inside the column.
 *
 * The primitive sets `overflow: scroll` inline on the viewport, which a plain
 * class cannot override, so the vertical axis lock is `!important`.
 */
type ScrollAreaAxis = "both" | "vertical";

type ScrollAreaDirection = "ltr" | "rtl";

const AXIS_VIEWPORT_CLASS = {
  both: "",
  vertical: "overflow-x-hidden!",
} as const satisfies Record<ScrollAreaAxis, string>;

/**
 * The overflow is measured from the content's start and end, and a mask has
 * only a left and a right: which is which follows the direction.
 */
const SCROLL_FADE_CLASS = {
  ltr: "mask-t-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-start)))] mask-r-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end)))] mask-b-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-end)))] mask-l-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-start)))] [--fade-size:1.5rem]",
  rtl: "mask-t-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-start)))] mask-r-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-start)))] mask-b-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-end)))] mask-l-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end)))] [--fade-size:1.5rem]",
} as const satisfies Record<ScrollAreaDirection, string>;

const ScrollArea = ({
  axis = "both",
  className,
  children,
  direction,
  scrollFade = false,
  scrollbarClassName,
  scrollbarGutter = false,
  viewportClassName,
  viewportLabel,
  viewportRef,
  ...props
}: ScrollAreaPrimitive.Root.Props & {
  axis?: ScrollAreaAxis;
  /** The content's own direction, where it can differ from the interface's. */
  direction?: ScrollAreaDirection;
  scrollFade?: boolean;
  /**
   * Extra classes applied to both scrollbars, on top of their default
   * styling — the escape hatch for a consumer whose scrollbar must win a
   * stacking fight against a sibling with its own z-index (e.g. a floating
   * composer veil docked over the scroll area). Omit for the default
   * (unelevated) overlay-thumb treatment.
   */
  scrollbarClassName?: string;
  scrollbarGutter?: boolean;
  viewportClassName?: string;
  /** The spoken name of the element that scrolls, given only while it does. */
  viewportLabel?: string;
  viewportRef?: Ref<HTMLDivElement>;
}) => {
  const root = (
    <ScrollAreaPrimitive.Root
      className={cn("flex size-full min-h-0 flex-col", className)}
      {...props}
    >
      {/* The viewport is sized by flex, not by a percentage height. A root
        bounded only by a max-height (its own, or that of a flex column it
        flexes in) has no definite height for a percentage to resolve
        against, so an `h-full` viewport grows with its content past the root
        and paints over whatever follows it. As a flex item the viewport takes
        the root's used height, whatever bounds it, and scrolls.

        The viewport is also the containing block of everything positioned
        inside it. Otherwise an absolute descendant (every `sr-only` label is
        one) is placed against some ancestor outside the scroll, escapes its
        clip, and gives that ancestor a scrollbar of its own. */}
      <ScrollAreaPrimitive.Viewport
        ref={viewportRef}
        className={cn(
          "focus-visible:ring-ring focus-visible:ring-offset-background relative min-h-0 flex-1 overscroll-contain rounded-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-offset-1 data-has-overflow-x:overscroll-x-contain",
          scrollFade && SCROLL_FADE_CLASS[direction ?? "ltr"],
          scrollbarGutter &&
            "data-has-overflow-x:pb-2.5 data-has-overflow-y:pe-2.5",
          AXIS_VIEWPORT_CLASS[axis],
          viewportClassName,
        )}
        data-slot="scroll-area-viewport"
        render={
          viewportLabel === undefined
            ? undefined
            : (viewportElementProps, { hasOverflowX, hasOverflowY }) =>
                hasOverflowX || hasOverflowY ? (
                  <div
                    {...viewportElementProps}
                    aria-label={viewportLabel}
                    role="group"
                  />
                ) : (
                  <div {...viewportElementProps} />
                )
        }
      >
        {children}
      </ScrollAreaPrimitive.Viewport>
      <ScrollBar className={scrollbarClassName} orientation="vertical" />
      {axis === "both" && (
        <ScrollBar className={scrollbarClassName} orientation="horizontal" />
      )}
      <ScrollAreaPrimitive.Corner data-slot="scroll-area-corner" />
    </ScrollAreaPrimitive.Root>
  );
  // Base UI reads the direction from context, independently of DOM dir.
  return direction === undefined ? (
    root
  ) : (
    <DirectionProvider direction={direction}>{root}</DirectionProvider>
  );
};

/** What a scroll area holds when it can grow after it was drawn: the area
 *  measures itself, not what is in it, so without this its fade and its thumb
 *  stay as they were. As wide as the area by default, unlike the primitive's
 *  own; `axis="both"` is for content that can grow wider than the area. */
const ScrollAreaContent = ({
  axis = "vertical",
  ...props
}: Omit<ScrollAreaPrimitive.Content.Props, "style"> & {
  axis?: ScrollAreaAxis;
}) => (
  <ScrollAreaPrimitive.Content
    data-slot="scroll-area-content"
    {...props}
    style={axis === "vertical" ? { minWidth: 0 } : undefined}
  />
);

const ScrollBar = ({
  className,
  orientation = "vertical",
  ...props
}: ScrollAreaPrimitive.Scrollbar.Props) => (
  <ScrollAreaPrimitive.Scrollbar
    className={cn(
      "m-1 flex opacity-0 transition-opacity delay-300 data-hovering:opacity-100 data-hovering:delay-0 data-hovering:duration-100 data-scrolling:opacity-100 data-scrolling:delay-0 data-scrolling:duration-100 data-[orientation=horizontal]:h-1.5 data-[orientation=horizontal]:flex-col data-[orientation=vertical]:w-1.5",
      className,
    )}
    data-slot="scroll-area-scrollbar"
    orientation={orientation}
    {...props}
  >
    <ScrollAreaPrimitive.Thumb
      className="bg-foreground/20 relative flex-1 rounded-full"
      data-slot="scroll-area-thumb"
    />
  </ScrollAreaPrimitive.Scrollbar>
);

export { ScrollArea, ScrollAreaContent, ScrollBar };
