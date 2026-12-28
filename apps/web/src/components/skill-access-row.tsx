import type { ReactNode } from "react";

import { ListItem, ListItemActions, ListItemContent } from "@stll/ui/list";

type SkillAccessRowProps = {
  media: ReactNode;
  name: string;
  detail?: ReactNode;
  children: ReactNode;
};

export const SkillAccessRow = ({
  media,
  name,
  detail,
  children,
}: SkillAccessRowProps) => (
  <ListItem>
    {media}
    <ListItemContent>
      <span className="text-sm font-medium wrap-anywhere">
        <bdi>{name}</bdi>
      </span>
      {detail !== undefined && detail !== null && (
        <span className="text-muted-foreground text-xs wrap-anywhere">
          {detail}
        </span>
      )}
    </ListItemContent>
    <ListItemActions>{children}</ListItemActions>
  </ListItem>
);
