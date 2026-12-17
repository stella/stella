import { useId, useRef } from "react";
import type { ReactNode } from "react";

import { Link, linkOptions } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { TabsFace } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  PlugIcon,
  PlusIcon,
} from "@stll/ui/icons";
import {
  List,
  ListGroup,
  ListGroupAction,
  ListGroupCount,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuLinkItem,
  MenuPopup,
  MenuTrigger,
} from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";
import {
  Tooltip as TooltipRoot,
  TooltipPopup,
  TooltipTrigger,
} from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";

import { CollectionEmpty } from "@/components/collection-empty";
import type { CollectionSearch } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import {
  COLLECTION_SEARCH_FIELD_CLASS,
  CollectionCreateContent,
  CollectionMenuTriggerContent,
  CollectionSortChipContent,
  CollectionSortDirectionIcon,
  CollectionToolbarRow,
} from "@/components/collection-toolbar.pending";
import { Timestamp } from "@/components/timestamp";
import {
  IntelligenceLibraryBody,
  LIBRARY_KIND_PRESENTATION,
  LIBRARY_SORT_LABEL_KEYS,
  LIBRARY_TOOLBAR_SLOT,
  LIBRARY_UPDATED_SLOT_CLASS,
  LibraryTabLabel,
} from "@/features/knowledge/views/intelligence-library.pending";
import { LibraryEditorAvatar } from "@/features/knowledge/views/library-editor-avatar";
import {
  LibraryUsageMark,
  useLibraryUsageLabel,
} from "@/features/knowledge/views/library-usage-mark";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import {
  LIBRARY_TABS,
  librarySortKeysForTab,
} from "@/lib/knowledge/intelligence-library.logic";
import type {
  LibraryEntry,
  LibraryEntryMeta,
  LibraryGroup,
  LibraryKind,
  LibrarySort,
  LibrarySortKey,
  LibraryTab,
  LibraryView,
} from "@/lib/knowledge/intelligence-library.logic";

// Each kind's words beyond its title and line: its name in the New menu, and
// its empty group's one line and the action that fills it.
const KIND_MESSAGES = {
  skills: {
    item: "knowledge.library.kinds.skills.item",
    empty: "knowledge.library.kinds.skills.empty",
    emptyAction: "knowledge.library.kinds.skills.emptyAction",
  },
  templates: {
    item: "knowledge.library.kinds.templates.item",
    empty: "knowledge.library.kinds.templates.empty",
    emptyAction: "knowledge.library.kinds.templates.emptyAction",
  },
  styles: {
    item: "knowledge.library.kinds.styles.item",
    empty: "knowledge.library.kinds.styles.empty",
    emptyAction: "common.import",
  },
  clauses: {
    item: "knowledge.library.kinds.clauses.item",
    empty: "knowledge.library.kinds.clauses.empty",
    emptyAction: "clauses.createClause",
  },
  playbooks: {
    item: "knowledge.library.kinds.playbooks.item",
    empty: "knowledge.library.kinds.playbooks.empty",
    emptyAction: "knowledge.library.kinds.playbooks.emptyAction",
  },
} as const satisfies Record<
  LibraryKind,
  {
    item: `knowledge.library.kinds.${string}.item`;
    empty: `knowledge.library.kinds.${string}.empty`;
    emptyAction: TranslationKey;
  }
>;

/** Where a kind is created: its own create flow where the section opens one
 *  from the address, otherwise the section that holds it. */
const kindCreateLink = (kind: LibraryKind) => {
  switch (kind) {
    case "skills": {
      return linkOptions({ to: "/knowledge/tools", search: { kind: "skill" } });
    }
    case "templates": {
      return linkOptions({ to: "/knowledge/templates" });
    }
    case "styles": {
      return linkOptions({ to: "/knowledge/styles" });
    }
    case "clauses": {
      return linkOptions({
        to: "/knowledge/clauses",
        search: { clause: "new" },
      });
    }
    case "playbooks": {
      return linkOptions({
        to: "/knowledge/playbooks",
        search: { playbook: "new" },
      });
    }
    default: {
      kind satisfies never;
      return panic(`Unhandled library kind: ${String(kind)}`);
    }
  }
};

