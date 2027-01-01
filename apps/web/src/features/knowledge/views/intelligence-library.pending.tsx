import type { ComponentType, ReactNode, SVGProps } from "react";

import { ButtonFace, SearchFieldFace, TabsFace } from "@stll/ui/control-face";
import {
  List,
  LIST_ITEM_ROW_CLASS,
  ListGroup,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItemMedia,
} from "@stll/ui/list-shell";
import { InlineSkeleton, Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import {
  CollectionCreateContent,
  CollectionMenuTriggerContent,
  CollectionSortChipContent,
  CollectionSortDirectionIcon,
  CollectionToolbarRow,
} from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import {
  ALL_TAB_GROUP_PREVIEW,
  LIBRARY_KIND_ICONS,
  LIBRARY_USAGE_COUNTED,
} from "@/lib/knowledge/intelligence-library.logic";
import type {
  LibraryKind,
  LibrarySort,
  LibrarySortKey,
  LibraryTab,
} from "@/lib/knowledge/intelligence-library.logic";

/*
 * The Intelligence library's shape (./intelligence-library-view.tsx): the
 * collection toolbar row Matters opens with, and under it the group of each
 * kind, with no behaviour, so the landing's loading view draws the library
 * it stands in for before any provider mounts. The loaded view renders the
 * same pieces around the real tabs, search, sort and rows.
 */

type KindPresentation = {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  title: PendingTextKey;
  description: Extract<
    PendingTextKey,
    `knowledge.library.kinds.${string}.description`
  >;
};

export const LIBRARY_KIND_PRESENTATION = {
  skills: {
    icon: LIBRARY_KIND_ICONS.skills,
    title: "knowledge.sections.skills.title",
    description: "knowledge.library.kinds.skills.description",
  },
  templates: {
    icon: LIBRARY_KIND_ICONS.templates,
    title: "knowledge.sections.templates.title",
    description: "knowledge.library.kinds.templates.description",
  },
  styles: {
    icon: LIBRARY_KIND_ICONS.styles,
    title: "knowledge.library.kinds.styles.title",
    description: "knowledge.library.kinds.styles.description",
  },
  clauses: {
    icon: LIBRARY_KIND_ICONS.clauses,
    title: "common.clauses",
    description: "knowledge.library.kinds.clauses.description",
  },
  playbooks: {
    icon: LIBRARY_KIND_ICONS.playbooks,
    title: "common.playbooks",
    description: "knowledge.library.kinds.playbooks.description",
  },
} as const satisfies Record<LibraryKind, KindPresentation>;

/** The message each order is named by, in the sort chip and its menu. */
export const LIBRARY_SORT_LABEL_KEYS = {
  used: "knowledge.library.mostUsed",
  updated: "common.lastUpdated",
  name: "common.name",
} as const satisfies Record<LibrarySortKey, PendingTextKey>;

/*
 * The places at a row's end, in both phases, held even where the item has
 * nothing to put in them, so the rows of a list keep their columns.
 */

/** The date of the last change, which a phone's row leaves out. */
export const LIBRARY_UPDATED_SLOT_CLASS =
  "flex w-24 shrink-0 justify-end max-sm:hidden";

/** The avatar of the member who made that change, which a phone's row
 *  leaves out with the date. */
export const LIBRARY_EDITOR_SLOT_CLASS = "flex size-6 shrink-0 max-sm:hidden";

/** The library's toolbar row, for both phases. */
export const LIBRARY_TOOLBAR_SLOT = "intelligence-library-toolbar";

/** The groups' stack, aligned with the toolbar row above it; busy while
 *  the loading view draws it. */
export const IntelligenceLibraryBody = ({
  busy = false,
  children,
}: {
  busy?: boolean;
  children: ReactNode;
}) => (
  <div
    aria-busy={busy || undefined}
    className="flex flex-col gap-8 px-2 pt-4 pb-10"
    data-slot="intelligence-library"
  >
    {children}
  </div>
);

/** A tab's label and its quiet count (formatted by the caller), dimmed while
 *  a search finds nothing under it; the tab stays a tab. */
export const LibraryTabLabel = ({
  dimmed = false,
  label,
  quietLabel,
}: {
  dimmed?: boolean;
  label: ReactNode;
  quietLabel: ReactNode;
}) => (
  <span
    className={cn("flex items-center gap-1.5", dimmed && "opacity-48")}
    data-dimmed={dimmed ? "" : undefined}
  >
    {label}
    {/* Three digits' room, so the strip holds its width while a search
        changes the counts under the cursor, and the loading strip (a bar
        for each count) measures as wide as the loaded one. */}
    <span className="text-muted-foreground min-w-6 text-start text-xs font-normal tabular-nums">
      {quietLabel}
    </span>
  </span>
);

// The bars vary row to row so the placeholder reads as a list.
const titleWidth = (index: number) => (index % 2 === 0 ? "w-56" : "w-44");
const descriptionWidth = (index: number) => (index % 2 === 0 ? "w-72" : "w-60");

/** A row of a kind while it loads: the kind's real tile, bars for the
 *  title, line, use (where the kind's uses are counted) and date, and a
 *  disc for who last changed it. */
const LibraryRowPending = ({
  counted,
  icon: Icon,
  index,
}: {
  counted: boolean;
  icon: KindPresentation["icon"];
  index: number;
}) => (
  <li aria-hidden="true" className="flex">
    <div className={LIST_ITEM_ROW_CLASS}>
      <ListItemMedia>
        <Icon />
      </ListItemMedia>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex h-5 items-center">
          <InlineSkeleton
            className={cn("h-3.5 max-w-full", titleWidth(index))}
          />
        </span>
        <span className="flex h-4 items-center">
          <InlineSkeleton
            className={cn("h-3 max-w-full", descriptionWidth(index))}
          />
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        {/* The weekly line and the count, as wide as the loaded ones. */}
        {counted && (
          <span
            className="flex h-4 items-center gap-1.5"
            data-slot="library-usage"
          >
            <InlineSkeleton className="h-3 w-12" />
            <InlineSkeleton className="h-3 w-6" />
          </span>
        )}
        <span
          className={cn(LIBRARY_UPDATED_SLOT_CLASS, "h-4 items-center")}
          data-slot="library-updated"
        >
          <InlineSkeleton className="h-3 w-16" />
        </span>
        <div className={LIBRARY_EDITOR_SLOT_CLASS} data-slot="library-editor">
          <Skeleton className="size-6 rounded-full" />
        </div>
      </div>
    </div>
  </li>
);

/** How many rows a kind's own tab draws while it loads. */
const TAB_PENDING_ROWS = 6;

const pendingRowKeys = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `row-${String(index)}`);

