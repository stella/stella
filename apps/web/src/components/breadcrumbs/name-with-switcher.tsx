import { useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { Button } from "@stll/ui/button";
import { useObservedValue } from "@stll/ui/effects-dom";
import { ChevronDownIcon } from "@stll/ui/icons";
import { PopoverTrigger } from "@stll/ui/popover";
import {
  Tooltip as TooltipRoot,
  TooltipPopup,
  TooltipTrigger,
} from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";

import {
  blankAfterName,
  CUT_TEXT_SELECTOR,
} from "@/components/breadcrumbs/blank-after-name";

type NameWithSwitcherProps = {
  /** One element: it gives up its room before the arrow does. */
  children: ReactNode;
  /** The arrow that opens what may stand in the name's place. */
  switcher: ReactElement | null | undefined;
};

/**
 * A name in a top row and the arrow that belongs to it, as one box: the row's
 * gap follows the arrow, so the arrow reads as part of the name and not of the
 * next button. The arrow also closes the blank a shortened name leaves after
 * its dots; that moves only the arrow, so the measured name keeps its width.
 */
export const NameWithSwitcher = ({
  children,
  switcher,
}: NameWithSwitcherProps) => {
  const [row, setRow] = useState<HTMLElement | null>(null);
  const blank = useObservedValue(switcher ? row : null, observeBlank, [], 0);
  return (
    <span
      className="isolate inline-flex min-w-0 items-center"
      data-slot="name-with-switcher"
      ref={setRow}
    >
      {children}
      {switcher ? (
        <span
          // On touch the arrow's box has a wider empty rim, which starts under
          // the end of the name: a whole name keeps its own taps up to its
          // last letter, whatever element it stands in.
          className={cn(
            "relative inline-flex shrink-0 pointer-coarse:-ms-1",
            blank === 0 && "-z-10",
          )}
          style={{ insetInlineEnd: blank }}
        >
          {switcher}
        </span>
      ) : null}
    </span>
  );
};

/**
 * Measured before the first paint, when the name's box changes (an arrow that
 * appears on hover narrows it inside the same row), and when the name, its font
 * or the page's writing direction does: a shortened name keeps its box then.
 */
const observeBlank = (row: Element, emit: (blank: number) => void) => {
  const measure = () => {
    const name = row.firstElementChild;
    emit(name === null ? 0 : blankAfterName(name));
  };
  const sizes = new ResizeObserver(measure);
  const start = () => {
    measure();
    sizes.disconnect();
    for (const text of row.querySelectorAll(CUT_TEXT_SELECTOR)) {
      sizes.observe(text);
    }
  };
  start();
  const changes = new MutationObserver(start);
  changes.observe(row, { characterData: true, childList: true, subtree: true });
  changes.observe(document.documentElement, { attributeFilter: ["dir"] });
  const fonts = "fonts" in document ? document.fonts : undefined;
  fonts?.addEventListener("loadingdone", measure);
  return () => {
    sizes.disconnect();
    changes.disconnect();
    fonts?.removeEventListener("loadingdone", measure);
  };
};

/** The arrow itself; it stands in the `Popover` whose list it opens. */
export const SwitcherArrow = ({ label }: { label: string }) => (
  <TooltipRoot>
    <PopoverTrigger
      render={
        <TooltipTrigger
          render={<Button aria-label={label} size="icon-2xs" variant="ghost" />}
        />
      }
    >
      <ChevronDownIcon />
    </PopoverTrigger>
    <TooltipPopup>{label}</TooltipPopup>
  </TooltipRoot>
);
