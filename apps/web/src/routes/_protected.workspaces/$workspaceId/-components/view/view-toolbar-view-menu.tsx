import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { VIEW_SORTS_MAX } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import {
  ArrowUpDownIcon,
  Columns3Icon,
  ListTreeIcon,
  SlidersHorizontalIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";
import { sortDirectionOf } from "@stll/workspace-ui/column-sort";
import { PropertyIcon } from "@stll/workspace-ui/property-icon";

import { getInternalPropertyId } from "@/components/workspaces/entity-utils";
import { sortDirectionLabels } from "@/components/workspaces/properties/sort-property.logic";
import { ColumnToggleItems } from "@/components/workspaces/table/column-toggle";
import type { ColumnToggleGroup } from "@/components/workspaces/table/column-toggle";
import { resolveDocumentTypeClassifier } from "@/components/workspaces/table/group-columns";
import type { ViewLayoutPatch } from "@/lib/api-contract";
import type { WorkspaceProperty, WorkspaceView } from "@/lib/types";
import {
  usePageNumbersShown,
  usePageNumbersStore,
} from "@/lib/workspaces/page-numbers-store";
import { isPlaybookVerdictProperty } from "@/lib/workspaces/playbook-verdicts";
import {
  usePortraitRevealed,
  usePortraitRevealStore,
} from "@/lib/workspaces/portrait-reveal-store";
import { useTableStore } from "@/lib/workspaces/table-store";
import type { TableViewRef } from "@/lib/workspaces/table-store";
import { isTableView } from "@/lib/workspaces/view-layout";
import { isGroupableProperty } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-view.logic";
import { isGroupedTableView } from "@/routes/_protected.workspaces/$workspaceId/-components/table/pending-table-columns.logic";
import {
  GROUP_BY_NONE_VALUE,
  groupByChoiceLabelKey,
} from "@/routes/_protected.workspaces/$workspaceId/-components/view-grouping-controls.pending";
import { useSortableProperties } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-toolbar-sorts";
import {
  PHONE_LAYOUT_OPTIONS,
  PHONE_LAYOUT_ROWS_CLASS,
  TABLE_CONTENT_MODE_OPTIONS,
  TOOLBAR_WORD_BUTTON,
  ToolbarWordContent,
} from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-toolbar.pending";

type ViewMenuProps = {
  columnGroups: readonly ColumnToggleGroup[];
  onUpdate: (layout: ViewLayoutPatch) => void;
  properties: WorkspaceProperty[];
  view: WorkspaceView;
  workspaceId: string;
};

/** How the view shows its rows: everything that does not change which ones. */
export const ViewMenu = ({
  columnGroups,
  onUpdate,
  properties,
  view,
  workspaceId,
}: ViewMenuProps) => {
  const t = useTranslations();
  const viewRef = { workspaceId, viewId: view.id };
  const revealed = usePortraitRevealed(viewRef);
  const phoneList = isTableView(view) && !isGroupedTableView(view) && !revealed;
  const { type, hiddenProperties } = view.layout;

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            aria-label={t("workspaces.views.view")}
            size={TOOLBAR_WORD_BUTTON.size}
            variant={TOOLBAR_WORD_BUTTON.variant}
          />
        }
      >
        <ToolbarWordContent
          icon={<SlidersHorizontalIcon />}
          label={t("workspaces.views.view")}
        />
      </MenuTrigger>
      <MenuPopup align="start" className="min-w-60">
        {isTableView(view) && !isGroupedTableView(view) && (
          <PhoneLayoutItems revealed={revealed} viewRef={viewRef} />
        )}
        <SortSubmenu
          onUpdate={(sorts) => onUpdate({ type, sorts })}
          properties={properties}
          sorts={view.layout.sorts}
        />
        {isTableView(view) && (
          <GroupSubmenu
            groupByPropertyId={view.layout.groupByPropertyId}
            hideOnPhone={phoneList}
            onChange={(groupByPropertyId) =>
              onUpdate({ type: "table", groupByPropertyId })
            }
            properties={properties}
          />
        )}
        {type !== "filesystem" && (
          <MenuSub>
            <MenuSubTrigger>
              <Columns3Icon />
              <span className="flex-1">{t("common.columns")}</span>
            </MenuSubTrigger>
            <MenuSubPopup>
              <ColumnToggleItems
                groups={columnGroups}
                hidden={hiddenProperties}
                onChange={(next) => onUpdate({ type, hiddenProperties: next })}
              />
            </MenuSubPopup>
          </MenuSub>
        )}
        {isTableView(view) && (
          <div
            className={cn(phoneList && "max-md:portrait:pointer-coarse:hidden")}
          >
            <TableRowItems viewRef={viewRef} />
          </div>
        )}
      </MenuPopup>
    </Menu>
  );
};

