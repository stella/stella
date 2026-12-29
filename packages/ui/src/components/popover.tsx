"use client";

import type * as React from "react";
import { type ComponentProps, createContext, useContext } from "react";

import { Popover as PopoverPrimitive } from "@base-ui/react/popover";

import {
  FIELD_TRIGGER_CLASS_NAME,
  ROW_TRIGGER_CLASS_NAME,
} from "../lib/field-trigger";
import {
  OVERLAY_COLLISION_PADDING,
  OVERLAY_LAYER_CLASS_NAMES,
  type OverlayLayer,
} from "../lib/overlay-layer";
import { ANCHORED_POPUP_MOTION } from "../lib/overlay-motion";
import { POPOVER_SURFACE_CLASS_NAME } from "../lib/popover-surface";
import {
  CONTENT_SIZED_POSITIONER_CLASS_NAME,
  IN_FLOW_POPUP_CLASS_NAME,
} from "../lib/positioner-sizing";
import { TOUCH_TARGET_CLASS } from "../lib/touch-target";
import { cn } from "../lib/utils";
import { COMPOSER_PICKER_TRIGGER_CLASS } from "./composer-tokens";
import { renderTooltipTrigger } from "./tooltip-trigger-helper";

const PopoverCreateHandle = PopoverPrimitive.createHandle;

/** Whether this popover's own surface is already around the content. */
const PopoverSurfaceContext = createContext(false);

const Popover: typeof PopoverPrimitive.Root = (props) => (
  <PopoverSurfaceContext value={false}>
    <PopoverPrimitive.Root {...props} />
  </PopoverSurfaceContext>
);

const POPOVER_TRIGGER_CLASS_NAME = {
  default: undefined,
  caption: cn(COMPOSER_PICKER_TRIGGER_CLASS, "relative", TOUCH_TARGET_CLASS),
  field: FIELD_TRIGGER_CLASS_NAME,
  row: ROW_TRIGGER_CLASS_NAME,
} as const;

type PopoverTriggerAppearance = keyof typeof POPOVER_TRIGGER_CLASS_NAME;

function PopoverTrigger({
  appearance = "default",
  className,
  tooltip,
  ...props
}: PopoverPrimitive.Trigger.Props & {
  /** `field`: the box of a form field that opens the popover. */
  appearance?: PopoverTriggerAppearance;
  tooltip?: React.ReactNode;
}) {
  const appearanceClassName = POPOVER_TRIGGER_CLASS_NAME[appearance];
  return renderTooltipTrigger({
    tooltip,
    trigger: (
      <PopoverPrimitive.Trigger
        className={
          typeof className === "function"
            ? (state) => cn(appearanceClassName, className(state))
            : cn(appearanceClassName, className)
        }
        data-slot="popover-trigger"
        {...props}
      />
    ),
  });
}

/**
 * Viewport padding. The inline value also feeds the page-width calculation of
 * the viewport, so both axes change together.
 */
const POPOVER_PADDING = {
  none: "py-0 [--viewport-inline-padding:0px]",
  xs: "py-1 [--viewport-inline-padding:--spacing(1)]",
  sm: "py-2 [--viewport-inline-padding:--spacing(2)]",
  md: "py-3 [--viewport-inline-padding:--spacing(3)]",
  default: "py-4 [--viewport-inline-padding:--spacing(4)]",
} as const;

type PopoverPadding = keyof typeof POPOVER_PADDING;

type PopoverPopupProps = PopoverPrimitive.Popup.Props & {
  padding?: PopoverPadding;
  side?: PopoverPrimitive.Positioner.Props["side"];
  align?: PopoverPrimitive.Positioner.Props["align"];
  sideOffset?: PopoverPrimitive.Positioner.Props["sideOffset"];
  alignOffset?: PopoverPrimitive.Positioner.Props["alignOffset"];
  anchor?: PopoverPrimitive.Positioner.Props["anchor"];
  layer?: OverlayLayer;
  tooltipStyle?: boolean;
};

/**
 * The popover's surface. A popover has one: a second `PopoverPopup` or
 * `PopoverPanel` inside it adds only its content, because the primitive would
 * register the popup as its own parent and never finish walking its children.
 */
const PopoverPopup = (props: PopoverPopupProps) =>
  useContext(PopoverSurfaceContext) ? (
    <PopoverSurfaceContext value>{props.children}</PopoverSurfaceContext>
  ) : (
    <PopoverSurface {...props} />
  );

