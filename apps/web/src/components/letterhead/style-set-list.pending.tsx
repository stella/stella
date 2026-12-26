import type { ReactNode } from "react";

import { FileTextIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

/** The list of style sets. */
export const StyleSetList = ({ children }: { children: ReactNode }) => (
  <ul className="divide-y" data-slot="style-set-list">
    {children}
  </ul>
);

/** A style set's row: its document tile, name, the line under it and its
 *  actions. */
export const StyleSetRow = ({
  description,
  name,
  placeholder = false,
  trailing,
  trailingLine = "shared",
}: {
  description: ReactNode;
  name: ReactNode;
  /** A row standing in for one that loads: hidden from assistive tech. */
  placeholder?: boolean | undefined;
  trailing: ReactNode;
  /** Where a phone puts the actions: beside the words, or on a line of their
   *  own under them. */
  trailingLine?: "own" | "shared" | undefined;
}) => (
  <li
    aria-hidden={placeholder || undefined}
    className={cn(
      "flex items-center gap-3 px-6 py-4",
      trailingLine === "own" && "max-sm:flex-wrap",
    )}
  >
    <div className="bg-muted hidden size-10 shrink-0 items-center justify-center rounded-lg sm:flex">
      <FileTextIcon className="text-muted-foreground size-5" />
    </div>
    <div
      className={cn(
        "flex min-w-0 flex-1 flex-col",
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
  <span className="bg-muted rounded-full px-2 py-1 text-xs font-medium">
    {children}
  </span>
);
