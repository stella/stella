import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { SEARCH_PAGE_END } from "@stll/api-contract/search";
import type { SearchPageEnd } from "@stll/api-contract/search";
import { Text } from "@stll/ui/text";

import { EmptyCard } from "@/components/empty-state-screen";

/**
 * Where a search that stopped on its budget ends: in place of "no results"
 * when it found nothing, under the results when it found some, as on the web.
 */
export const SearchStoppedNote = ({ label }: { label: string }) => (
  <Text className="p-4 text-center" variant="caption">
    {label}
  </Text>
);

/**
 * An empty list: without a search the jurisdiction holds no decision, and
 * only a finished search found nothing. One that stopped found
 * nothing yet, and an empty page with a next one says nothing while the end
 * reader loads on past it.
 */
export const NoDecisions = ({
  end,
  query,
}: {
  end: SearchPageEnd;
  query: string;
}) => {
  const t = useTranslations("law");
  switch (end) {
    case SEARCH_PAGE_END.STOPPED:
      return <SearchStoppedNote label={t("searchStopped")} />;
    case SEARCH_PAGE_END.MORE:
      return null;
    case SEARCH_PAGE_END.COMPLETE:
      return query === "" ? (
        <EmptyCard title={t("emptyTitle")} />
      ) : (
        <EmptyCard description={t("noResultsHint")} title={t("noResults")} />
      );
    default:
      end satisfies never;
      return panic("Unhandled search page end");
  }
};
