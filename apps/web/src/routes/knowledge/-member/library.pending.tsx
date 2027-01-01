import {
  ButtonFace,
  FieldTriggerFace,
  SearchFieldFace,
  TabsFace,
} from "@stll/ui/control-face";
import { LibraryIcon, PlusIcon } from "@stll/ui/icons";
import { ListItemSkeleton } from "@stll/ui/list-shell";

import {
  CollectionMenuTriggerContent,
  CollectionSortChipContent,
  CollectionSortDirectionIcon,
  CollectionToolbarRow,
} from "@/components/collection-toolbar.pending";
import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import {
  LIBRARY_KIND_PRESENTATION,
  LIBRARY_TOOLBAR_SLOT,
  LibraryTabLabel,
} from "@/features/knowledge/views/intelligence-library.pending";
import {
  LibraryFilterBarFrame,
  LibraryRailFrame,
  LibraryRailHeading,
  LibraryRailScopes,
} from "@/features/library/components/library-frame.pending";
import { LIBRARY_KINDS } from "@/lib/knowledge/intelligence-library.logic";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

const ROW_KEYS = ["a", "b", "c"];

const BOOKS_LABEL = (
  <LibraryTabLabel
    label={<PendingText barClassName="w-12" id="internalLibrary.title" />}
    quietLabel={null}
  />
);

const TABS = [
  {
    key: "all",
    label: (
      <LibraryTabLabel
        label={<PendingText barClassName="w-5" id="common.all" />}
        quietLabel={null}
      />
    ),
  },
  ...LIBRARY_KINDS.map((kind) => ({
    key: kind,
    label: (
      <LibraryTabLabel
        label={
          <PendingText
            barClassName="w-14"
            id={LIBRARY_KIND_PRESENTATION[kind].title}
          />
        }
        quietLabel={null}
      />
    ),
  })),
  { key: "books", label: BOOKS_LABEL },
];

const LibraryToolbarPending = ({ canCreate }: { canCreate: boolean }) => {
  const tabs = <TabsFace activeIndex={TABS.length - 1} size="sm" tabs={TABS} />;
  return (
    <CollectionToolbarRow
      create={
        canCreate && (
          <ButtonFace size="xs" variant="default">
            <PlusIcon className="size-3.5" />
            <PendingText barClassName="w-10" id="common.import" />
          </ButtonFace>
        )
      }
      menu={
        <ButtonFace size="xs" variant="ghost">
          <CollectionMenuTriggerContent label={BOOKS_LABEL} />
        </ButtonFace>
      }
      search={
        <SearchFieldFace
          // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
          className="min-w-0 flex-1 @2xl/collection-toolbar:w-64 @2xl/collection-toolbar:flex-none"
          size="sm"
        >
          <span className="md:hidden">
            <PendingText barClassName="w-12" id="navigation.search" />
          </span>
          <span className="hidden md:inline">
            <PendingText
              barClassName="w-28"
              id="internalLibrary.searchBooksPlaceholder"
            />
          </span>
        </SearchFieldFace>
      }
      slot={LIBRARY_TOOLBAR_SLOT}
      tabs={tabs}
      tabsMeasure={tabs}
      view={
        <ButtonFace size="xs" variant="ghost">
          <CollectionSortChipContent
            direction={<CollectionSortDirectionIcon desc />}
            label={<PendingText barClassName="w-14" id="common.lastUpdated" />}
          />
        </ButtonFace>
      }
    />
  );
};

/** The books' rows before their books. */
export const LibraryBooksPending = () => (
  <ul aria-hidden="true" className="divide-y">
    {ROW_KEYS.map((key, index) => (
      <ListItemSkeleton index={index} key={key} />
    ))}
  </ul>
);

/** The books page before its books: every book, the newest change first. */
export const LibraryPending = framePendingView(() => {
  const cache = usePendingCache();
  const canCreate =
    cache !== null && cachedRoleGrants(cache, { libraryWork: ["create"] });
  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      <LibraryToolbarPending canCreate={canCreate} />
      <div className="flex min-h-0 flex-1">
        <LibraryRailFrame>
          <LibraryRailScopes>
            <ButtonFace
              className="w-full justify-start"
              size="xs"
              variant="secondary"
            >
              <LibraryIcon className="text-muted-foreground size-3.5 shrink-0" />
              <PendingText barClassName="w-14" id="internalLibrary.allBooks" />
            </ButtonFace>
          </LibraryRailScopes>
          <LibraryRailHeading
            action={
              canCreate && (
                <ButtonFace size="icon-xs" variant="ghost">
                  <PlusIcon className="size-3.5" />
                </ButtonFace>
              )
            }
          >
            <PendingText
              barClassName="w-16"
              id="internalLibrary.collectionsHeading"
            />
          </LibraryRailHeading>
        </LibraryRailFrame>
        <div className="flex min-w-0 flex-1 flex-col">
          <LibraryFilterBarFrame
            filters={
              <FieldTriggerFace className="min-h-8 w-fit min-w-36 sm:min-h-7">
                <PendingText
                  barClassName="w-14"
                  id="internalLibrary.allTypes"
                />
              </FieldTriggerFace>
            }
            title={
              <span className="text-xs font-medium">
                <PendingText
                  barClassName="w-14"
                  id="internalLibrary.allBooks"
                />
              </span>
            }
          />
          <LibraryBooksPending />
        </div>
      </div>
    </div>
  );
});
