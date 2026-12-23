import type { ComponentProps, ReactNode } from "react";

import { ListItemActions, ListItemContent, ListItemTitle } from "@stll/ui/list";
import { cn } from "@stll/ui/utils";

type IconRowProps = Omit<ComponentProps<"div">, "title"> & {
  /** What stands at the row's end: a control, the keys that start it, or
   *  nothing. */
  actions: ReactNode;
  /** The lines under the title. */
  children: ReactNode;
  /** The row's icon tile; `null` among rows without one. */
  media: ReactNode;
  title: string;
  titleId?: string;
};

/** The one row a card lists features and permissions in: an icon tile, a
 *  title with its lines, and what stands at its end. Only the end differs
 *  from row to row. */
export const IconRow = ({
  actions,
  children,
  className,
  media,
  title,
  titleId,
  ...props
}: IconRowProps) => (
  <div
    className={cn(
      "flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5",
      className,
    )}
    {...props}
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
