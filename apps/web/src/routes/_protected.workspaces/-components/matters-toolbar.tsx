import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/shallow";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { Button } from "@stll/ui/button";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  LayoutGridIcon,
  ListIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@stll/ui/menu";
import { SearchField } from "@stll/ui/search-field";
import { Separator } from "@stll/ui/separator";

import {
  COLLECTION_SEARCH_FIELD_CLASS,
  CollectionCreateContent,
  CollectionMenuTriggerContent,
  CollectionSortChipContent,
  CollectionSortDirectionIcon,
} from "@/components/collection-toolbar.pending";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { queryView } from "@/lib/query-view.logic";
import type { MatterListStatus } from "@/lib/workspaces/archived-matters.logic";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { workspacesRouteOptions } from "@/lib/workspaces/queries";
import type { MattersColumnId } from "@/lib/workspaces/types";
import { ALL_COLUMNS, MATTERS_SORT_KEYS } from "@/lib/workspaces/types";
import {
  MattersLayoutToggleContent,
  MattersToolbarShell,
} from "@/routes/_protected.workspaces/-components/matters-toolbar.pending";
import { useColumnLabels } from "@/routes/_protected.workspaces/-hooks/use-column-labels";
import { useSortLabels } from "@/routes/_protected.workspaces/-hooks/use-sort-labels";
import { useConfigStore } from "@/stores/config-store";

const routeApi = getRouteApi("/_protected");

type MattersToolbarProps = {
  importAction?: React.ReactNode;
  status: MatterListStatus;
  onStatusChange: (status: MatterListStatus) => void;
  search: string;
  onSearchChange: (value: string) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
};

export const MattersToolbar = ({
  importAction,
  status,
  onStatusChange,
  search,
  onSearchChange,
  searchRef,
}: MattersToolbarProps) => {
  const t = useTranslations();
  const sortLabels = useSortLabels();
  const config = useConfigStore(useShallow((s) => s.matters));
  const update = useConfigStore((s) => s.updateMatters);

  return (
    <MattersToolbarShell
      create={
        <>
          {importAction}
          <CreateMatterPopover />
        </>
      }
      layout={
        <Button
          onClick={() =>
            update({
              viewMode: config.viewMode === "grid" ? "table" : "grid",
            })
          }
          size="xs"
          title={
            config.viewMode === "grid"
              ? t("workspaces.views.layouts.table")
              : t("workspaces.views.layouts.grid")
          }
          variant="ghost"
        >
          <MattersLayoutToggleContent
            icon={
              config.viewMode === "grid" ? <ListIcon /> : <LayoutGridIcon />
            }
            label={
              config.viewMode === "grid"
                ? t("workspaces.views.layouts.table")
                : t("workspaces.views.layouts.grid")
            }
          />
        </Button>
      }
      search={
        <SearchField
          aria-label={t("common.search")}
          clearLabel={t("common.clearSearch")}
          groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
          onValueChange={onSearchChange}
          placeholder={t("common.search")}
          ref={searchRef}
          size="sm"
          value={search}
        />
      }
      sort={
        <Menu>
          <MenuTrigger
            render={
              <Button
                aria-label={t("common.sort")}
                size="xs"
                title={t("common.sort")}
                variant="ghost"
              />
            }
          >
            <CollectionSortChipContent
              direction={<CollectionSortDirectionIcon desc={config.sortDesc} />}
              label={sortLabels[config.sortKey]}
            />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>{t("common.sort")}</MenuGroupLabel>
              {MATTERS_SORT_KEYS.map((key) => (
                <MenuItem
                  key={key}
                  onClick={() => {
                    if (config.sortKey === key) {
                      update({ sortDesc: !config.sortDesc });
                    } else {
                      update({ sortKey: key, sortDesc: true });
                    }
                  }}
                >
                  <span className="flex-1">{sortLabels[key]}</span>
                  {config.sortKey === key &&
                    (config.sortDesc ? (
                      <ArrowDownIcon className="text-primary size-3" />
                    ) : (
                      <ArrowUpIcon className="text-primary size-3" />
                    ))}
                </MenuItem>
              ))}
            </MenuGroup>

            <Separator className="my-1" />

            <MenuGroup>
              <MenuGroupLabel>{t("workspaces.views.groupBy")}</MenuGroupLabel>
              <MenuItem onClick={() => update({ groupBy: "none" })}>
                <span className="flex-1">{t("workspaces.noGrouping")}</span>
                {config.groupBy === "none" && (
                  <CheckIcon className="text-primary size-3" />
                )}
              </MenuItem>
              <MenuItem onClick={() => update({ groupBy: "client" })}>
                <span className="flex-1">{t("workspaces.parties.client")}</span>
                {config.groupBy === "client" && (
                  <CheckIcon className="text-primary size-3" />
                )}
              </MenuItem>
            </MenuGroup>

            {config.viewMode === "table" && (
              <>
                <Separator className="my-1" />
                <ColumnsGroup />
              </>
            )}
          </MenuPopup>
        </Menu>
      }
      status={
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="ghost" />}>
            <CollectionMenuTriggerContent
              label={
                status === WORKSPACE_STATUS.archived
                  ? t("memory.views.archived")
                  : t("common.active")
              }
            />
          </MenuTrigger>
          <MenuPopup>
            <MenuItem onClick={() => onStatusChange("active")}>
              {t("common.active")}
              {status === WORKSPACE_STATUS.active && <CheckIcon />}
            </MenuItem>
            <MenuItem onClick={() => onStatusChange(WORKSPACE_STATUS.archived)}>
              {t("memory.views.archived")}
              {status === WORKSPACE_STATUS.archived && <CheckIcon />}
            </MenuItem>
          </MenuPopup>
        </Menu>
      }
    />
  );
};

