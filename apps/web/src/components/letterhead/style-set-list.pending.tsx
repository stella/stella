import type { ReactNode } from "react";

import { FileTextIcon } from "@stll/ui/icons";
import { LIST_ITEM_ROW_CLASS, ListItemMedia } from "@stll/ui/list-shell";
import { cn } from "@stll/ui/utils";

/** A style set's row: its document tile, name, the line under it and its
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
      trailingLine === "own" && "max-sm:flex-wrap",
    )}
  >
    <ListItemMedia>
      <FileTextIcon />
    </ListItemMedia>
    <div
      className={cn(
        "flex min-w-0 flex-1 flex-col",
        // The line beside the 32px tile and the row's 12px gap.
        trailingLine === "own" && "max-sm:basis-[calc(100%-2.75rem)]",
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
  <span className="bg-muted rounded-full px-2 py-1 text-xs font-medium">
    {children}
  </span>
);
