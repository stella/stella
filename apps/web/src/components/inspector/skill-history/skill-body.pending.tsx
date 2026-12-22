import type { ReactNode } from "react";

import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

type SkillBodyPendingProps = {
  /** What a reader hears meanwhile. */
  children?: ReactNode;
  /** The text on its way, which holds the panel at about its height. */
  text?: string;
};

/** Where the editor starts its text. */
const TEXT_INSET_CLASS = "px-7 py-11 sm:px-12";

/** A skill's instructions before the editor stands. */
export const SkillBodyPending = ({
  children,
  text = "",
}: SkillBodyPendingProps) => (
  <div
    className="relative min-h-64 flex-1 overflow-hidden pb-40"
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
        "absolute inset-x-0 top-0 flex flex-col gap-3",
        TEXT_INSET_CLASS,
      )}
    >
      <Skeleton className="h-4 w-2/5" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-4 w-3/5" />
    </div>
  </div>
);