/** A tab's count while it loads. */
const TabCountPending = () => (
  <span className="flex h-4 items-center">
    <InlineSkeleton className="h-2.5 w-3" />
  </span>
);

/**
 * The library while it loads: the toolbar row drawn for real (tabs, search,
 * sort, New), and each kind's group, its rows shimmering in. A kind's own
 * tab draws its rows alone, as the loaded tab does.
 */
export const IntelligenceLibraryPendingView = ({
  canCreate,
  kinds,
  sort,
  tab,
}: {
  /** Whether the page will offer New: the member may create a shown kind. */
  canCreate: boolean;
  /** The kinds the member's library shows; none while unknown. */
  kinds: readonly LibraryKind[];
  sort: LibrarySort;
  tab: LibraryTab;
}) => {
  // How many rows a group has only the data says, so the groups under the first
  // arrive with the page.
  const shownKinds =
    tab === "all" ? kinds.slice(0, 1) : kinds.filter((kind) => tab === kind);
  const rowCount = tab === "all" ? ALL_TAB_GROUP_PREVIEW : TAB_PENDING_ROWS;
  const tabs: { key: string; label: ReactNode }[] = [
    {
      key: "all",
      label: (
        <LibraryTabLabel
          label={<PendingText barClassName="w-5" id="common.all" />}
          quietLabel={<TabCountPending />}
        />
      ),
    },
    ...kinds.map((kind) => ({
      key: kind,
      label: (
        <LibraryTabLabel
          label={
            <PendingText
              barClassName="w-14"
              id={LIBRARY_KIND_PRESENTATION[kind].title}
            />
          }
          quietLabel={<TabCountPending />}
        />
      ),
    })),
    {
      key: "books",
      label: (
        <LibraryTabLabel
          label={<PendingText barClassName="w-12" id="internalLibrary.title" />}
          quietLabel={null}
        />
      ),
    },
  ];
  const activeIndex = Math.max(
    0,
    tabs.findIndex((entry) => entry.key === tab),
  );
  // The loading tabs are a face already, so the measure reads them as drawn.
  const tabsFace = <TabsFace activeIndex={activeIndex} size="sm" tabs={tabs} />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <CollectionToolbarRow
        create={
          canCreate && (
            <ButtonFace size="xs" variant="default">
              <CollectionCreateContent
                label={
                  <PendingText barClassName="w-8" id="knowledge.library.new" />
                }
              />
            </ButtonFace>
          )
        }
        menu={
          <ButtonFace size="xs" variant="ghost">
            <CollectionMenuTriggerContent label={tabs[activeIndex]?.label} />
          </ButtonFace>
        }
        search={
          <SearchFieldFace
            // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
            className="min-w-0 flex-1 @2xl/collection-toolbar:w-64 @2xl/collection-toolbar:flex-none"
            size="sm"
          >
            <PendingText
              barClassName="w-28"
              id="knowledge.library.searchPlaceholder"
            />
          </SearchFieldFace>
        }
        slot={LIBRARY_TOOLBAR_SLOT}
        tabs={tabsFace}
        tabsMeasure={tabsFace}
        view={
          <ButtonFace size="xs" variant="ghost">
            <CollectionSortChipContent
              direction={<CollectionSortDirectionIcon desc={sort.desc} />}
              label={
                <PendingText
                  barClassName="w-14"
                  id={LIBRARY_SORT_LABEL_KEYS[sort.key]}
                />
              }
            />
          </ButtonFace>
        }
      />
      <div className="min-h-0 flex-1 overflow-hidden">
        <IntelligenceLibraryBody busy>
          {shownKinds.map((kind) => {
            const presentation = LIBRARY_KIND_PRESENTATION[kind];
            const rows = (
              <List key={kind}>
                {pendingRowKeys(rowCount).map((key, index) => (
                  <LibraryRowPending
                    counted={LIBRARY_USAGE_COUNTED[kind]}
                    icon={presentation.icon}
                    index={index}
                    key={key}
                  />
                ))}
              </List>
            );
            if (tab !== "all") {
              return rows;
            }
            return (
              <ListGroup aria-hidden="true" data-kind={kind} key={kind}>
                <ListGroupHeader>
                  <ListGroupHeading>
                    <ListGroupTitle>
                      <PendingText
                        barClassName="w-20"
                        id={presentation.title}
                      />
                    </ListGroupTitle>
                    <div className="text-muted-foreground text-xs">
                      <PendingText
                        barClassName="w-56"
                        id={presentation.description}
                      />
                    </div>
                  </ListGroupHeading>
                </ListGroupHeader>
                {rows}
              </ListGroup>
            );
          })}
        </IntelligenceLibraryBody>
      </div>
    </div>
  );
};
