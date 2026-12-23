"use client";

import type { ReactNode } from "react";

import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";

import {
  OVERLAY_COLLISION_PADDING,
  OVERLAY_LAYER_CLASS_NAMES,
} from "../lib/overlay-layer";
import { ANCHORED_POPUP_MOTION } from "../lib/overlay-motion";
import {
  CONTENT_SIZED_POSITIONER_CLASS_NAME,
  IN_FLOW_POPUP_CLASS_NAME,
} from "../lib/positioner-sizing";
import { TOUCH_TARGET_CLASS } from "../lib/touch-target";
import { cn } from "../lib/utils";
import { Kbd, type KbdKeys } from "./kbd";

const TooltipCreateHandle = TooltipPrimitive.createHandle;

/**
 * How long the pointer rests on a trigger before its tooltip opens. Base UI
 * waits 600ms, which reads as lag on toolbars where the label is the only
 * name a glyph has; 300ms still lets the pointer cross a row of triggers
 * without flashing each one.
 */
const TOOLTIP_OPEN_DELAY_MS = 300;

/**
 * Shares one open delay across every tooltip below it. Once a tooltip has
 * shown, the next one opens at once if the pointer reaches its trigger within
 * Base UI's 400ms warm window (`timeout`), so scanning a toolbar does not wait
 * on each glyph. A trigger's own `delay` still wins.
 */
const TooltipProvider = ({
  delay = TOOLTIP_OPEN_DELAY_MS,
  ...props
}: TooltipPrimitive.Provider.Props) => (
  <TooltipPrimitive.Provider delay={delay} {...props} />
);

/**
 * Whether focus came to a trigger because the popup it opened has closed. The
 * trigger then reads as closed, and the popup that held the focus is gone
 * from the page, which leaves no previous focus. A reader who tabs to the
 * trigger comes from another element.
 */
const isFocusHandedBack = ({
  event,
  reason,
  trigger,
}: TooltipPrimitive.Root.ChangeEventDetails): boolean => {
  if (reason !== "trigger-focus" || trigger === undefined) {
    return false;
  }
  const expanded = trigger.getAttribute("aria-expanded");
  const opensPopup = expanded !== null || trigger.hasAttribute("aria-haspopup");
  return opensPopup && expanded !== "true" && event.relatedTarget === null;
};

/**
 * Opens on hover and when the reader moves focus to the trigger, not when the
 * menu, popover or dialog the trigger opened hands its focus back: that
 * tooltip would take the reader's next Escape.
 */
const Tooltip = <Payload,>({
  onOpenChange,
  ...props
}: TooltipPrimitive.Root.Props<Payload>) => (
  <TooltipPrimitive.Root
    onOpenChange={(open, details) => {
      if (open && isFocusHandedBack(details)) {
        details.cancel();
        return;
      }
      onOpenChange?.(open, details);
    }}
    {...props}
  />
);

const TooltipTrigger = (props: TooltipPrimitive.Trigger.Props) => (
  <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
);

/**
 * A fact read inline with the facts beside it, whose dotted rule says there
 * is more on hover or focus. The words keep the colour and weight of the
 * text the caller wraps them in; the trigger owns the rule, the focus ring
 * and the touch target.
 */
const TooltipFactTrigger = ({ children }: { children: ReactNode }) => (
  <TooltipPrimitive.Trigger
    className={cn(
      "decoration-foreground-placeholder hover:decoration-foreground-muted focus-visible:ring-ring relative cursor-default rounded-xs underline decoration-dotted underline-offset-2 focus-visible:ring-2 focus-visible:outline-none",
      TOUCH_TARGET_CLASS,
    )}
    data-slot="tooltip-trigger"
    type="button"
  >
    {children}
  </TooltipPrimitive.Trigger>
);

const TooltipPopup = ({
  anchor,
  className,
  align = "center",
  sideOffset = 4,
  side = "top",
  children,
  shortcut,
  descriptionId,
  ...props
}: TooltipPrimitive.Popup.Props & {
  /**
   * The keys that do the same as the trigger, shown after the label and
   * spelled for the reader's platform (`["mod", "K"]`).
   */
  shortcut?: KbdKeys | undefined;
  /** Keep the popup as a single accessible description target when closed. */
  descriptionId?: string | undefined;
  /**
   * The element the popup sits beside, when that is a part of the trigger
   * rather than all of it (a wide row whose tooltip explains one detail).
   */
  anchor?: TooltipPrimitive.Positioner.Props["anchor"] | undefined;
  align?: TooltipPrimitive.Positioner.Props["align"];
  side?: TooltipPrimitive.Positioner.Props["side"];
  sideOffset?: TooltipPrimitive.Positioner.Props["sideOffset"];
}) => (
  <TooltipPrimitive.Portal keepMounted={descriptionId !== undefined}>
    <TooltipPrimitive.Positioner
      id={descriptionId}
      {...(anchor === undefined ? {} : { anchor })}
      align={align}
      className={cn(
        CONTENT_SIZED_POSITIONER_CLASS_NAME,
        "transition-[top,left,right,bottom,transform] data-instant:transition-none",
        OVERLAY_LAYER_CLASS_NAMES.popup,
      )}
      collisionPadding={OVERLAY_COLLISION_PADDING}
      data-slot="tooltip-positioner"
      side={side}
      sideOffset={sideOffset}
    >
      <TooltipPrimitive.Popup
        className={cn(
          IN_FLOW_POPUP_CLASS_NAME,
          "bg-popover text-popover-foreground flex h-(--popup-height,auto) w-(--popup-width,auto) origin-(--transform-origin) rounded-md border text-xs text-balance shadow-md/5 transition-[width,height,scale,opacity] not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-md)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:opacity-0 data-instant:duration-0 data-starting-style:opacity-0 dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
          ANCHORED_POPUP_MOTION.popup,
          className,
        )}
        data-slot="tooltip-popup"
        role={descriptionId === undefined ? undefined : "tooltip"}
        {...props}
      >
        <TooltipPrimitive.Viewport
          className="relative size-full overflow-clip px-(--viewport-inline-padding) py-1 [--viewport-inline-padding:--spacing(2)] **:data-current:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-current:opacity-100 **:data-current:transition-opacity **:data-current:data-ending-style:opacity-0 data-instant:transition-none **:data-previous:w-[calc(var(--popup-width)-2*var(--viewport-inline-padding)-2px)] **:data-previous:truncate **:data-previous:opacity-100 **:data-previous:transition-opacity **:data-previous:data-ending-style:opacity-0 **:data-current:data-starting-style:opacity-0 **:data-previous:data-starting-style:opacity-0"
          data-slot="tooltip-viewport"
        >
          {shortcut === undefined ? (
            children
          ) : (
            // The keys move under a label too long to share the line, rather
            // than be clipped by the viewport.
            <span
              className="flex flex-wrap items-center gap-x-2 gap-y-1"
              data-slot="tooltip-shortcut-row"
            >
              {children}
              <Kbd keys={shortcut} />
            </span>
          )}
        </TooltipPrimitive.Viewport>
      </TooltipPrimitive.Popup>
    </TooltipPrimitive.Positioner>
  </TooltipPrimitive.Portal>
);

export {
  TOOLTIP_OPEN_DELAY_MS,
  TooltipCreateHandle,
  TooltipProvider,
  Tooltip,
  TooltipTrigger,
  TooltipFactTrigger,
  TooltipPopup,
  TooltipPopup as TooltipContent,
};
