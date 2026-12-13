"use client";

import type * as React from "react";

import { Popover, PopoverPopup } from "./popover";
import type { TooltipPopup } from "./tooltip";

type TruncatedTextPopoverProps = {
  anchor: React.RefObject<HTMLElement | null>;
  content: React.ReactNode;
  onClose: () => void;
  side: React.ComponentProps<typeof TooltipPopup>["side"];
};

const TruncatedTextPopover = ({
  anchor,
  content,
  onClose,
  side,
}: TruncatedTextPopoverProps) => (
  <Popover
    onOpenChange={(open) => {
      if (!open) {
        onClose();
      }
    }}
    open
  >
    <PopoverPopup anchor={anchor} side={side} tooltipStyle>
      {content}
    </PopoverPopup>
  </Popover>
);

export { TruncatedTextPopover };
