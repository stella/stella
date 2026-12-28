"use client";

import type { ReactNode } from "react";

import { TOUCH_TARGET_CLASS } from "../lib/touch-target";
import { cn } from "../lib/utils";
import {
  Popover,
  PopoverDescription,
  PopoverPanel,
  PopoverTitle,
  PopoverTrigger,
} from "./popover";
import { TOOLTIP_OPEN_DELAY_MS } from "./tooltip";

/** Long enough to cross the gap between the words and their card. */
const DETAIL_CLOSE_DELAY_MS = 120;

/**
 * The light dotted rule that says "more here", for words whose card another
 * owner opens (a citation in running text, whose card is the reference peek).
 * The words keep the colour of the text they stand in. Everything else is
 * `DottedDetail`.
 */
export const DOTTED_DETAIL_RULE_CLASS =
  "decoration-foreground-placeholder hover:decoration-current data-popup-open:decoration-current focus-visible:ring-ring rounded-xs underline decoration-dotted underline-offset-3 focus-visible:ring-2 focus-visible:outline-none";

type DottedDetailProps = {
  /**
   * The words on the page, already translated. They are the button's
   * accessible name, and they state the fact a reader needs to decide: who
   * wrote it, what it costs, what is at risk. Only the detail waits in the
   * card.
   */
  children: ReactNode;
  /** The card's one bold line. */
  title: ReactNode;
  /** The content under the title. */
  detail: ReactNode;
  /** Lists and other structured content are navigated item by item. Keep
   * them out of the flat description read when the card opens. */
  structured?: boolean;
  /** Names the kind of detail on the trigger, for styles and tests. */
  "data-slot"?: string | undefined;
};

/**
 * Words with a light dotted underline: point at them, and a small card says
 * more.
 *
 * Resting the pointer opens the card, and so do a tap, Enter and Space; the
 * pointer can move into the card and select its text, and Escape closes it.
 * It stands on the popover because a tooltip never opens on a tap and a
 * preview card is for links.
 *
 * The words take the size and weight of the line they stand in, and opening
 * changes only colours, so nothing on the page moves. They never run past the
 * box they stand in: a long word in a narrow column breaks as that column's
 * own text does. Never a link or a button's label, never a whole sentence, and
 * never inside another control: it is a button itself.
 */
export const DottedDetail = ({
  children,
  title,
  detail,
  structured = false,
  "data-slot": slot = "dotted-detail",
}: DottedDetailProps) => (
  <Popover>
    <PopoverTrigger
      className={cn(
        "text-foreground-strong-muted hover:text-foreground focus-visible:text-foreground data-popup-open:text-foreground relative max-w-full cursor-pointer text-start tracking-[inherit] [font:inherit]",
        DOTTED_DETAIL_RULE_CLASS,
        TOUCH_TARGET_CLASS,
      )}
      closeDelay={DETAIL_CLOSE_DELAY_MS}
      data-slot={slot}
      delay={TOOLTIP_OPEN_DELAY_MS}
      openOnHover
      type="button"
    >
      {children}
    </PopoverTrigger>
    <PopoverPanel
      align="start"
      className="w-80 max-w-(--available-width)"
      contentClassName="gap-1 text-start select-text"
      data-slot={`${slot}-card`}
      padding="md"
      sideOffset={6}
    >
      <PopoverTitle size="sm">{title}</PopoverTitle>
      {structured ? (
        <div className="text-muted-foreground text-sm text-pretty">
          {detail}
        </div>
      ) : (
        <PopoverDescription className="text-pretty" render={<div />}>
          {detail}
        </PopoverDescription>
      )}
    </PopoverPanel>
  </Popover>
);