/** What a submenu is set to, quiet at the end of its row. */
const SubmenuValue = ({ children }: { children: ReactNode }) => (
  <TruncatedText className="text-muted-foreground max-w-32 ps-4 text-xs">
    {children}
  </TruncatedText>
);

const SortSubmenu = ({
  onUpdate,
  properties,
  sorts,
}: {
  onUpdate: (sorts: WorkspaceView["layout"]["sorts"]) => void;
  properties: WorkspaceProperty[];
  sorts: WorkspaceView["layout"]["sorts"];
}) => {
  const t = useTranslations();
  const sortable = useSortableProperties(properties);
  const directions = sortDirectionLabels((key) => t(key));
  const names = sorts.flatMap((sort) => {
    const property = sortable.find(({ id }) => id === sort.propertyId);
    return property ? [property.name] : [];
  });

  return (
    <MenuSub>
      <MenuSubTrigger>
        <ArrowUpDownIcon />
        <span className="flex-1">{t("common.sort")}</span>
        {names.length > 0 && <SubmenuValue>{names.join(", ")}</SubmenuValue>}
      </MenuSubTrigger>
      <MenuSubPopup className="min-w-56">
        <MenuCheckboxItem
          checked={sorts.length === 0}
          onCheckedChange={() => onUpdate([])}
        >
          {t("common.none")}
        </MenuCheckboxItem>
        <MenuSeparator />
        {sortable.map((property) => {
          const sort = sorts.find(
            ({ propertyId }) => propertyId === property.id,
          );
          return (
            <MenuItem
              // A sorted property turns round; a new one joins the others.
              disabled={sort === undefined && sorts.length >= VIEW_SORTS_MAX}
              key={property.id}
              onClick={() =>
                onUpdate(
                  sort === undefined
                    ? [...sorts, { propertyId: property.id, desc: false }]
                    : sorts.map((candidate) =>
                        candidate === sort
                          ? { ...candidate, desc: !candidate.desc }
                          : candidate,
                      ),
                )
              }
            >
              <PropertyIcon type={property.type} />
              <span className="flex-1">{property.name}</span>
              {sort !== undefined && (
                <SubmenuValue>
                  {directions[property.sortKind][sortDirectionOf(sort.desc)]}
                </SubmenuValue>
              )}
            </MenuItem>
          );
        })}
      </MenuSubPopup>
    </MenuSub>
  );
};

/** The words a table's grouping reads as, or null where there is none. */
export const useTableGroupLabel = (
  groupByPropertyId: string | undefined,
  properties: readonly WorkspaceProperty[],
): string | null => {
  const t = useTranslations();
  if (groupByPropertyId === undefined || groupByPropertyId === "") {
    return null;
  }
  const key = groupByChoiceLabelKey(groupByPropertyId);
  return key === null
    ? (properties.find(({ id }) => id === groupByPropertyId)?.name ??
        t("workspaces.views.selectProperty"))
    : t(key);
};

