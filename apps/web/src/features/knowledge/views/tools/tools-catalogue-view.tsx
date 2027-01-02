import type { ReactElement, ReactNode } from "react";
import { useRef, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { EU_MEMBER_STATES } from "@stll/catalogue";
import { compareByLocale } from "@stll/collation";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { TabsFace } from "@stll/ui/control-face";
import { CheckIcon, GlobeIcon, PlusIcon, SearchIcon } from "@stll/ui/icons";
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
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";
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
import { EmptyScreen } from "@/components/empty-screen";
import { SkillsPreview } from "@/components/empty-screen-scenes";
import { McpIcon } from "@/components/mcp-icon";
import {
  TOOLS_CATALOGUE_KIND_LABEL_KEYS,
  TOOLS_CATALOGUE_KINDS,
} from "@/features/knowledge/views/tools/tools-catalogue-kinds.logic";
import { filterToolsCatalogueEntries } from "@/features/knowledge/views/tools/tools-catalogue-search.logic";
import {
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
  /** Tells the organization's own skills from those that come with stella. */
  isOwnSkill?: ((tool: TTool) => boolean) | undefined;
  /** Starts the organization's first own skill; absent for who may not. */
  onFirstSkill?: (() => void) | undefined;
  /** Dialogs and sheets the route owns. */
  children?: ReactNode;
};

type ToolGroup<TTool> = {
  key: string;
  title: string;
  description: string | null;
  tools: readonly TTool[];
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

const toggled = (codes: ReadonlySet<string>, code: string): Set<string> => {
  const next = new Set(codes);
  if (!next.delete(code)) {
    next.add(code);
  }
  return next;
};

type JurisdictionFilterProps = {
  codes: readonly string[];
  onChange: (selected: Set<string>) => void;
  selected: ReadonlySet<string>;
};

/** Which countries' tools show; none chosen means all of them. */
const JurisdictionFilter = ({
  codes,
  onChange,
  selected,
}: JurisdictionFilterProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [query, setQuery] = useState("");
  const fieldRef = useRef<HTMLInputElement>(null);
  const isNarrowed = selected.size > 0;
  const chosen = [...selected].toSorted().join(", ");
  const name = t("onboarding.stepJurisdiction");
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            aria-label={isNarrowed ? `${name}: ${chosen}` : name}
            size="xs"
            variant="ghost"
          />
        }
      >
        <GlobeIcon />
        <CollectionMenuTriggerContent
          label={
            <>
              {/* A narrow row says how many are chosen, a wide one which. */}
              {isNarrowed && (
                <span className="tabular-nums @xl/collection-toolbar:hidden">
                  {format.number(selected.size)}
                </span>
              )}
              <TruncatedText className="hidden max-w-24 @xl/collection-toolbar:inline-block">
                <bdi>{isNarrowed ? chosen : t("common.all")}</bdi>
              </TruncatedText>
            </>
          }
        />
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
              items: codes,
              query,
              fields: (code) => [code],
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
            return matches.map((code) => {
              const active = selected.has(code);
              return (
                <Button
                  aria-pressed={active}
                  key={code}
                  onClick={() => onChange(toggled(selected, code))}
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
                  <span className="text-foreground">{code}</span>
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
  isOwnSkill,
  onFirstSkill,
  children,
}: ToolsCatalogueViewProps<TTool>) => {
  const t = useTranslations();
  // The field is called what it shows.
  const searchHint = useIsMobile()
    ? t("navigation.search")
    : t("onboarding.catalogueSearchPlaceholder");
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
      query,
    });
  const filtered = entriesOfKind(filter);

  const allJurisdictionCodes = (() => {
    const set = new Set<string>();
    for (const entry of entries) {
      for (const code of entry.jurisdictions) {
        set.add(code);
      }
    }
    return [...set].toSorted();
  })();

  // Recommended tools already lead the list, so they lead their group.
  const groups: ToolGroup<TTool>[] = (
    filter === "skill" && isOwnSkill !== undefined
      ? [
          {
            key: "own",
            title: t("knowledge.agentSkills.overview.ownSkills"),
            description: null,
            tools: filtered.filter((entry) => isOwnSkill(entry)),
          },
          {
            key: "stella",
            title: t("knowledge.agentSkills.overview.stellaSkills"),
            description: null,
            tools: filtered.filter((entry) => !isOwnSkill(entry)),
          },
        ]
      : keysOf(USE_GROUPS).map((use) => ({
          key: use,
          title: t(USE_GROUPS[use].title),
          description: t(USE_GROUPS[use].description),
          tools: filtered.filter((entry) => toolUse(entry) === use),
        }))
  ).filter(({ tools }) => tools.length > 0);
  const hasNoOwnSkill =
    filter === "skill" &&
    isOwnSkill !== undefined &&
    !entries.some((entry) => isOwnSkill(entry));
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
            aria-label={searchHint}
            clearLabel={t("common.clearSearch")}
            groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
            onValueChange={setQuery}
            placeholder={searchHint}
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
          <JurisdictionFilter
            codes={allJurisdictionCodes}
            onChange={setJurisdictionFilter}
            selected={jurisdictionFilter}
          />
        }
      />

      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <ToolsCatalogueBody>
          {filtered.length === 0 && !showMcpEmptyCta && (
            <List>
              <CollectionEmpty
                filters={{
                  active: jurisdictionFilter.size > 0 || filter !== "all",
                  onClear: () => {
                    setJurisdictionFilter(new Set());
                    setFilter("all");
                  },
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
          {hasNoOwnSkill && query.trim() === "" && onFirstSkill && (
            <CollectionEmpty
              elsewhere={null}
              // The organization has no own skill whatever the filters say.
              filters={null}
              layout="page"
              noRecords={
                <EmptyScreen
                  description={t("knowledge.agentSkills.overview.firstSkill")}
                  icon={PlusIcon}
                  label={t("knowledge.agentSkills.newSkill")}
                  onClick={onFirstSkill}
                  preview={<SkillsPreview />}
                />
              }
              search={{
                field: searchFieldRef,
                onClear: () => setQuery(""),
                query: toSearchQuery(query),
              }}
            />
          )}
          {groups.map(({ description, key, title, tools }) => (
            <ListGroup key={key}>
              <ListGroupHeader>
                <ListGroupHeading>
                  <ListGroupTitle>{title}</ListGroupTitle>
                  {description !== null && (
                    <ListGroupDescription>{description}</ListGroupDescription>
                  )}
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
                  setJurisdictionFilter(new Set());
                  setFilter("all");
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
