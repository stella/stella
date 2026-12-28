import type { ReactNode } from "react";

import { ListItem, ListItemActions, ListItemContent } from "@stll/ui/list";

type SkillAccessRowProps = {
  media: ReactNode;
  flush?: boolean;
  below?: ReactNode;
  name: string;
  detail?: ReactNode;
  children: ReactNode;
};

export const SharingRows = ({ children }: { children: ReactNode }) => (
  <ul className="divide-y">{children}</ul>
);

export const SkillAccessRow = ({
  flush = false,
  below,
  media,
  name,
  detail,
  children,
}: SkillAccessRowProps) => {
  const content = (
    <>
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
    </>
  );
  return flush ? (
    <li>
      <div className="flex min-h-14 items-center gap-3 py-2.5">{content}</div>
      {below}
    </li>
  ) : (
    <ListItem>{content}</ListItem>
  );
};
