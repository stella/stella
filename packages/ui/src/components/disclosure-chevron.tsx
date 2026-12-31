import { ChevronRightIcon } from "../icons";
import { cn } from "../lib/utils";

type DisclosureChevronProps = {
  className?: string | undefined;
  "data-slot"?: string | undefined;
  /**
   * Whether the content is shown. Leave it out inside a `CollapsibleTrigger`,
   * an `AccordionTrigger` or the `summary` of a `details`: the chevron follows
   * the trigger around it.
   */
  open?: boolean | undefined;
};

/**
 * The one mark for "this expands here": it points at the text's end while
 * closed and down while open. A chevron that always points down opens a menu.
 *
 * It mirrors under RTL only while closed; mirrored and turned, it would point
 * up when open.
 */
export const DisclosureChevron = ({
  className,
  "data-slot": slot = "disclosure-chevron",
  open,
}: DisclosureChevronProps) => (
  <ChevronRightIcon
    aria-hidden="true"
    className={cn(
      "shrink-0 opacity-80 transition-transform duration-150 motion-reduce:transition-none",
      open === undefined &&
        "in-data-panel-open:rotate-90 in-[details[open]>summary]:rotate-90 rtl:-scale-x-100 rtl:in-data-panel-open:scale-x-100 rtl:in-[details[open]>summary]:scale-x-100",
      open === true && "rotate-90",
      open === false && "rtl:-scale-x-100",
      className,
    )}
    data-slot={slot}
  />
);
