import type { ComponentProps, ReactNode } from "react";

import { cn } from "../lib/utils";
import { ListItemActions, ListItemContent, ListItemTitle } from "./list";

type IconRowProps = Omit<
  ComponentProps<"div">,
  "className" | "onPointerEnter" | "title"
> & {
  /** What stands at the row's end: a control, the keys that start it, or
   *  nothing. */
  actions: ReactNode;
  /** The lines under the title. */
  children: ReactNode;
  /** The row's icon tile; `null` among rows without one. */
  media: ReactNode;
  /** Pointing at the row, where a picture beside the list follows it. */
  onPoint?: (() => void) | undefined;
  title: string;
  titleId?: string;
};

/** The one row a card lists features, apps and permissions in: an icon tile,
 *  a title with its lines, and what stands at its end. Only the end differs
 *  from row to row. */
export const IconRow = ({
  actions,
  children,
  media,
  onPoint,
  title,
  titleId,
  ...props
}: IconRowProps) => (
  <div
    {...props}
    className={cn(
      "flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5",
      onPoint && "hover:bg-accent",
    )}
    onPointerEnter={onPoint}
  >
    {media}
    <ListItemContent className="min-w-40 basis-40">
      <ListItemTitle id={titleId} variant="statement">
        {title}
      </ListItemTitle>
      {children}
    </ListItemContent>
    {actions === null ? null : (
      <ListItemActions className="ms-auto">{actions}</ListItemActions>
    )}
  </div>
);
