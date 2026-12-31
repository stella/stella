import type { ComponentType, ReactNode } from "react";

import {
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";

/**
 * One thing an app gets, in plain words. The line is never cut: it is what the
 * person agrees to.
 */
export const PermissionRow = ({
  control,
  icon: Icon,
  line,
  title,
}: {
  /** The switch, where the permission can be left out. */
  control?: ReactNode;
  icon: ComponentType;
  line: ReactNode;
  title: string;
}) => (
  <ListItem data-slot="permission-row">
    <ListItemMedia>
      <Icon />
    </ListItemMedia>
    <ListItemContent>
      <ListItemTitle>{title}</ListItemTitle>
      <span className="text-muted-foreground text-xs text-pretty wrap-break-word">
        {line}
      </span>
    </ListItemContent>
    {control !== undefined && <ListItemActions>{control}</ListItemActions>}
  </ListItem>
);
