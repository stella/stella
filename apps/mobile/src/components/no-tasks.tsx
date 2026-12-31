import { useTranslations } from "use-intl";

import { EmptyCard } from "@/components/empty-state-screen";

/** Nothing left to do, or nothing that matches the filter or the search. */
export const NoTasks = ({
  hasMore,
  mineOpen,
  query,
}: {
  /** Whether the server holds tasks the search has not seen yet. */
  hasMore: boolean;
  mineOpen: boolean;
  query: string;
}) => {
  const t = useTranslations("tasks");
  const search = useTranslations("search");
  if (query !== "") {
    // The list's end offers the rest; until then nothing is known to be missing.
    return hasMore ? null : (
      <EmptyCard
        description={search("noResults", { query })}
        title={search("noResultsTitle")}
      />
    );
  }
  if (!mineOpen) {
    return (
      <EmptyCard
        description={t("emptyFilteredDescription")}
        title={t("emptyFilteredTitle")}
      />
    );
  }
  // The bar's + adds one; a second button here would be the same action.
  return <EmptyCard title={t("emptyTitle")} />;
};
