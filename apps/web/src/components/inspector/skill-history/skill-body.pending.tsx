import type { ReactNode } from "react";

import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

type SkillBodyPendingProps = {
  /** What a reader hears meanwhile. */
  children?: ReactNode;
  /** The text on its way, which holds the panel at about its height. */
  text?: string;
};

/** Where the editor starts its text, in the inset a host names for both. */
const TEXT_INSET_CLASS =
  "px-[var(--markdown-inset-inline,1.75rem)] pt-[var(--markdown-inset-block-start,2rem)] pb-11 sm:px-[var(--markdown-inset-inline,3rem)]";

/** A skill's instructions before the editor stands. */
export const SkillBodyPending = ({
  children,
  text = "",
}: SkillBodyPendingProps) => (
  <div
    className="relative min-h-64 flex-1 overflow-hidden pt-3 pb-40"
    data-slot="skill-body-pending"
  >
    {children}
    <div
      aria-hidden
      className={cn(
        "invisible text-sm leading-relaxed wrap-break-word whitespace-pre-wrap",
        TEXT_INSET_CLASS,
      )}
    >
      {text}
    </div>
    <div
      aria-hidden
      className={cn(
        "absolute inset-x-0 top-3 flex flex-col gap-3",
        TEXT_INSET_CLASS,
      )}
    >
      <Skeleton className="h-4 w-2/5" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-4 w-3/5" />
    </div>
  </div>
);
