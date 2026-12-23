import type { ReactNode } from "react";

import { cn } from "@stll/ui/utils";

type FeatureRowProps = {
  description: string;
  icon: ReactNode;
  /** Pointing at the row, where a picture beside it follows. */
  onPoint?: () => void;
  title: string;
  /** At the row's end, such as the keys that start the feature. */
  trailing?: ReactNode;
};

/** One thing the app does: an icon, a name, and one short line. */
export const FeatureRow = ({
  description,
  icon,
  onPoint,
  title,
  trailing,
}: FeatureRowProps) => (
  <li
    className={cn(
      "flex items-center gap-4",
      onPoint && "hover:bg-accent rounded-xl px-3 py-2.5 transition-colors",
    )}
    onPointerEnter={onPoint}
  >
    <span
      aria-hidden="true"
      className="bg-muted text-foreground grid size-10 shrink-0 place-items-center rounded-xl"
    >
      {icon}
    </span>
    <span className="min-w-0 flex-1">
      <span className="block text-sm font-medium">{title}</span>
      <span className="text-muted-foreground block text-sm text-pretty">
        {description}
      </span>
    </span>
    {trailing}
  </li>
);
