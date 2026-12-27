import { useRouter } from "expo-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { EmptyCard } from "@/components/empty-state-screen";

/** Nothing left to do, or nothing that matches the filter or the search. */
export const NoTasks = ({
  canAdd,
  hasMore,
  mineOpen,
  query,
}: {
  canAdd: boolean;
  /** Whether the server holds tasks the search has not seen yet. */
  hasMore: boolean;
  mineOpen: boolean;
  query: string;
}) => {
  const t = useTranslations("tasks");
  const search = useTranslations("search");
  const router = useRouter();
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
  return (
    <EmptyCard
      action={
        canAdd ? (
          <Button
            onPress={() => {
              router.push("/task/new");
            }}
          >
            {t("newTask")}
          </Button>
        ) : undefined
      }
      title={t("emptyTitle")}
    />
  );
};
