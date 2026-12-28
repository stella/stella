import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { FilterIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { cn } from "@stll/ui/utils";

import type {
  DateFilter,
  FilterableColumnId,
  LeadFilter,
  NumericFilter,
  Workspace,
} from "@/lib/workspaces/types";
import { ClientFilterPopover } from "@/routes/_protected.workspaces/-filters/client-filter-popover";
import { DateFilterPopover } from "@/routes/_protected.workspaces/-filters/date-filter-popover";
import { ItemsFilterPopover } from "@/routes/_protected.workspaces/-filters/items-filter-popover";
import { TeamFilterPopover } from "@/routes/_protected.workspaces/-filters/team-filter-popover";
import { useConfigStore } from "@/stores/config-store";

type ColumnFilterButtonProps = {
  columnId: FilterableColumnId;

  workspaces: readonly Workspace[];
};

export const ColumnFilterButton = ({
  columnId,

  workspaces,
}: ColumnFilterButtonProps) => {
  const t = useTranslations();
  const filters = useConfigStore((s) => s.matters.filters);
  const isActive = (() => {
    switch (columnId) {
      case "client":
        return (filters.client?.length ?? 0) > 0;
      case "team":
        return (filters.team?.length ?? 0) > 0 || filters.lead !== undefined;
      case "entityCount":
        return filters.entityCount !== undefined;
      case "lastActivityAt":
        return filters.lastActivityAt !== undefined;
      case "createdAt":
        return filters.createdAt !== undefined;
      default: {
        columnId satisfies never;
        return panic(`Unhandled column id: ${String(columnId)}`);
      }
    }
  })();

  return (
    <Popover>
      <PopoverTrigger
        aria-label={t("common.filter")}
        render={
          <Button
            aria-label={t("common.filter")}
            className={cn(
              "opacity-0 transition-opacity",
              "group-hover/header:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
              isActive && "opacity-100",
            )}
            size="icon-2xs"
            variant="muted"
          />
        }
        tooltip={t("common.filter")}
      >
        {/* Full opacity: Button dims an unmarked glyph to 80%, which would
            fade the small header glyph against the column label. */}
        <FilterIcon
          className={cn(
            "size-3 opacity-100",
            isActive && "fill-primary stroke-primary text-primary",
          )}
        />
      </PopoverTrigger>
      <PopoverPopup align="start">
        <ColumnFilterFields columnId={columnId} workspaces={workspaces} />
      </PopoverPopup>
    </Popover>
  );
};

export const ColumnFilterFields = ({
  columnId,
  workspaces,
}: ColumnFilterButtonProps) => {
  const filters = useConfigStore((s) => s.matters.filters);
  const setFilter = useConfigStore((s) => s.setMattersFilter);
  const clearFilter = useConfigStore((s) => s.clearMattersFilter);

  const setOrClear = <K extends keyof typeof filters>(
    key: K,
    value: (typeof filters)[K] | undefined,
  ) => {
    if (value === undefined) {
      clearFilter(key);
    } else {
      setFilter(key, value);
    }
  };

  return (
    <>
      {" "}
      {columnId === "client" && (
        <ClientFilterPopover
          onChange={(v) => setOrClear("client", v)}
          value={filters.client}
          workspaces={workspaces}
        />
      )}
      {columnId === "team" && (
        <TeamFilterPopover
          leadValue={filters.lead}
          onLeadChange={(v: LeadFilter | undefined) => setOrClear("lead", v)}
          onTeamChange={(v) => setOrClear("team", v)}
          teamValue={filters.team}
          workspaces={workspaces}
        />
      )}
      {columnId === "entityCount" && (
        <ItemsFilterPopover
          onChange={(v: NumericFilter | undefined) =>
            setOrClear("entityCount", v)
          }
          value={filters.entityCount}
        />
      )}
      {columnId === "lastActivityAt" && (
        <DateFilterPopover
          onChange={(v: DateFilter | undefined) =>
            setOrClear("lastActivityAt", v)
          }
          value={filters.lastActivityAt}
        />
      )}
      {columnId === "createdAt" && (
        <DateFilterPopover
          onChange={(v: DateFilter | undefined) => setOrClear("createdAt", v)}
          value={filters.createdAt}
        />
      )}
    </>
  );
};
