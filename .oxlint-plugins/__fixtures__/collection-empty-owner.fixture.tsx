// Passive regression fixture for `collection-empty-owner/collection-empty-owner`.

import type { ReactNode } from "react";

declare const t: (key: string) => string;
declare const Button: (props: {
  children: ReactNode;
  onClick: () => void;
}) => ReactNode;
declare const EmptyScreen: (props: { title: string }) => ReactNode;
declare const SearchField: (props: { clearLabel: string }) => ReactNode;
declare const CollectionEmpty: (props: {
  layout: "page";
  noRecords: ReactNode;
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

// expect-clean: collection-empty-owner/collection-empty-owner
export const OwnedEmpty = () => (
  <div>
    <SearchField clearLabel={t("common.clearSearch")} />
    <CollectionEmpty
      layout="page"
      noRecords={<EmptyScreen title={t("contacts.emptyTitle")} />}
    />
  </div>
);
