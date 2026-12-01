import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import type { KanbanGroup } from "@stll/ui/kanban";
import type { MatterIdentity } from "@stll/ui/matter-icon";

import { MatterRef } from "@/components/matter-ref";
import { SelectColorIcon } from "@/components/workspaces/properties/shared";
import {
  TableGroupCountPending,
  TableGroupHeaderBand,
  TableGroupHeaderLine,
} from "@/components/workspaces/table/group-header.pending";

type GroupHeaderProps = {
  group: KanbanGroup;
  matter?: MatterIdentity | undefined;
  collapsed: boolean;
  empty: boolean;
  loading: boolean;
  onToggle: () => void;
  loadedCount: number;
  totalCount: number | null;
};

export const TableGroupHeader = ({
  group,
  matter,
  collapsed,
  empty,
  loading,
  onToggle,
  loadedCount,
  totalCount,
}: GroupHeaderProps) => {
  const t = useTranslations();
  const count = totalCount ?? loadedCount;

  const toggle = {
    "aria-expanded": empty ? undefined : !collapsed,
    disabled: empty,
    disabledReason: t("workspaces.emptyGroup"),
    onClick: empty ? undefined : onToggle,
    variant: "plain",
  } as const;
  const line = (
    <TableGroupHeaderLine
      collapsed={collapsed}
      colorIcon={
        group.optionColor !== undefined && (
          <SelectColorIcon className="size-3.5" color={group.optionColor} />
        )
      }
      tallySlot={
        loading ? (
          <TableGroupCountPending />
        ) : (
          t("workspaces.views.groupItemCount", { count })
        )
      }
      empty={empty}
      label={matter ? <MatterRef matter={matter} /> : group.label}
      renderChevron={
        matter &&
        ((icon) => (
          <Button aria-label={matter.name} {...toggle}>
            {icon}
          </Button>
        ))
      }
    />
  );

  return (
    <TableGroupHeaderBand empty={empty}>
      {matter ? (
        line
      ) : (
        <Button className="flex min-w-0 flex-1" {...toggle}>
          {line}
        </Button>
      )}
    </TableGroupHeaderBand>
  );
};
