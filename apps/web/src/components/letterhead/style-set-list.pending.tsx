import type { ReactNode } from "react";

import { LIST_ITEM_ROW_CLASS } from "@stll/ui/list-shell";
import { cn } from "@stll/ui/utils";

export const BUILT_IN_STYLE_NAME = "stella";

/** A style set's row: its name, the line under it and its
 *  actions. */
export const StyleSetRow = ({
  description,
  name,
  trailing,
  trailingLine = "shared",
}: {
  description: ReactNode;
  name: ReactNode;
  trailing: ReactNode;
  /** Where a phone puts the actions: beside the words, or on a line of their
   *  own under them. */
  trailingLine?: "own" | "shared" | undefined;
}) => (
  <li
    className={cn(
      LIST_ITEM_ROW_CLASS,
      "py-3",
      trailingLine === "own" && "max-sm:flex-wrap",
    )}
  >
    <div
      className={cn(
        "flex min-w-0 flex-1 flex-col gap-1",
        trailingLine === "own" && "max-sm:basis-full",
      )}
    >
      {name}
      {description}
    </div>
    {trailing}
  </li>
);

/** The default badge on the stella style's row. */
export const StyleSetDefaultBadge = ({ children }: { children: ReactNode }) => (
  <span className="bg-muted rounded-md px-2 py-1 text-xs font-medium">
    {children}
  </span>
);
