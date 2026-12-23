import type { ReactNode } from "react";

import { Button } from "@stll/ui/button";
import { Command, CommandInput, CommandList } from "@stll/ui/command";
import { ChevronDownIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import {
  Tooltip as TooltipRoot,
  TooltipPopup,
  TooltipTrigger,
} from "@stll/ui/tooltip";

type BreadcrumbSwitcherProps = {
  /** The rows, as `CommandItem`s, with what stands in for them. */
  children: ReactNode;
  /** Pinned below the list, whatever it is scrolled to. */
  footer?: ReactNode;
  label: string;
  onOpenChange: (open: boolean) => void;
  onQueryChange: (query: string) => void;
  open: boolean;
  query: string;
  searchPlaceholder: string;
};

/**
 * The caret beside a breadcrumb: a searchable list, walked with the keyboard,
 * of what may stand in the open one's place.
 */
export const BreadcrumbSwitcher = ({
  children,
  footer,
  label,
  onOpenChange,
  onQueryChange,
  open,
  query,
  searchPlaceholder,
}: BreadcrumbSwitcherProps) => (
  <Popover onOpenChange={onOpenChange} open={open}>
    <TooltipRoot>
      <PopoverTrigger
        render={
          <TooltipTrigger
            render={
              <Button aria-label={label} size="icon-xs" variant="ghost" />
            }
          />
        }
      >
        <ChevronDownIcon />
      </PopoverTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </TooltipRoot>
    <PopoverPopup align="start" className="w-80" padding="none">
      <Command mode="none" onValueChange={onQueryChange} value={query}>
        <div className="border-b px-3 py-2">
          <CommandInput
            aria-label={label}
            autoFocus
            placeholder={searchPlaceholder}
            size="sm"
          />
        </div>
        <CommandList>
          <div className="p-1">{children}</div>
        </CommandList>
        {footer !== undefined && <div className="border-t p-1">{footer}</div>}
      </Command>
    </PopoverPopup>
  </Popover>
);
