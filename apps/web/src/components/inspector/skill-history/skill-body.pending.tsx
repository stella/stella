import type { ReactNode } from "react";

import { Skeleton } from "@stll/ui/skeleton";

type SkillBodyPendingProps = {
  /** What a reader hears meanwhile. */
  children?: ReactNode;
  /** The text on its way, which holds the panel at about its height. */
  text?: string;
};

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
      className="invisible px-6 py-4 text-sm leading-relaxed wrap-break-word whitespace-pre-wrap"
    >
      {text}
    </div>
    <div aria-hidden className="absolute inset-x-6 top-4 flex flex-col gap-3">
      <Skeleton className="h-4 w-2/5" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-4 w-3/5" />
    </div>
  </div>
);