/** An item's own page. */
const entryLink = (entry: LibraryEntry) => {
  switch (entry.kind) {
    case "skills": {
      return linkOptions({
        to: "/knowledge/tools/skills/$skillId",
        params: { skillId: entry.id },
      });
    }
    case "templates": {
      return linkOptions({
        to: "/knowledge/templates",
        search: { template: entry.id },
      });
    }
    case "styles": {
      return linkOptions({ to: "/knowledge/styles" });
    }
    case "clauses": {
      return linkOptions({
        to: "/knowledge/clauses",
        search: { clause: entry.id },
      });
    }
    case "playbooks": {
      return linkOptions({
        to: "/knowledge/playbooks",
        search: { playbook: entry.id },
      });
    }
    default: {
      entry.kind satisfies never;
      return panic(`Unhandled library kind: ${String(entry.kind)}`);
    }
  }
};

const isLibraryTab = (value: unknown): value is LibraryTab =>
  LIBRARY_TABS.some((tab) => tab === value);

const EntryMeta = ({ meta }: { meta: LibraryEntryMeta }) => {
  const t = useTranslations();
  switch (meta.type) {
    case "fields": {
      return <span>{t("templates.fieldCount", { count: meta.count })}</span>;
    }
    case "default": {
      return <span>{t("styleSets.defaultBadge")}</span>;
    }
    case "draft": {
      return <ListItemStatus>{t("knowledge.library.draft")}</ListItemStatus>;
    }
    default: {
      meta satisfies never;
      return panic(`Unhandled entry meta: ${String(meta)}`);
    }
  }
};

/** The row's second line: the item's description, or failing that the line
 *  its data gives. */
const entrySubtitle = (entry: LibraryEntry): string | null => {
  if (entry.description !== null && entry.description !== "") {
    return entry.description;
  }
  return entry.detail;
};

const EntryRow = ({ entry }: { entry: LibraryEntry }) => {
  const Icon = LIBRARY_KIND_PRESENTATION[entry.kind].icon;
  const subtitle = entrySubtitle(entry);
  const usageLabel = useLibraryUsageLabel();
  const usage =
    entry.usage === null
      ? null
      : { value: entry.usage, label: usageLabel(entry.usage) };
  // The row is the tooltip's trigger, so hovering or focusing it shows the
  // use sentence beside the mark, with no keyboard stop of the mark's own.
  const usageRef = useRef<HTMLSpanElement>(null);
  // The avatar is drawn without a name of its own; the row says who.
  const editorId = useId();
  return (
    <TooltipRoot>
      <ListItem
        render={
          <TooltipTrigger
            render={
              <Link
                {...entryLink(entry)}
                aria-describedby={
                  entry.updatedBy === null ? undefined : editorId
                }
              />
            }
          />
        }
      >
        <ListItemMedia>
          <Icon />
        </ListItemMedia>
        {/* A row with one line keeps the height of the rows with two, so a
            group of mixed rows stays even. */}
        <ListItemContent
          className={cn(subtitle === null && "min-h-9.5 justify-center")}
        >
          <ListItemTitle>{entry.title}</ListItemTitle>
          {subtitle !== null && (
            <ListItemDescription>{subtitle}</ListItemDescription>
          )}
        </ListItemContent>
        <ListItemActions>
          <span className="text-muted-foreground flex items-center gap-3 text-xs tabular-nums">
            {entry.meta !== null && <EntryMeta meta={entry.meta} />}
            {usage !== null && (
              <LibraryUsageMark
                label={usage.label}
                ref={usageRef}
                usage={usage.value}
              />
            )}
            <span
              className={LIBRARY_UPDATED_SLOT_CLASS}
              data-slot="library-updated"
            >
              {entry.updatedAt !== null && (
                <Timestamp value={entry.updatedAt} />
              )}
            </span>
            <LibraryEditorAvatar
              descriptionId={editorId}
              editor={entry.updatedBy}
            />
          </span>
        </ListItemActions>
      </ListItem>
      <TooltipPopup anchor={usageRef} hidden={usage === null}>
        {usage?.label}
      </TooltipPopup>
    </TooltipRoot>
  );
};

