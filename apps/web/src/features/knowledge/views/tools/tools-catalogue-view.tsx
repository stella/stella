import type { ReactElement, ReactNode } from "react";
import { useRef, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { EU_MEMBER_STATES } from "@stll/catalogue";
import type { PracticeArea } from "@stll/catalogue";
import { compareByLocale } from "@stll/collation";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { TabsFace } from "@stll/ui/control-face";
import { CheckIcon, GlobeIcon, SearchIcon, TagsIcon } from "@stll/ui/icons";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@stll/ui/input-group";
import {
  List,
  ListGroup,
  ListGroupAction,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
} from "@stll/ui/list";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";
import { cn } from "@stll/ui/utils";

import {
  nativeToolDescriptionKey,
  nativeToolLabelKey,
  toolUse,
} from "@/components/catalogue/native-tool-label";
import type { ToolUse } from "@/components/catalogue/native-tool-label";
import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import {
  COLLECTION_SEARCH_FIELD_CLASS,
  CollectionMenuTriggerContent,
  CollectionToolbarRow,
} from "@/components/collection-toolbar.pending";
import { McpIcon } from "@/components/mcp-icon";
import {
  TOOLS_CATALOGUE_KIND_LABEL_KEYS,
  TOOLS_CATALOGUE_KINDS,
} from "@/features/knowledge/views/tools/tools-catalogue-kinds.logic";
import { filterToolsCatalogueEntries } from "@/features/knowledge/views/tools/tools-catalogue-search.logic";
import {
  PracticeAreaSummary,
  TOOLS_TOOLBAR_SLOT,
  ToolsCatalogueBody,
  ToolsKindLabel,
} from "@/features/knowledge/views/tools/tools-catalogue-view.pending";
import type {
  KnowledgeTool,
  ToolsSource,
} from "@/features/knowledge/views/tools/tools-seam";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";
import { PRACTICE_AREA_LABEL_KEY } from "@/lib/tools-catalogue";

export type ToolsCatalogueKind = (typeof TOOLS_CATALOGUE_KINDS)[number];

const KIND_LABEL_KEY = TOOLS_CATALOGUE_KIND_LABEL_KEYS satisfies Record<
  ToolsCatalogueKind,
  TranslationKey
>;

/** Each group's name and the one line that says what it is good for, in the
 *  page's order. */
const USE_GROUPS = {
  lookup: {
    title: "catalogue.uses.lookup.title",
    description: "catalogue.uses.lookup.description",
  },
  document: {
    title: "catalogue.uses.document.title",
    description: "catalogue.uses.document.description",
  },
  connection: {
    title: "catalogue.uses.connection.title",
    description: "catalogue.uses.connection.description",
  },
} as const satisfies Record<
  ToolUse,
  { title: TranslationKey; description: TranslationKey }
>;

const isToolsCatalogueKind = (value: unknown): value is ToolsCatalogueKind =>
  TOOLS_CATALOGUE_KINDS.some((kind) => kind === value);

type ToolsCatalogueViewProps<TTool extends KnowledgeTool> = {
  source: ToolsSource<TTool>;
  /** Initial kind filter (e.g. from `?kind=mcp`). */
  initialKind?: ToolsCatalogueKind | undefined;
  /**
   * Seeds the jurisdiction filter so a CZ-based user sees only CZ + EU
   * entries by default. Universal entries (no jurisdictions) always pass.
   */
  practiceJurisdictions?: readonly PracticeJurisdiction[] | undefined;
  /** Renders one entry, normally a `CatalogueRow` with the route's actions. */
  renderEntry: (tool: TTool) => ReactElement;
  /** A control at the end of the toolbar, e.g. adding a custom tool. */
  addAction?: ReactNode;
  /** A control beside a group's heading, given its recommended tools. */
  recommendedAction?: ((tools: readonly TTool[]) => ReactNode) | undefined;
  /** Replaces the empty list when the connector filter finds none at all. */
  mcpEmptyAction?: ReactNode;
  /** Dialogs and sheets the route owns. */
  children?: ReactNode;
};

/** Pre-populate from the practice countries, plus "EU" when one of them is an
 *  EU-27 member. Mirrors the onboarding catalogue step. */
const initialJurisdictions = (
  practiceJurisdictions: readonly PracticeJurisdiction[] | undefined,
): Set<string> => {
  const initial = new Set<string>();
  if (!practiceJurisdictions) {
    return initial;
  }
  let touchesEu = false;
  for (const jurisdiction of practiceJurisdictions) {
    const code = jurisdiction.countryCode.toUpperCase();
    initial.add(code);
    if (EU_MEMBER_STATES.has(code)) {
      touchesEu = true;
    }
  }
  if (touchesEu) {
    initial.add("EU");
  }
  return initial;
};

const toggled = <TValue extends string>(
  values: ReadonlySet<TValue>,
  value: TValue,
): Set<TValue> => {
  const next = new Set(values);
  if (!next.delete(value)) {
    next.add(value);
  }
  return next;
};

type FacetOption<TValue extends string> = { label: string; value: TValue };

type FacetFilterProps<TValue extends string> = {
  icon: ReactElement;
  /** What the choices are, for the trigger's name. */
  label: string;
  onChange: (selected: Set<TValue>) => void;
  options: readonly FacetOption<TValue>[];
  selected: ReadonlySet<TValue>;
  /** What is chosen, as the trigger shows it. */
  summary: ReactNode;
};

/** Which tools show by one of their facets; none chosen means all of them. */
const FacetFilter = <TValue extends string>({
  icon,
  label,
  onChange,
  options,
  selected,
  summary,
}: FacetFilterProps<TValue>) => {
  const t = useTranslations();
  const [query, setQuery] = useState("");
  const fieldRef = useRef<HTMLInputElement>(null);
  return (
    <Popover>
      <PopoverTrigger
        render={<Button aria-label={label} size="xs" variant="ghost" />}
      >
        {icon}
        <CollectionMenuTriggerContent label={summary} />
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-60" side="bottom">
        <div className="border-border border-b p-2">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon className="text-muted-foreground" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label={t("common.search")}
              autoFocus
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("common.search")}
              ref={fieldRef}
              size="sm"
              value={query}
            />
          </InputGroup>
        </div>
        <div className="flex max-h-[260px] flex-col overflow-y-auto p-1">
          {query.trim() === "" && (
            <>
              <Button
                aria-pressed={selected.size === 0}
                onClick={() => onChange(new Set())}
                size="row"
                variant="ghost"
              >
                <span
                  className={cn(
                    "border-border flex size-4 items-center justify-center rounded-sm border",
                    selected.size === 0 && "border-foreground bg-foreground",
                  )}
                >
                  {selected.size === 0 && (
                    <CheckIcon className="text-background size-3" />
                  )}
                </span>
                <span className="text-foreground font-medium">
                  {t("common.all")}
                </span>
              </Button>
              <div className="bg-border my-1 h-px" />
            </>
          )}
          {(() => {
            const matches = filterBySearchQuery({
              items: options,
              query,
              fields: (option) => [option.label],
            });
            if (matches.length === 0) {
              return (
                <div className="px-2 py-1.5">
                  <CollectionEmpty
                    elsewhere={null}
                    filters={null}
                    layout="inline"
                    noRecords={t("common.noResults")}
                    search={{
                      field: fieldRef,
                      onClear: () => setQuery(""),
                      query: toSearchQuery(query),
                    }}
                  />
                </div>
              );
            }
            return matches.map((option) => {
              const active = selected.has(option.value);
              return (
                <Button
                  aria-pressed={active}
                  key={option.value}
                  onClick={() => onChange(toggled(selected, option.value))}
                  size="row"
                  variant="ghost"
                >
                  <span
                    className={cn(
                      "border-border flex size-4 items-center justify-center rounded-sm border",
                      active && "border-foreground bg-foreground",
                    )}
                  >
                    {active && <CheckIcon className="text-background size-3" />}
                  </span>
                  <span className="text-foreground">{option.label}</span>
                </Button>
              );
            });
          })()}
        </div>
      </PopoverPopup>
    </Popover>
  );
};

