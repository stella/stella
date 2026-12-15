import { RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";

export const PersonalDataExportCardPending = () => {
  const t = useRowsLabel();
  return (
    <RowsSection title={t("settings.account.security.yourData")}>
      <RowsSkeleton
        media
        title={t("settings.account.personalDataExportTitle")}
        description={t("settings.account.personalDataExportDescription")}
        control="button"
      />
    </RowsSection>
  );
};
