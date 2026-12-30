import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/shallow";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useElementSize } from "@stll/ui/effects-dom";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  LayoutGridIcon,
  ListIcon,
  ListTreeIcon,
  PlusIcon,
  Settings2Icon,
  XIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { SearchField } from "@stll/ui/search-field";
import { Separator } from "@stll/ui/separator";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  CollectionMenuTriggerContent,
  CollectionSortDirectionIcon,
} from "@/components/collection-toolbar.pending";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { queryView } from "@/lib/query-view.logic";
import type { MatterListStatus } from "@/lib/workspaces/archived-matters.logic";
import { useCreateMatterStore } from "@/lib/workspaces/create-matter-store";
import { workspacesRouteOptions } from "@/lib/workspaces/queries";
import type {
  FilterableColumnId,
  MattersColumnId,
  Workspace,
} from "@/lib/workspaces/types";
import {
  ALL_COLUMNS,
  isFilterableColumnId,
  MATTERS_SORT_KEYS,
} from "@/lib/workspaces/types";
import {
  MatterSortContent,
  MattersToolbarShell,
  MatterViewControlContent,
} from "@/routes/_protected.workspaces/-components/matters-toolbar.pending";
import { ColumnFilterFields } from "@/routes/_protected.workspaces/-filters/column-filter-button";
import { useColumnLabels } from "@/routes/_protected.workspaces/-hooks/use-column-labels";
import { useSortLabels } from "@/routes/_protected.workspaces/-hooks/use-sort-labels";
import { useConfigStore } from "@/stores/config-store";

const routeApi = getRouteApi("/_protected");

type MattersToolbarProps = {
  importAction?: React.ReactNode;
  workspaces: readonly Workspace[];
  status: MatterListStatus;
  onStatusChange: (status: MatterListStatus) => void;
  search: string;
  onSearchChange: (value: string) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
};