export const ToolsCatalogueView = <TTool extends KnowledgeTool>({
  source,
  initialKind,
  practiceJurisdictions,
  renderEntry,
  addAction,
  recommendedAction,
  mcpEmptyAction,
  children,
}: ToolsCatalogueViewProps<TTool>) => {
  const t = useTranslations();
  const format = useFormatter();
  const locale = useFormattingLocale();
  const [filter, setFilter] = useState<ToolsCatalogueKind>(
    initialKind ?? "all",
  );
  const [query, setQuery] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const [jurisdictionFilter, setJurisdictionFilter] = useState<Set<string>>(
    () => initialJurisdictions(practiceJurisdictions),
  );
  const [practiceAreaFilter, setPracticeAreaFilter] = useState<
    ReadonlySet<PracticeArea>
  >(new Set());
  const clearFilters = () => {
    setJurisdictionFilter(new Set());
    setPracticeAreaFilter(new Set());
    setFilter("all");
  };

  const entries = source.entries;

  const localizedName = (entry: TTool) => {
    const key = nativeToolLabelKey({ slug: entry.slug, kind: entry.kind });
    return key ? t(key) : entry.displayName;
  };
  const localizedDescription = (entry: TTool) => {
    const key = nativeToolDescriptionKey({
      slug: entry.slug,
      kind: entry.kind,
    });
    return key ? t(key) : entry.description;
  };
  const entriesOfKind = (kind: ToolsCatalogueKind) =>
    filterToolsCatalogueEntries({
      compareName: compareByLocale(locale),
      entries,
      filter: kind,
      jurisdictionFilter,
      localizedDescription,
      localizedName,
      practiceAreaFilter,
      query,
    });
  const filtered = entriesOfKind(filter);

  const jurisdictionOptions = [
    ...new Set(entries.flatMap((entry) => entry.jurisdictions)),
  ]
    .toSorted()
    .map((code) => ({ label: code, value: code }));
  const compareLabel = compareByLocale(locale);
  const practiceAreaOptions = [
    ...new Set(entries.flatMap((entry) => entry.tags)),
  ]
    .map((area) => ({ label: t(PRACTICE_AREA_LABEL_KEY[area]), value: area }))
    .toSorted((left, right) => compareLabel(left.label, right.label));

  // Recommended tools already lead the list, so they lead their group.
  const groups = keysOf(USE_GROUPS)
    .map((use) => ({
      use,
      tools: filtered.filter((entry) => toolUse(entry) === use),
    }))
    .filter(({ tools }) => tools.length > 0);
  const hasMcpEntries = entries.some((entry) => entry.kind === "mcp");
  // On a truly empty MCP catalogue, replace the generic "no entries" + reset
  // line with a prominent add-MCP call to action, when the route offers one.
  const showMcpEmptyCta =
    filter === "mcp" && !hasMcpEntries && mcpEmptyAction !== undefined;

  const kindOptions = TOOLS_CATALOGUE_KINDS.map((kind) => ({
    count: format.number(entriesOfKind(kind).length),
    key: kind,
    label: t(KIND_LABEL_KEY[kind]),
  }));
  const activeOption =
    kindOptions.find((option) => option.key === filter) ??
    panic(`Unknown kind: ${filter}`);

  return (
    <>
      <CollectionToolbarRow
        create={addAction}
        menu={
          <Menu>
            <MenuTrigger
              render={
                <Button
                  aria-label={t("common.type")}
                  size="xs"
                  variant="ghost"
                />
              }
            >
              <CollectionMenuTriggerContent
                label={
                  <ToolsKindLabel
                    label={activeOption.label}
                    quietLabel={activeOption.count}
                  />
                }
              />
            </MenuTrigger>
            <MenuPopup className="w-44">
              {kindOptions.map((option) => (
                <MenuItem
                  key={option.key}
                  onClick={() => setFilter(option.key)}
                >
                  <ToolsKindLabel
                    label={option.label}
                    quietLabel={option.count}
                  />
                  {option.key === filter && <CheckIcon className="ms-auto" />}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        }
        search={
          <SearchField
            ref={searchFieldRef}
            aria-label={t("onboarding.catalogueSearchPlaceholder")}
            clearLabel={t("common.clearSearch")}
            groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
            onValueChange={setQuery}
            placeholder={t("onboarding.catalogueSearchPlaceholder")}
            size="sm"
            value={query}
          />
        }
        slot={TOOLS_TOOLBAR_SLOT}
        tabs={
          <Tabs
            className="min-w-0"
            onValueChange={(value) => {
              if (isToolsCatalogueKind(value)) {
                setFilter(value);
              }
            }}
            value={filter}
          >
            <TabsList size="sm">
              {kindOptions.map((option) => (
                <TabsTab key={option.key} value={option.key}>
                  <ToolsKindLabel
                    label={option.label}
                    quietLabel={option.count}
                  />
                </TabsTab>
              ))}
            </TabsList>
          </Tabs>
        }
        tabsMeasure={
          <TabsFace
            activeIndex={kindOptions.indexOf(activeOption)}
            size="sm"
            tabs={kindOptions.map((option) => ({
              key: option.key,
              label: (
                <ToolsKindLabel
                  label={option.label}
                  quietLabel={option.count}
                />
              ),
            }))}
          />
        }
        view={
          <>
            <FacetFilter
              icon={<TagsIcon />}
              label={t("publicTools.practiceArea")}
              onChange={setPracticeAreaFilter}
              options={practiceAreaOptions}
              selected={practiceAreaFilter}
              summary={
                <PracticeAreaSummary
                  chosen={
                    practiceAreaFilter.size === 0
                      ? null
                      : format.number(practiceAreaFilter.size)
                  }
                  label={t("publicTools.practiceArea")}
                />
              }
            />
            <FacetFilter
              icon={<GlobeIcon />}
              label={t("onboarding.stepJurisdiction")}
              onChange={setJurisdictionFilter}
              options={jurisdictionOptions}
              selected={jurisdictionFilter}
              summary={
                <bdi>
                  {jurisdictionFilter.size === 0
                    ? t("common.all")
                    : [...jurisdictionFilter].toSorted().join(", ")}
                </bdi>
              }
            />
          </>
        }
      />

      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <ToolsCatalogueBody>
          {filtered.length === 0 && !showMcpEmptyCta && (
            <List>
              <CollectionEmpty
                filters={{
                  active:
                    jurisdictionFilter.size > 0 ||
                    practiceAreaFilter.size > 0 ||
                    filter !== "all",
                  onClear: clearFilters,
                }}
                layout="list"
                noRecords={t("catalogue.empty")}
                search={{
                  field: searchFieldRef,
                  onClear: () => setQuery(""),
                  query: toSearchQuery(query),
                }}
              />
            </List>
          )}
          {showMcpEmptyCta && (
            <div className="flex flex-col items-center justify-center gap-4 py-16 text-center">
              <McpIcon className="text-muted-foreground size-8" />
              {mcpEmptyAction}
            </div>
          )}
          {groups.map(({ use, tools }) => (
            <ListGroup key={use}>
              <ListGroupHeader>
                <ListGroupHeading>
                  <ListGroupTitle>{t(USE_GROUPS[use].title)}</ListGroupTitle>
                  <ListGroupDescription>
                    {t(USE_GROUPS[use].description)}
                  </ListGroupDescription>
                </ListGroupHeading>
                {recommendedAction !== undefined && (
                  <ListGroupAction>
                    {recommendedAction(
                      tools.filter(
                        (entry) => entry.isRecommendedForOrg === true,
                      ),
                    )}
                  </ListGroupAction>
                )}
              </ListGroupHeader>
              <List>{tools.map((entry) => renderEntry(entry))}</List>
            </ListGroup>
          ))}
          {/* A filter that hides some of the tools says how many, and brings
              them back. */}
          {filtered.length > 0 && entries.length > filtered.length && (
            <div className="flex justify-center pt-2">
              <Button
                onClick={() => {
                  setQuery("");
                  clearFilters();
                }}
                size="sm"
                type="button"
                variant="link"
              >
                {t("common.showAll")} ({entries.length - filtered.length})
              </Button>
            </div>
          )}
        </ToolsCatalogueBody>
      </ScrollArea>

      {children}
    </>
  );
};
