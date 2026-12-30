import type { ReactNode } from "react";
import { useState } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ChoiceFace } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { Label } from "@stll/ui/label";
import {
  Popover,
  PopoverPanel,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";
import { InlineSkeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  FACET_SECTION_LIMIT,
  facetSectionView,
  formatFacetCount,
} from "@/components/public-law-table/public-law-facets.logic";
import type {
  FacetItem,
  FacetSourceBucket,
} from "@/components/public-law-table/public-law-facets.logic";
import {
  PUBLIC_LAW_TOOLBAR_BUTTON,
  PublicLawFiltersLabel,
} from "@/components/public-law-table/public-law-results-toolbar.pending";
import { useFormatter } from "@/i18n/formatting-context";

type PublicLawFilterPopoverProps = {
  /** How many filters are on; drawn on the button, so a short list is explained. */
  activeFilterCount: number;
  /** The sections, drawn in order: a table's own facets. */
  children: ReactNode;
};

/**
 * Refinement behind one button, so the results keep the width and the search
 * box keeps the page. Every section shows what the corpus actually holds, and
 * the reader's own choice stays visible even once the counts stop reporting
 * it.
 *
 * Nothing here is only in the popover: the button carries the count and the
 * chips under the box name each filter and take it back out, so a reader who
 * never opens this still knows what narrows the list.
 */
export const PublicLawFilterPopover = ({
  activeFilterCount,
  children,
}: PublicLawFilterPopoverProps) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <Popover>
      <PopoverTrigger
        render={<Button className="shrink-0" {...PUBLIC_LAW_TOOLBAR_BUTTON} />}
      >
        <PublicLawFiltersLabel
          badge={
            activeFilterCount > 0 ? format.number(activeFilterCount) : null
          }
        >
          {t("common.filters")}
        </PublicLawFiltersLabel>
      </PopoverTrigger>
      <PopoverPanel
        align="start"
        className="w-72 max-w-[calc(100vw-2rem)]"
        contentClassName="gap-5"
      >
        {/* The trigger names the button, not the portaled popup. */}
        <PopoverTitle className="sr-only">{t("common.filters")}</PopoverTitle>
        {children}
      </PopoverPanel>
    </Popover>
  );
};

export const FilterSectionHeading = ({ children }: { children: ReactNode }) => (
  <Heading className="mb-2" level={3} tone="muted" variant="note">
    {children}
  </Heading>
);

type FacetSectionProps = {
  buckets: readonly FacetSourceBucket[];
  /**
   * Already translated. A `TranslationKey` prop would hand `t()` the whole
   * key union at this call site, which costs more to instantiate than the
   * section is worth.
   */
  heading: string;
  /** How many items show before "Show all"; the shared default otherwise. */
  limit?: number | undefined;
  /** The radio group's name: unique per popover. */
  name: string;
  onSelect: (value: string | undefined) => void;
  selectedValue: string | undefined;
};

/** One facet as a single-choice section; drawn only while it has a choice. */
export const FacetSection = ({
  buckets,
  heading,
  limit = FACET_SECTION_LIMIT,
  name,
  onSelect,
  selectedValue,
}: FacetSectionProps) => {
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const { hiddenCount, items } = facetSectionView({
    buckets,
    expanded,
    limit,
    selectedValue,
  });
  if (items.length === 0) {
    return null;
  }

  return (
    <section>
      <FilterSectionHeading>{heading}</FilterSectionHeading>
      <FacetOptions
        groupLabel={heading}
        items={items}
        name={name}
        onSelect={onSelect}
        selectedValue={selectedValue}
      />
      {hiddenCount > 0 && (
        <ShowAllButton onClick={() => setExpanded(true)}>
          {t("common.showAll")}
        </ShowAllButton>
      )}
    </section>
  );
};

export const ShowAllButton = ({
  children,
  onClick,
}: {
  children: ReactNode;
  onClick: () => void;
}) => (
  <Button
    className="-mx-2 min-h-11"
    onClick={onClick}
    size="xs"
    variant="muted"
  >
    {children}
  </Button>
);

/**
 * One choice out of a section. Native radios, so the group is a group to a
 * screen reader and arrow keys move through it without a roving-tabindex
 * imitation; clicking the chosen one again clears the filter, which a radio
 * group alone cannot express.
 */
export const FacetOptions = ({
  groupLabel,
  items,
  name,
  onSelect,
  selectedValue,
}: {
  groupLabel: string;
  items: readonly FacetItem[];
  name: string;
  onSelect: (value: string | undefined) => void;
  selectedValue: string | undefined;
}) => {
  const format = useFormatter();

  return (
    <ul aria-label={groupLabel} className="flex flex-col">
      {items.map((item) => {
        const checked = item.value === selectedValue;
        return (
          <li key={item.value}>
            <Label className="text-xs" variant="choice">
              <input
                checked={checked}
                className="accent-primary size-3.5 shrink-0"
                name={name}
                onChange={() => onSelect(item.value)}
                onClick={() => {
                  if (checked) {
                    onSelect(undefined);
                  }
                }}
                type="radio"
                value={item.value}
              />
              <TruncatedText
                className={cn(
                  "flex-1",
                  checked ? "text-foreground font-medium" : "text-foreground",
                )}
                render={<BidiText as="span" />}
              >
                {item.label}
              </TruncatedText>
              {item.count !== null && (
                <bdi className="text-muted-foreground text-2xs shrink-0 tabular-nums">
                  {formatFacetCount(item, format.number)}
                </bdi>
              )}
            </Label>
          </li>
        );
      })}
    </ul>
  );
};

/**
 * A facet's options while the counts that fill them are on their way: the
 * rows `FacetOptions` draws, in the same list and label, with the choice and
 * its value shimmering in. Nothing is selectable until the values are known.
 */
export const FacetOptionsPending = ({
  groupLabel,
  rows,
}: {
  groupLabel: string;
  rows: number;
}) => (
  <ul aria-busy aria-label={groupLabel} className="flex flex-col">
    {Array.from({ length: rows }, (_unused, row) => (
      <li key={row}>
        <ChoiceFace>
          <InlineSkeleton className="size-3.5 shrink-0" />
          <InlineSkeleton className="h-3 flex-1" />
          <InlineSkeleton className="h-2.5 w-6 shrink-0" />
        </ChoiceFace>
      </li>
    ))}
  </ul>
);
