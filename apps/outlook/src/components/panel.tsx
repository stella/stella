import type { PropsWithChildren, ReactNode } from "react";

import { cn } from "@stll/ui/lib/utils";
import {
  ListGroup,
  ListGroupAction,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
} from "@stll/ui/list";

import type { translator } from "@/i18n";

export type Translate = typeof translator;

/** A titled group of the task pane, with an optional action at its end. */
export const Panel = ({
  action,
  children,
  title,
}: PropsWithChildren<{ action?: ReactNode; title: ReactNode }>) => (
  <ListGroup>
    <ListGroupHeader className="min-h-7 items-center">
      <ListGroupHeading>
        <ListGroupTitle>{title}</ListGroupTitle>
      </ListGroupHeading>
      {action === undefined ? null : (
        <ListGroupAction>{action}</ListGroupAction>
      )}
    </ListGroupHeader>
    {children}
  </ListGroup>
);

/** The place of a row's mark. Every row has one, so every text in the pane
 *  starts on one edge. */
export const RowMark = ({ children }: { children?: ReactNode }) => (
  <span className="text-muted-foreground grid size-6 shrink-0 place-items-center">
    {children}
  </span>
);

type PaneRowProps = PropsWithChildren<{
  /** The one button at the row's end. */
  action?: ReactNode;
  className?: string;
  mark: ReactNode;
  /** A quieter line under the text. */
  note?: ReactNode;
  /** Set where the text answers something the person did. */
  role?: "alert" | "status";
}>;

/** One fact of the pane as a row: its mark, its text, and what to do. */
export const PaneRow = ({
  action,
  children,
  className,
  mark,
  note,
  role,
}: PaneRowProps) => (
  <ListItem className={cn("px-3", className)}>
    <RowMark>{mark}</RowMark>
    <ListItemContent role={role}>
      <span className="text-sm text-pretty wrap-anywhere">{children}</span>
      {note === undefined || note === null ? null : (
        <span className="text-muted-foreground text-xs text-pretty wrap-anywhere">
          {note}
        </span>
      )}
    </ListItemContent>
    {action === undefined || action === null ? null : (
      <ListItemActions>{action}</ListItemActions>
    )}
  </ListItem>
);
