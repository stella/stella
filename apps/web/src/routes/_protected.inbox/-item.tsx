import { useId } from "react";

import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemTitle,
} from "@stll/ui/list";
import { MatterIcon } from "@stll/ui/matter-icon";
import { TruncatedText } from "@stll/ui/truncated-text";

import { ItemActions } from "@/features/inbox/components/item-actions";
import type { ItemProps } from "@/features/inbox/components/item-actions";
import { ItemDay, ItemReason } from "@/features/inbox/components/item-summary";
import type { InboxItem } from "@/lib/inbox/queries";

const Matter = ({ row }: { row: InboxItem }) =>
  row.matterName && row.workspaceId ? (
    <>
      <MatterIcon
        className="size-4 shrink-0"
        matter={{
          id: row.workspaceId,
          name: row.matterName,
          color: row.matterColor,
        }}
      />
      <TruncatedText>
        <UserText>{row.matterName}</UserText>
      </TruncatedText>
    </>
  ) : null;

export const ItemRow = ({
  open,
  onOpen,
  ...props
}: ItemProps & {
  open: boolean;
  onOpen: (trigger: HTMLButtonElement | null) => void;
}) => {
  const titleId = useId();
  const openRow = () => {
    const title = document.querySelector<HTMLButtonElement>(
      `#${CSS.escape(titleId)}`,
    );
    onOpen(title);
  };
  const { row } = props;
  return (
    <ListItem className="relative" surface={open ? "current" : "pressable"}>
      <ListItemContent>
        <ListItemTitle
          className="max-sm:[-webkit-line-clamp:2]"
          variant="statement"
        >
          <Button
            id={titleId}
            variant="ghost"
            size="inline"
            aria-expanded={open}
            className="static min-w-0 justify-start after:absolute after:inset-0"
            onClick={openRow}
          >
            <span className="text-start">
              <UserText>{row.title}</UserText>
            </span>
          </Button>
        </ListItemTitle>
        <span className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span>
            <ItemReason {...props} />
          </span>
          {row.matterName && (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Matter row={row} />
            </span>
          )}
          <span className="flex flex-wrap gap-2 sm:hidden">
            <ItemDay {...props} />
          </span>
        </span>
      </ListItemContent>
      <ListItemActions>
        <span className="flex gap-2 max-sm:hidden">
          <ItemDay {...props} />
        </span>
        <ItemActions {...props} onOpen={openRow} />
      </ListItemActions>
    </ListItem>
  );
};