const CreateMatterPopover = () => {
  const t = useTranslations();
  const canCreate = usePermissions({ workspace: ["create"] });
  const activeOrganizationId = routeApi.useRouteContext({
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const dataQuery = useQuery(workspacesRouteOptions(activeOrganizationId));
  const dataView = queryView(dataQuery);
  const data = dataView.type === "items" ? dataView.items : undefined;
  const openCreateMatter = useCreateMatterStore((s) => s.openDialog);

  if (!canCreate) {
    return null;
  }
  if (!data) {
    // While the list loads the button's place stays empty, as the toolbar's
    // loading face leaves it: a loading line here would push nothing but
    // reads as the page still loading after it has.
    return dataView.type === "pending" ? null : (
      <QueryViewFeedback view={dataView} />
    );
  }

  if (!data.creationCapacity.canCreate) {
    return null;
  }

  return (
    <>
      <QueryViewFeedback view={dataView} />
      <Button
        aria-label={t("common.newMatter")}
        onClick={(event) => openCreateMatter({ opener: event.currentTarget })}
        size="xs"
        title={t("common.newMatter")}
      >
        <CollectionCreateContent label={t("common.newMatter")} />
      </Button>
    </>
  );
};

const ColumnsGroup = () => {
  const t = useTranslations();
  const columnLabels = useColumnLabels();

  return (
    <MenuGroup>
      <MenuGroupLabel>{t("common.columns")}</MenuGroupLabel>
      {ALL_COLUMNS.map((id) => (
        <ColumnToggleItem id={id} key={id} label={columnLabels[id]} />
      ))}
    </MenuGroup>
  );
};

type ColumnToggleItemProps = {
  id: MattersColumnId;
  label: string;
};

const ColumnToggleItem = ({ id, label }: ColumnToggleItemProps) => {
  const hidden = useConfigStore((s) => s.matters.hiddenColumns).includes(id);
  const toggle = useConfigStore((s) => s.toggleMattersColumn);

  return (
    <MenuItem onClick={() => toggle(id)}>
      <span className="flex-1">{label}</span>
      {!hidden && <CheckIcon className="text-primary size-3" />}
    </MenuItem>
  );
};
