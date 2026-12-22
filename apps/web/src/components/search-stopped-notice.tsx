import { useTranslations } from "use-intl";

/**
 * Stands where a search that stopped on its budget ends: in place of "no
 * results" when it found nothing, under the results when it found some.
 */
export const SearchStoppedNotice = () => {
  const t = useTranslations();
  return (
    <p className="text-muted-foreground p-4 text-center text-sm" role="status">
      {t("caseLaw.searchStopped")}
    </p>
  );
};
