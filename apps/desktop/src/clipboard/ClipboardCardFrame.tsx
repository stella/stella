import type { ComponentProps } from "react";

import { cn } from "@stll/ui/utils";

import { CLIPBOARD_CARD_CLASS } from "./clipboard-layout";

export const ClipboardCardFrame = ({
  className,
  ...props
}: ComponentProps<"article">) => (
  <article
    {...props}
    className={cn(
      CLIPBOARD_CARD_CLASS,
      "clipboard-card group relative flex flex-col overflow-hidden",
      className,
    )}
  />
);
export const ClipboardCardFooter = ({
  className,
  ...props
}: ComponentProps<"footer">) => (
  <footer
    {...props}
    className={cn(
      "clipboard-card-footer flex h-12 shrink-0 items-center gap-3 px-4",
      className,
    )}
  />
);
