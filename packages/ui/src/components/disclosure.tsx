import type { ReactNode } from "react";

import { ChevronDownIcon } from "../icons";
import { cn } from "../lib/utils";
import { buttonVariants } from "./button";
import { TruncatedTextFace } from "./truncated-text-face";

/** A single disclosure that works before hydration and with find in page. */
export const Disclosure = ({
  children,
  className,
  label,
}: {
  children: ReactNode;
  className?: string;
  label: string;
}) => (
  <details className={cn("group/disclosure", className)} data-slot="disclosure">
    <summary
      className={cn(
        buttonVariants({ size: "xs", variant: "ghost" }),
        "w-full list-none [&::-webkit-details-marker]:hidden",
      )}
    >
      <TruncatedTextFace data-slot="button-label">{label}</TruncatedTextFace>
      <ChevronDownIcon
        aria-hidden
        className="transition-transform group-open/disclosure:rotate-180"
      />
    </summary>
    <div className="min-w-0 motion-safe:group-open/disclosure:animate-[stella-collapsible-open_200ms_ease-in-out]">
      {children}
    </div>
  </details>
);