const GroupSubmenu = ({
  groupByPropertyId,
  hideOnPhone,
  onChange,
  properties,
}: {
  groupByPropertyId: string | undefined;
  hideOnPhone: boolean;
  onChange: (propertyId: string | null) => void;
  properties: WorkspaceProperty[];
}) => {
  const t = useTranslations();
  const label = useTableGroupLabel(groupByPropertyId, properties);
  const eligible = properties.filter(isGroupableProperty);
  // The document type drives the review per type, so it stands first; the
  // playbook verdicts stand last, where they do not drown the others.
  const documentType = resolveDocumentTypeClassifier(eligible);
  const verdicts = eligible.filter((property) =>
    isPlaybookVerdictProperty(property),
  );
  const others = eligible.filter(
    (property) =>
      property !== documentType && !isPlaybookVerdictProperty(property),
  );
  const row = (property: WorkspaceProperty) => (
    <MenuRadioItem key={property.id} value={property.id}>
      {property.name}
    </MenuRadioItem>
  );

  return (
    <MenuSub>
      <MenuSubTrigger
        className={cn(hideOnPhone && "max-md:portrait:pointer-coarse:hidden")}
      >
        <ListTreeIcon />
        <span className="flex-1">{t("workspaces.views.group")}</span>
        {label !== null && <SubmenuValue>{label}</SubmenuValue>}
      </MenuSubTrigger>
      <MenuSubPopup className="min-w-52">
        <MenuRadioGroup
          onValueChange={(next: string) =>
            onChange(next === GROUP_BY_NONE_VALUE ? null : next)
          }
          value={label === null ? GROUP_BY_NONE_VALUE : groupByPropertyId}
        >
          <MenuRadioItem value={GROUP_BY_NONE_VALUE}>
            {t("common.none")}
          </MenuRadioItem>
          <MenuSeparator />
          {documentType !== null && row(documentType)}
          <MenuRadioItem value={getInternalPropertyId("kind")}>
            {t("common.kind")}
          </MenuRadioItem>
          {others.map(row)}
          {verdicts.length > 0 && <MenuSeparator />}
          {verdicts.map(row)}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
};

/** The reader's own settings for a table's rows, kept for this view. */
const TableRowItems = ({ viewRef }: { viewRef: TableViewRef }) => {
  const t = useTranslations();
  const { workspaceId, viewId } = viewRef;
  const mode = useTableStore(
    (s) => s.contentMode[workspaceId]?.[viewId] ?? "tight",
  );
  const pageNumbers = usePageNumbersShown(viewRef);
  const setMode = useTableStore((s) => s.setContentMode);
  const setPageNumbers = usePageNumbersStore((s) => s.setShown);

  return (
    <>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>{t("workspaces.table.rowHeight")}</MenuGroupLabel>
        <MenuRadioGroup
          onValueChange={(next) => setMode(viewRef, next)}
          value={mode}
        >
          {TABLE_CONTENT_MODE_OPTIONS.map((option) => (
            <MenuRadioItem key={option.mode} value={option.mode}>
              {t(option.labelKey)}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuGroup>
      <MenuSeparator />
      <MenuCheckboxItem
        checked={pageNumbers}
        closeOnClick={false}
        onCheckedChange={(next) => setPageNumbers(viewRef, next)}
        variant="switch"
      >
        {t("workspaces.table.pageNumbers")}
      </MenuCheckboxItem>
    </>
  );
};

/** List or table, on a phone held upright; the same choice either way back. */
const PhoneLayoutItems = ({
  revealed,
  viewRef,
}: {
  revealed: boolean;
  viewRef: TableViewRef;
}) => {
  const t = useTranslations();
  const reveal = usePortraitRevealStore((s) => s.reveal);
  const conceal = usePortraitRevealStore((s) => s.conceal);

  return (
    <div className={PHONE_LAYOUT_ROWS_CLASS}>
      <MenuRadioGroup
        onValueChange={(next) =>
          next === "table" ? reveal(viewRef) : conceal(viewRef)
        }
        value={revealed ? "table" : "list"}
      >
        {PHONE_LAYOUT_OPTIONS.map(({ labelKey, value }) => (
          <MenuRadioItem closeOnClick key={value} value={value}>
            {t(labelKey)}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      <MenuSeparator />
    </div>
  );
};
