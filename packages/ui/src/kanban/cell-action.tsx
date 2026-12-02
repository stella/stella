import type { ComponentProps } from "react";

import { Button } from "../components/button";
import { PlusIcon } from "../icons";
import { cn } from "../lib/utils";
import { KANBAN_CHROME_ROW_HEIGHT } from "./layout-tokens";

export type KanbanCellActionProps = Omit<
  ComponentProps<typeof Button>,
  "variant"
>;

/** A quiet add-card action on the same row rhythm as the board chrome. */
export const KanbanCellAction = ({
  children,
  className,
  ...props
}: KanbanCellActionProps) => (
  <Button
    className={cn(
      "text-muted-foreground hover:text-foreground gap-1.5 px-3 text-sm",
      KANBAN_CHROME_ROW_HEIGHT,
      "sm:h-9",
      className,
    )}
    data-slot="kanban-cell-action"
    {...props}
    variant="ghost"
  >
    <PlusIcon className="size-3.5" />
    {children}
  </Button>
);
