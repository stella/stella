"use client";

import { Accordion as AccordionPrimitive } from "@base-ui/react/accordion";

import { ChevronDownIcon } from "../icons";
import { cn } from "../lib/utils";

/**
 * Closed panels stay in the document. Once mounted they are
 * `hidden="until-found"`, so find-in-page reaches their content and opens
 * the section, as it would a native `<details>`; server-rendered markup
 * carries a plain `hidden` until hydration. Pass `hiddenUntilFound={false}` (here, or on one
 * `AccordionPanel`) to unmount closed content instead: a heavy panel that
 * should not render until asked for.
 */
const Accordion = <Value = unknown,>({
  hiddenUntilFound = true,
  ...props
}: AccordionPrimitive.Root.Props<Value>) => (
  <AccordionPrimitive.Root
    data-slot="accordion"
    hiddenUntilFound={hiddenUntilFound}
    {...props}
  />
);

const AccordionItem = ({
  className,
  ...props
}: AccordionPrimitive.Item.Props) => (
  <AccordionPrimitive.Item
    className={cn("border-b last:border-b-0", className)}
    data-slot="accordion-item"
    {...props}
  />
);

/**
 * - `default`: a section heading of a page or panel.
 * - `sm`: body-size type at a 44px row, for a disclosure inside a dialog or
 *   card ("Show all permissions", advanced options).
 * - `compact`: small type in a dense list.
 */
type AccordionSize = "default" | "sm" | "compact";

const TRIGGER_SIZE_CLASS_NAME = {
  compact: "py-1.5 text-xs",
  default: "py-4 text-sm",
  sm: "min-h-11 items-center py-2 text-sm",
} as const satisfies Record<AccordionSize, string>;

const PANEL_SIZE_CLASS_NAME = {
  compact: "pb-3",
  default: "pb-4",
  sm: "pb-2",
} as const satisfies Record<AccordionSize, string>;

/**
 * - `default`: the trigger reads as a heading.
 * - `muted`: a quiet "show more" line in muted body weight that brightens on
 *   hover, for a disclosure that is secondary to what is around it.
 */
type AccordionTriggerVariant = "default" | "muted";

const TRIGGER_VARIANT_CLASS_NAME = {
  default: "font-medium",
  muted: "text-muted-foreground hover:text-foreground font-normal",
} as const satisfies Record<AccordionTriggerVariant, string>;

/**
 * - `start`: the label leads the row and the chevron ends it.
 * - `center`: label and chevron together in the middle, for a lone disclosure
 *   under centred content.
 */
type AccordionTriggerAlign = "start" | "center";

const TRIGGER_ALIGN_CLASS_NAME = {
  start: "justify-between gap-4",
  center: "justify-center gap-1",
} as const satisfies Record<AccordionTriggerAlign, string>;

const AccordionTrigger = ({
  align = "start",
  className,
  children,
  size = "default",
  variant = "default",
  trailing,
  ...props
}: AccordionPrimitive.Trigger.Props & {
  align?: AccordionTriggerAlign;
  size?: AccordionSize;
  variant?: AccordionTriggerVariant;
  /**
   * Status at the end of the row, before the chevron: a count, "2 unsaved",
   * a last-updated date. It is part of the trigger, so it is read with the
   * heading. It is typed as text so it can never be a control: a button
   * inside the trigger's button is unreachable and its click would toggle
   * the panel.
   */
  trailing?: string | number;
}) => (
  <AccordionPrimitive.Header className="flex">
    <AccordionPrimitive.Trigger
      className={cn(
        "focus-visible:ring-ring flex flex-1 cursor-pointer items-start rounded-md text-start outline-none focus-visible:ring-[3px] disabled:pointer-events-none disabled:opacity-64 data-panel-open:*:data-[slot=accordion-indicator]:rotate-180",
        TRIGGER_ALIGN_CLASS_NAME[align],
        TRIGGER_SIZE_CLASS_NAME[size],
        TRIGGER_VARIANT_CLASS_NAME[variant],
        className,
      )}
      data-slot="accordion-trigger"
      {...props}
    >
      {children}
      {trailing === undefined ? null : (
        // A long status wraps within the row instead of pushing the chevron
        // past the trigger's edge.
        <span
          className="text-muted-foreground ms-auto min-w-0 text-end text-xs font-normal tabular-nums"
          data-slot="accordion-trigger-trailing"
        >
          {trailing}
        </span>
      )}
      <ChevronDownIcon
        className="pointer-events-none size-4 shrink-0 translate-y-0.5 opacity-80 transition-transform duration-200 ease-in-out"
        data-slot="accordion-indicator"
      />
    </AccordionPrimitive.Trigger>
  </AccordionPrimitive.Header>
);

const AccordionPanel = ({
  className,
  children,
  size = "default",
  ...props
}: AccordionPrimitive.Panel.Props & { size?: AccordionSize }) => (
  <AccordionPrimitive.Panel
    className="text-muted-foreground h-(--accordion-panel-height) overflow-hidden text-sm transition-[height] duration-200 ease-in-out data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none [&[hidden]:not([hidden=until-found])]:hidden"
    data-slot="accordion-panel"
    {...props}
  >
    <div className={cn("pt-0", PANEL_SIZE_CLASS_NAME[size], className)}>
      {children}
    </div>
  </AccordionPrimitive.Panel>
);

export {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionPanel,
  AccordionPanel as AccordionContent,
};
