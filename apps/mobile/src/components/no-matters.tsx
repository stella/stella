import { useRouter } from "expo-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { EmptyCard } from "@/components/empty-state-screen";
import { FirstUsePage, MattersPreview } from "@/components/first-use-page";

/** No matter yet, or none that matches what was searched for. */
export const NoMatters = ({
  canAdd,
  onOpenArchived,
  query,
}: {
  canAdd: boolean;
  onOpenArchived: () => void;
  query: string;
}) => {
  const t = useTranslations("matters");
  const search = useTranslations("search");
  const router = useRouter();
  if (query !== "") {
    return (
      <EmptyCard
        description={search("noResults", { query })}
        title={search("noResultsTitle")}
      />
    );
  }
  return (
    <FirstUsePage
      description={t("emptyDescription")}
      preview={<MattersPreview />}
    >
      {canAdd ? (
        <Button
          onPress={() => {
            router.push("/matter/new");
          }}
        >
          {t("newMatter")}
        </Button>
      ) : null}
      {/* The list's own menu is away, and every matter may be archived. */}
      <Button onPress={onOpenArchived} variant="ghost">
        {t("archivedMatters")}
      </Button>
    </FirstUsePage>
  );
};