export const MattersToolbar = ({
  importAction,
  workspaces,
  status,
  onStatusChange,
  search,
  onSearchChange,
  searchRef,
}: MattersToolbarProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [filter, setFilter] = useState<FilterableColumnId | null>(null);
  const [compactMarker, setCompactMarker] = useState<HTMLSpanElement | null>(
    null,
  );
  const viewRef = useRef<HTMLButtonElement>(null);
  const columnLabels = useColumnLabels();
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
      grouping={
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="xs"
                aria-label={
                  config.groupBy === "none"
                    ? t("workspaces.noGrouping")
                    : t("workspaces.byClient")
                }
                variant={config.groupBy === "client" ? "secondary" : "ghost"}
              />
            }
          >
            <MatterViewControlContent
              icon={<ListTreeIcon />}
              label={
                config.groupBy === "none"
                  ? t("workspaces.noGrouping")
                  : t("workspaces.byClient")
              }
            />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>{t("workspaces.views.groupBy")}</MenuGroupLabel>
              <MenuItem onClick={() => update({ groupBy: "none" })}>
                <span className="flex-1">{t("workspaces.noGrouping")}</span>
                {config.groupBy === "none" && (
                  <CheckIcon className="text-primary size-3" />
                )}
              </MenuItem>
              <MenuItem onClick={() => update({ groupBy: "client" })}>
                <span className="flex-1">{t("workspaces.byClient")}</span>
                {config.groupBy === "client" && (
                  <CheckIcon className="text-primary size-3" />
                )}
              </MenuItem>
            </MenuGroup>
          </MenuPopup>
        </Menu>
      }
      layout={
        <>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="xs"
                  ref={viewRef}
                  aria-label={t("workspaces.views.view")}
                  variant="ghost"
                />
              }
            >
              {/* The menu is portalled. Follow the table’s container query even while the menu is open. */}
              <span
                ref={setCompactMarker}
                aria-hidden="true"
                className="pointer-events-none absolute hidden size-px @max-3xl/matters-page:block"
              />
              <MatterViewControlContent
                icon={<Settings2Icon />}
                label={t("workspaces.views.view")}
              />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => update({ viewMode: "table" })}>
                <ListIcon />
                <span className="flex-1">
                  {t("workspaces.views.layouts.table")}
                </span>
                {config.viewMode === "table" && <CheckIcon />}
              </MenuItem>
              <MenuItem onClick={() => update({ viewMode: "grid" })}>
                <LayoutGridIcon />
                <span className="flex-1">
                  {t("workspaces.views.layouts.grid")}
                </span>
                {config.viewMode === "grid" && <CheckIcon />}
              </MenuItem>
              <Separator className="my-1" />
              <MenuSub>
                <MenuSubTrigger>{t("workspaces.views.filter")}</MenuSubTrigger>
                <MenuSubPopup>
                  {ALL_COLUMNS.filter(isFilterableColumnId).map((id) => (
                    <MenuItem key={id} onClick={() => setFilter(id)}>
                      {columnLabels[id]}
                    </MenuItem>
                  ))}
                </MenuSubPopup>
              </MenuSub>
              {config.viewMode === "table" && (
                <ColumnsGroup
                  marker={compactMarker}
                  grouped={config.groupBy === "client"}
                />
              )}
            </MenuPopup>
          </Menu>
          <Dialog
            open={filter !== null}
            onOpenChange={(open) => {
              if (!open) {
                setFilter(null);
              }
            }}
          >
            <DialogPopup finalFocus={viewRef} className="max-w-sm">
              {filter !== null && (
                <>
                  <DialogHeader>
                    <DialogTitle>{columnLabels[filter]}</DialogTitle>
                  </DialogHeader>
                  <DialogPanel className="flex justify-center">
                    <ColumnFilterFields
                      columnId={filter}
                      workspaces={workspaces}
                    />
                  </DialogPanel>
                </>
              )}
            </DialogPopup>
          </Dialog>
        </>
      }
      queryChip={
        search.trim() !== "" && (
          <div className="px-2 pt-2 group-has-[[data-slot=input-group]:focus-within]/matters:hidden @lg/matters:hidden">
            <Button
              size="chip"
              variant="secondary"
              aria-label={t("common.clearSearch")}
              onClick={() => {
                // The chip leaves with the search, so the focus moves on.
                searchRef.current?.focus();
                onSearchChange("");
              }}
            >
              <TruncatedText dir="auto">{search}</TruncatedText>
              <XIcon />
            </Button>
          </div>
        )
      }
      search={
        <SearchField
          aria-label={t("common.search")}
          clearLabel={t("common.clearSearch")}
          // Narrow, the field is a magnifier button: the input lies unseen over
          // the whole of it, so a tap anywhere on the icon lands on the input.
          // The group then keeps the height of the `xs` buttons beside it itself.
          groupClassName="w-full min-w-0 @max-lg/matters:not-focus-within:min-h-7 @max-lg/matters:not-focus-within:[&_input]:absolute @max-lg/matters:not-focus-within:[&_input]:inset-0 @max-lg/matters:not-focus-within:[&_input]:size-full @max-lg/matters:not-focus-within:[&_input]:opacity-0 @max-lg/matters:not-focus-within:[&_[data-align=inline-end]]:hidden"
          title={t("common.search")}
          onKeyDown={(event) => {
            if (event.key === "Escape" && search === "") {
              event.currentTarget.blur();
            }
          }}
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
            <MatterSortContent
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
          </MenuPopup>
        </Menu>
      }
      status={
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="ghost" />}>
            <CollectionMenuTriggerContent
              label={
                <>
                  {status === WORKSPACE_STATUS.archived
                    ? t("memory.views.archived")
                    : t("common.active")}{" "}
                  {format.number(workspaces.length)}
                </>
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
        <MatterViewControlContent
          icon={<PlusIcon />}
          label={t("common.newMatter")}
        />
      </Button>
    </>
  );
};

const ColumnsGroup = ({
  marker,
  grouped,
}: {
  marker: HTMLSpanElement | null;
  grouped: boolean;
}) => {
  const compact = (useElementSize(marker)?.width ?? 0) > 0;
  const available = ALL_COLUMNS.filter((id) =>
    compact
      ? id === "lastActivityAt" || id === (grouped ? "entityCount" : "client")
      : !grouped || id !== "client",
  );
  const t = useTranslations();
  const columnLabels = useColumnLabels();

  return (
    <MenuGroup>
      <MenuGroupLabel>{t("common.columns")}</MenuGroupLabel>
      {available.map((id) => (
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
