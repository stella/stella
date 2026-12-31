import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ArrowUpDownIcon, Columns3Icon, XIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { Select, SelectItem, SelectPopup, SelectValue } from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";
import { ViewToolbarSelectTrigger } from "@stll/ui/view-toolbar";

import {
  PUBLIC_LAW_TOOLBAR_BUTTON,
  PublicLawResultsToolbarFace,
  PublicLawViewLabel,
  TABLE_CONTENT_MODE_OPTIONS,
} from "@/components/public-law-table/public-law-results-toolbar.pending";
import type {
  PublicLawTableLayout,
  PublicLawTableLayoutUpdate,
} from "@/components/public-law-table/public-law-table-layout.logic";
import { ColumnToggleItems } from "@/components/workspaces/table/column-toggle";
import type { ColumnToggleGroup } from "@/components/workspaces/table/column-toggle";

type PublicLawResultsToolbarProps<TLayout extends PublicLawTableLayout> = {
  /** What the reader can do with the whole result set, drawn last. */
  actions?: ReactNode | undefined;
  /** The columns the reader may show or hide, grouped as they think of them. */
  columnGroups: readonly ColumnToggleGroup[];
  /** The filter popover's own button, drawn first. */
  filters: ReactNode;
  /** Find-in-table: the shared bar, in the place a matter's toolbar keeps it. */
  find: ReactNode;
  layout: TLayout;
  onLayoutChange: (update: PublicLawTableLayoutUpdate<TLayout>) => void;
  /** The order control, or nothing where no order is the reader's to choose. */
  sort?: ReactNode | undefined;
  /** What the list is: a count, or what the query matched. */
  summary?: ReactNode | undefined;
  /**
   * Choices only one table has in its view menu, as menu groups: the decision
   * table's excerpt length.
   */
  viewChoices?: ReactNode | undefined;
};

/**
 * The results toolbar with its controls: the frame the pending view shares,
 * holding the one menu that acts on how the rows are shown.
 */
export const PublicLawResultsToolbar = <TLayout extends PublicLawTableLayout>({
  actions,
  columnGroups,
  filters,
  find,
  layout,
  onLayoutChange,
  sort,
  summary,
  viewChoices,
}: PublicLawResultsToolbarProps<TLayout>) => {
  const t = useTranslations();
  return (
    <PublicLawResultsToolbarFace
      actions={actions}
      filters={filters}
      find={find}
      sort={sort}
      summary={summary}
      view={
        <Menu>
          <MenuTrigger
            aria-label={t("workspaces.views.view")}
            render={
              <Button className="shrink-0" {...PUBLIC_LAW_TOOLBAR_BUTTON} />
            }
          >
            <PublicLawViewLabel>
              {t("workspaces.views.view")}
            </PublicLawViewLabel>
          </MenuTrigger>
          <MenuPopup align="end" className="min-w-56">
            <ViewChoiceGroup
              label={t("workspaces.table.rowHeight")}
              onValueChange={(contentMode) =>
                onLayoutChange((latest) => ({ ...latest, contentMode }))
              }
              options={TABLE_CONTENT_MODE_OPTIONS.map((option) => ({
                label: t(option.labelKey),
                value: option.value,
              }))}
              value={layout.contentMode}
            />
            {viewChoices}
            {columnGroups.length > 0 && (
              <>
                <MenuSeparator />
                <MenuSub>
                  <MenuSubTrigger>
                    <Columns3Icon />
                    <span className="flex-1">{t("common.columns")}</span>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    <ColumnToggleItems
                      groups={columnGroups}
                      hidden={layout.hidden}
                      onChange={(hidden) =>
                        onLayoutChange((latest) => ({ ...latest, hidden }))
                      }
                    />
                  </MenuSubPopup>
                </MenuSub>
              </>
            )}
          </MenuPopup>
        </Menu>
      }
    />
  );
};

type ToolbarChoiceProps<TValue extends string> = {
  /** Already translated. */
  label: string;
  onValueChange: (value: TValue) => void;
  /** Every value the control offers, in order, with its translated label. */
  options: readonly { value: TValue; label: string }[];
  value: TValue;
};

/** One choice in the view menu (row density, an excerpt length). */
export const ViewChoiceGroup = <TValue extends string>({
  label,
  onValueChange,
  options,
  value,
}: ToolbarChoiceProps<TValue>) => (
  <MenuGroup>
    <MenuGroupLabel>{label}</MenuGroupLabel>
    <MenuRadioGroup onValueChange={onValueChange} value={value}>
      {options.map((option) => (
        <MenuRadioItem key={option.value} value={option.value}>
          {option.label}
        </MenuRadioItem>
      ))}
    </MenuRadioGroup>
  </MenuGroup>
);

/**
 * The order of the results, shown as its value. Only a value the options hold
 * is ever handed back.
 */
export const ToolbarSortSelect = <TValue extends string>({
  label,
  onValueChange,
  options,
  value,
}: ToolbarChoiceProps<TValue>) => (
  <Select
    onValueChange={(next: string | null) => {
      const chosen = options.find((option) => option.value === next);
      if (chosen !== undefined) {
        onValueChange(chosen.value);
      }
    }}
    value={value}
  >
    <ViewToolbarSelectTrigger aria-label={label}>
      <ArrowUpDownIcon aria-hidden="true" className="size-3.5" />
      <SelectValue>
        {options.find((option) => option.value === value)?.label}
      </SelectValue>
    </ViewToolbarSelectTrigger>
    <SelectPopup>
      {options.map((option) => (
        <SelectItem key={option.value} value={option.value}>
          {option.label}
        </SelectItem>
      ))}
    </SelectPopup>
  </Select>
);

export type PublicLawFilterChip = {
  /** Stable within the row, so removing one does not remount the rest. */
  id: string;
  /**
   * Which facet the value came from, already translated. Absent for a value
   * that names its own kind, such as a quoted phrase.
   */
  kind?: string;
  value: string;
  onRemove: () => void;
};

/**
 * What the result set is narrowed by, and the way back out of each one. The
 * row exists only while something is on it.
 */
export const PublicLawFilterChips = ({
  chips,
  onClearAll,
}: {
  chips: readonly PublicLawFilterChip[];
  onClearAll: () => void;
}) => {
  const t = useTranslations();
  if (chips.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {chips.map((chip) => (
        <span
          className="border-border bg-muted-subtle inline-flex max-w-full items-center gap-1.5 rounded-md border py-0.5 ps-2 pe-0.5 text-xs"
          key={chip.id}
        >
          {chip.kind !== undefined && (
            <span className="text-muted-foreground shrink-0">{chip.kind}</span>
          )}
          <TruncatedText render={<BidiText as="span" />}>
            {chip.value}
          </TruncatedText>
          <Button
            aria-label={t("caseLaw.filters.remove", { filter: chip.value })}
            className="text-muted-foreground hover:text-foreground size-5 min-h-0 shrink-0 p-0"
            onClick={chip.onRemove}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <XIcon aria-hidden="true" className="size-3" />
          </Button>
        </span>
      ))}
      <Button
        className="text-muted-foreground h-6 min-h-0"
        onClick={onClearAll}
        size="sm"
        type="button"
        variant="ghost"
      >
        {t("common.clearFilters")}
      </Button>
    </div>
  );
};
