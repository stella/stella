// Passive regression fixture for `collection-empty-owner/collection-empty-owner`.

import type { ReactNode } from "react";

declare const t: (key: string, values?: Record<string, string>) => string;
declare const Button: (props: {
  children: ReactNode;
  onClick: () => void;
  disabledReason?: string;
}) => ReactNode;
declare const EmptyScreen: (props: { title: string }) => ReactNode;
declare const ListEmpty: (props: { children: ReactNode }) => ReactNode;
declare const ListItem: (props: { children: ReactNode }) => ReactNode;
declare const ComboboxEmpty: (props: { children: ReactNode }) => ReactNode;
declare const SearchField: (props: { clearLabel: string }) => ReactNode;
declare const CollectionEmpty: (props: {
  layout: "page";
  noRecords: ReactNode;
  search: { query: string } | null;
}) => ReactNode;

export const HandBuiltEmpty = ({ clear }: { clear: () => void }) => (
  <div>
    {/* oxlint-disable-next-line collection-empty-owner/collection-empty-owner -- fixture proves a bare first-use screen is rejected */}
    <EmptyScreen title={t("contacts.emptyTitle")} />
    <Button onClick={clear}>
      {/* oxlint-disable-next-line collection-empty-owner/collection-empty-owner -- fixture proves a hand-built search-miss recovery is rejected */}
      {t("common.clearSearch")}
    </Button>
  </div>
);

const UploadFirstUseScreen = () => (
  <EmptyScreen title={t("workspaces.emptyDocuments.title")} />
);

export const MissBesideSearch = ({ query }: { query: string }) => (
  <div>
    <SearchField clearLabel={t("common.clearSearch")} />
    {/* oxlint-disable-next-line collection-empty-owner/collection-empty-owner -- fixture proves the empty row of a searchable list is rejected */}
    <ListEmpty>{query}</ListEmpty>
    <p>
      {/* oxlint-disable-next-line collection-empty-owner/collection-empty-owner -- fixture proves hand-built miss copy is rejected */}
      {t("inspector.mailbox.noMatches", { query })}
    </p>
    {/* oxlint-disable-next-line collection-empty-owner/collection-empty-owner -- fixture proves an ignored search is rejected */}
    <CollectionEmpty layout="page" noRecords="None" search={null} />
    {/* oxlint-disable-next-line collection-empty-owner/collection-empty-owner -- fixture proves a named first-use screen outside noRecords is rejected */}
    <UploadFirstUseScreen />
  </div>
);

// expect-clean: collection-empty-owner/collection-empty-owner
export const OwnedEmpty = ({ clear }: { clear: () => void }) => (
  <div>
    <SearchField clearLabel={t("common.clearSearch")} />
    <CollectionEmpty
      layout="page"
      noRecords={<EmptyScreen title={t("contacts.emptyTitle")} />}
      search={{ query: "" }}
    />
    <CollectionEmpty
      layout="page"
      noRecords={<UploadFirstUseScreen />}
      search={{ query: "" }}
    />
    <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>
    <ListItem>
      <Button onClick={clear}>{t("common.loadMore")}</Button>
    </ListItem>
    <Button disabledReason={t("workspaces.filters.noMatches")} onClick={clear}>
      {t("common.clearFilters")}
    </Button>
  </div>
);