/** What a kind's group says about its read, beyond its rows: the failure
 *  (with its retry) when the read failed, and the next batch's load when
 *  the collection is longer than one read. */
export type LibraryKindStatus = {
  /** The failed read's feedback, named for the kind; drawn after the rows
   *  the group still holds. */
  failure: ReactNode;
  /** Loads the rest of a collection read only in part. */
  onLoadMore: () => void;
  loadingMore: boolean;
};

const LibraryGroupSection = ({
  canCreate,
  group,
  onViewAll,
  search,
  searching,
  status,
  tab,
}: {
  /** Whether the member may create this kind (the empty group's action). */
  canCreate: boolean;
  group: LibraryGroup;
  onViewAll: (kind: LibraryKind) => void;
  /** The page's search, which an empty group's row answers to. */
  search: CollectionSearch;
  searching: boolean;
  status: LibraryKindStatus;
  tab: LibraryTab;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const presentation = LIBRARY_KIND_PRESENTATION[group.kind];
  const messages = KIND_MESSAGES[group.kind];
  const empty = !group.failed && group.complete && group.shown.length === 0;
  const hidden =
    group.total === null
      ? !group.complete
      : group.total - group.shown.length > 0;
  // A collection read only in part ends its rows with the rest's load, on
  // the kind's own tab and while a search runs: the rows shown are all the
  // page holds, never passed off as all there are.
  const loadMore = !group.failed &&
    !group.complete &&
    (tab !== "all" || searching) && (
      <ListItem>
        <Button
          disabled={status.loadingMore}
          disabledReason={t("common.loading")}
          onClick={status.onLoadMore}
          size="xs"
          variant="muted"
        >
          {t("common.loadMore")}
        </Button>
      </ListItem>
    );
  const entryRows = group.shown.map((entry) => (
    <EntryRow entry={entry} key={entry.id} />
  ));
  let rows: ReactNode;
  if (group.failed) {
    // The rows it still holds, then what failed, with its retry.
    rows = (
      <>
        {entryRows}
        <ListItem>{status.failure}</ListItem>
      </>
    );
  } else if (empty) {
    // `buildLibraryView` drops a fully read kind a search does not match, so
    // the owner shows this kind's first-use row; a miss would name the query.
    rows = (
      <CollectionEmpty
        filters={null}
        layout="list"
        noRecords={
          <>
            <span className="min-w-0 flex-1">{t(messages.empty)}</span>
            {canCreate && (
              <Button
                render={<Link {...kindCreateLink(group.kind)} />}
                size="xs"
                variant="muted"
              >
                <PlusIcon />
                {t(messages.emptyAction)}
              </Button>
            )}
          </>
        }
        search={search}
      />
    );
  } else {
    rows = entryRows;
  }
  const list = (
    <List>
      {rows}
      {loadMore}
    </List>
  );
  // A kind's own tab already names the kind and counts it: its rows alone.
  if (tab !== "all") {
    return list;
  }
  const count = searching ? group.matches : group.total;
  return (
    <ListGroup
      aria-labelledby={`library-group-${group.kind}`}
      data-kind={group.kind}
    >
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle id={`library-group-${group.kind}`}>
            {t(presentation.title)}
            {count !== null && <ListGroupCount count={format.number(count)} />}
          </ListGroupTitle>
          {/* The kind's explanatory line, for browsing: a search's groups
              are its matches alone. */}
          {!empty && !searching && (
            <ListGroupDescription>
              {t(presentation.description)}
            </ListGroupDescription>
          )}
        </ListGroupHeading>
        {!searching && !group.failed && hidden && (
          <ListGroupAction>
            <Button
              onClick={() => onViewAll(group.kind)}
              size="xs"
              variant="muted"
            >
              {group.total === null
                ? t("common.showAll")
                : t("knowledge.library.viewAll", {
                    count: format.number(group.total),
                  })}
            </Button>
          </ListGroupAction>
        )}
      </ListGroupHeader>
      {list}
    </ListGroup>
  );
};

type IntelligenceLibraryViewProps = {
  /** The kinds this member's library holds, in order. */
  kinds: readonly LibraryKind[];
  /** The shown kinds the member may create: the New menu's items. */
  creatableKinds: readonly LibraryKind[];
  view: LibraryView;
  tab: LibraryTab;
  onTabChange: (tab: LibraryTab) => void;
  query: string;
  onQueryChange: (query: string) => void;
  sort: LibrarySort;
  onSortChange: (key: LibrarySortKey) => void;
  /** The organization's connected integrations, where they can be read. */
  integrations: { connected: number } | null;
  /** Each shown kind's read status: its failure and its next batch. */
  statuses: Readonly<Record<LibraryKind, LibraryKindStatus>>;
  /** Total books in the internal library, once loaded. */
  booksCount?: number | null | undefined;
};

const SortDirectionMark = ({ desc }: { desc: boolean }) =>
  desc ? (
    <ArrowDownIcon className="text-primary size-3" />
  ) : (
    <ArrowUpIcon className="text-primary size-3" />
  );

/**
 * The organization's Intelligence: one library of everything it keeps,
 * grouped by kind, under the toolbar row Matters opens with: tabs by kind,
 * an instant search over every title and description, the order, and one
 * create action.
 */
export const IntelligenceLibraryView = ({
  booksCount = null,
  creatableKinds,
  integrations,
  kinds,
  onQueryChange,
  onSortChange,
  onTabChange,
  query,
  sort,
  statuses,
  tab,
  view,
}: IntelligenceLibraryViewProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const booksCountLabel =
    booksCount === null ? null : format.number(booksCount);
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const search: CollectionSearch = {
    query: toSearchQuery(query),
    onClear: () => onQueryChange(""),
    field: searchFieldRef,
  };
  // The one list of types both switches read: the tabs from `sm`, the menu
  // below it.
  // A tab whose count is not known (a read that failed or is not all in)
  // shows none rather than one that might be wrong.
  const typeOption = (key: LibraryTab, label: string) => {
    const count = view.tabCounts[key];
    return {
      key,
      label,
      count: count === null ? null : format.number(count),
      dimmed: view.searching && count === 0,
    };
  };
  const allOption = typeOption("all", t("common.all"));
  const typeOptions = [
    allOption,
    ...kinds.map((kind) =>
      typeOption(kind, t(LIBRARY_KIND_PRESENTATION[kind].title)),
    ),
  ];
  const activeOption =
    typeOptions.find((option) => option.key === tab) ?? allOption;
  const activeIndex = Math.max(
    0,
    typeOptions.findIndex((option) => option.key === tab),
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <CollectionToolbarRow
        slot={LIBRARY_TOOLBAR_SLOT}
        tabsMeasure={
          <TabsFace
            activeIndex={activeIndex}
            size="sm"
            tabs={[
              ...typeOptions.map((option) => ({
                key: option.key,
                label: (
                  <LibraryTabLabel
                    label={option.label}
                    quietLabel={option.count}
                  />
                ),
              })),
              {
                key: "books",
                label: (
                  <LibraryTabLabel
                    label={t("internalLibrary.title")}
                    quietLabel={booksCountLabel}
                  />
                ),
              },
            ]}
          />
        }
        create={
          creatableKinds.length === 0 ? null : (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    aria-label={t("knowledge.library.newLabel")}
                    size="xs"
                    title={t("knowledge.library.newLabel")}
                  />
                }
              >
                <CollectionCreateContent label={t("knowledge.library.new")} />
              </MenuTrigger>
              <MenuPopup align="end" className="w-48">
                {creatableKinds.map((kind) => {
                  const Icon = LIBRARY_KIND_PRESENTATION[kind].icon;
                  return (
                    <MenuLinkItem
                      key={kind}
                      render={<Link {...kindCreateLink(kind)} />}
                    >
                      <Icon className="size-4" />
                      {t(KIND_MESSAGES[kind].item)}
                    </MenuLinkItem>
                  );
                })}
              </MenuPopup>
            </Menu>
          )
        }
        search={
          <SearchField
            ref={searchFieldRef}
            aria-label={t("knowledge.library.searchPlaceholder")}
            clearLabel={t("common.clearSearch")}
            groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
            onValueChange={onQueryChange}
            placeholder={t("knowledge.library.searchPlaceholder")}
            size="sm"
            value={query}
          />
        }
        view={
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
                direction={<CollectionSortDirectionIcon desc={sort.desc} />}
                label={t(LIBRARY_SORT_LABEL_KEYS[sort.key])}
              />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuGroup>
                <MenuGroupLabel>{t("common.sort")}</MenuGroupLabel>
                {librarySortKeysForTab(tab).map((key) => (
                  <MenuItem key={key} onClick={() => onSortChange(key)}>
                    <span className="flex-1">
                      {t(LIBRARY_SORT_LABEL_KEYS[key])}
                    </span>
                    {sort.key === key && <SortDirectionMark desc={sort.desc} />}
                  </MenuItem>
                ))}
              </MenuGroup>
            </MenuPopup>
          </Menu>
        }
        tabs={
          <Tabs
            className="min-w-0"
            onValueChange={(value) => {
              if (isLibraryTab(value)) {
                onTabChange(value);
              }
            }}
            value={tab}
          >
            <TabsList size="sm">
              {typeOptions.map((option) => (
                <TabsTab key={option.key} value={option.key}>
                  <LibraryTabLabel
                    dimmed={option.dimmed}
                    label={option.label}
                    quietLabel={option.count}
                  />
                </TabsTab>
              ))}
              <TabsTab
                nativeButton={false}
                render={<Link to="/knowledge/library" />}
                value="books"
              >
                <LibraryTabLabel
                  label={t("internalLibrary.title")}
                  quietLabel={booksCountLabel}
                />
              </TabsTab>
            </TabsList>
          </Tabs>
        }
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
                  <LibraryTabLabel
                    label={activeOption.label}
                    quietLabel={activeOption.count}
                  />
                }
              />
            </MenuTrigger>
            <MenuPopup className="w-44">
              {typeOptions.map((option) => (
                <MenuItem
                  key={option.key}
                  onClick={() => onTabChange(option.key)}
                >
                  <LibraryTabLabel
                    dimmed={option.dimmed}
                    label={option.label}
                    quietLabel={option.count}
                  />
                  {option.key === tab && <CheckIcon className="ms-auto" />}
                </MenuItem>
              ))}
              <MenuLinkItem render={<Link to="/knowledge/library" />}>
                <LibraryTabLabel
                  label={t("internalLibrary.title")}
                  quietLabel={booksCountLabel}
                />
              </MenuLinkItem>
            </MenuPopup>
          </Menu>
        }
      />

      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <IntelligenceLibraryBody>
          {view.groups.length === 0 ? (
            <List>
              <CollectionEmpty
                filters={null}
                layout="list"
                noRecords={t("common.noResults")}
                search={search}
              />
            </List>
          ) : (
            view.groups.map((group) => (
              <LibraryGroupSection
                canCreate={creatableKinds.includes(group.kind)}
                group={group}
                key={group.kind}
                onViewAll={onTabChange}
                search={search}
                searching={view.searching}
                status={statuses[group.kind]}
                tab={tab}
              />
            ))
          )}
          {tab === "all" && !view.searching && integrations !== null && (
            <List>
              <ListItem
                render={<Link search={{ kind: "mcp" }} to="/knowledge/tools" />}
              >
                <ListItemMedia>
                  <PlugIcon />
                </ListItemMedia>
                <ListItemContent>
                  <ListItemTitle>
                    {t("knowledge.library.integrations.title")}
                  </ListItemTitle>
                  <ListItemDescription>
                    {t("knowledge.library.integrations.description", {
                      count: integrations.connected,
                    })}
                  </ListItemDescription>
                </ListItemContent>
                <ListItemActions>
                  <DirectionalIcon
                    className="text-muted-foreground size-4"
                    icon={ChevronRightIcon}
                  />
                </ListItemActions>
              </ListItem>
            </List>
          )}
        </IntelligenceLibraryBody>
      </ScrollArea>
    </div>
  );
};
