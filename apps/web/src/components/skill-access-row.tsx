import type { ReactNode } from "react";

import { ListItemActions, ListItemContent } from "@stll/ui/list";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

type SkillAccessRowProps = {
  media: ReactNode;
  compact?: boolean;
  below?: ReactNode;
  name: string;
  detail?: ReactNode;
  children: ReactNode;
};

export const SharingRows = ({ children }: { children: ReactNode }) => (
  <ul className="divide-y">{children}</ul>
);

export const SkillAccessRow = ({
  compact = false,
  below,
  media,
  name,
  detail,
  children,
}: SkillAccessRowProps) => {
  const content = (
    <>
      {media}
      <ListItemContent className={cn(compact && "items-start")}>
        {compact ? (
          <TruncatedText className="max-w-full text-sm font-medium">
            <bdi>{name}</bdi>
          </TruncatedText>
        ) : (
          <span className="text-sm font-medium wrap-anywhere">
            <bdi>{name}</bdi>
          </span>
        )}
        {detail !== undefined && detail !== null && (
          <span className="text-muted-foreground text-xs wrap-anywhere">
            {detail}
          </span>
        )}
      </ListItemContent>
      <ListItemActions>{children}</ListItemActions>
    </>
  );
  return (
    <li>
      <div
        className={cn(
          "flex items-center",
          compact ? "min-h-11 gap-2 py-1.5" : "min-h-14 gap-3 py-2.5",
        )}
      >
        {content}
      </div>
      {below}
    </li>
  );
};