const PopoverSurface = ({
  children,
  className,
  side = "bottom",
  align = "center",
  sideOffset = 4,
  alignOffset = 0,
  tooltipStyle = false,
  padding = "default",
  anchor,
  layer = "default",
  ...props
}: PopoverPopupProps) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Positioner
      align={align}
      alignOffset={alignOffset}
      anchor={anchor}
      className={cn(
        CONTENT_SIZED_POSITIONER_CLASS_NAME,
        OVERLAY_LAYER_CLASS_NAMES[layer],
      )}
      collisionPadding={OVERLAY_COLLISION_PADDING}
      data-slot="popover-positioner"
      side={side}
      sideOffset={sideOffset}
    >
      <PopoverPrimitive.Popup
        className={cn(
          IN_FLOW_POPUP_CLASS_NAME,
          POPOVER_SURFACE_CLASS_NAME,
          "flex h-(--popup-height,auto) w-(--popup-width,auto) origin-(--transform-origin) transition-[width,height,scale,opacity] data-starting-style:opacity-0",
          ANCHORED_POPUP_MOTION.enter,
          tooltipStyle &&
            "w-fit rounded-md text-xs text-balance shadow-md/5 before:rounded-[calc(var(--radius-md)-1px)]",
          className,
        )}
        data-slot="popover-popup"
        {...props}
      >
        <PopoverPrimitive.Viewport
          className={cn(
            "relative size-full max-h-(--available-height) overflow-clip px-(--viewport-inline-padding) outline-none **:data-current:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-current:opacity-100 **:data-current:transition-opacity **:data-current:data-ending-style:opacity-0 data-instant:transition-none **:data-previous:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-previous:opacity-100 **:data-previous:transition-opacity **:data-previous:data-ending-style:opacity-0 **:data-current:data-starting-style:opacity-0 **:data-previous:data-starting-style:opacity-0",
            tooltipStyle
              ? "py-1 [--viewport-inline-padding:--spacing(2)]"
              : [
                  POPOVER_PADDING[padding],
                  "overscroll-contain not-data-transitioning:overflow-y-auto",
                ],
          )}
          data-slot="popover-viewport"
        >
          <PopoverSurfaceContext value>{children}</PopoverSurfaceContext>
        </PopoverPrimitive.Viewport>
      </PopoverPrimitive.Popup>
    </PopoverPrimitive.Positioner>
  </PopoverPrimitive.Portal>
);

/**
 * Popover surface with the content layout baked in: children stack in a vertical
 * flex container. coss renders popup children inside a separate inner Viewport,
 * so layout utilities placed on the popup `className` silently miss the content.
 * This wrapper removes that footgun — `className` styles the surface (e.g.
 * width), `contentClassName` tweaks the content stack.
 */
const PopoverPanel = ({
  children,
  contentClassName,
  ...props
}: ComponentProps<typeof PopoverPopup> & { contentClassName?: string }) => (
  <PopoverPopup {...props}>
    <div className={cn("flex flex-col gap-3", contentClassName)}>
      {children}
    </div>
  </PopoverPopup>
);

const PopoverClose = ({ ...props }: PopoverPrimitive.Close.Props) => (
  <PopoverPrimitive.Close data-slot="popover-close" {...props} />
);

type PopoverTitleSize = "default" | "sm";

/** Each size states its own line height; `sm` heads a compact menu-like popover. */
const POPOVER_TITLE_SIZE_CLASS = {
  default: "text-lg leading-none",
  sm: "text-sm leading-(--text-sm--line-height)",
} as const satisfies Record<PopoverTitleSize, string>;

type PopoverTitleProps = PopoverPrimitive.Title.Props & {
  size?: PopoverTitleSize | undefined;
};

const PopoverTitle = ({
  className,
  size = "default",
  ...props
}: PopoverTitleProps) => (
  <PopoverPrimitive.Title
    className={cn(POPOVER_TITLE_SIZE_CLASS[size], "font-semibold", className)}
    data-size={size}
    data-slot="popover-title"
    {...props}
  />
);

const PopoverDescription = ({
  className,
  ...props
}: PopoverPrimitive.Description.Props) => (
  <PopoverPrimitive.Description
    className={cn("text-muted-foreground text-sm", className)}
    data-slot="popover-description"
    {...props}
  />
);

export {
  PopoverCreateHandle,
  Popover,
  PopoverTrigger,
  PopoverPopup,
  PopoverPopup as PopoverContent,
  PopoverPanel,
  PopoverTitle,
  PopoverDescription,
  PopoverClose,
};
