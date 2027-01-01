import { RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";

export const PersonalDataExportCardPending = () => {
  const t = useRowsLabel();
  const description = t("settings.account.personalDataExportDescription");
  const otherChats = t("settings.account.personalDataExportOtherChats");
  return (
    <RowsSection title={t("settings.account.security.yourData")}>
      <RowsSkeleton
        media
        title={t("settings.account.personalDataExportTitle")}
        description={
          typeof description === "string" && typeof otherChats === "string"
            ? `${description} ${otherChats}`
            : description
        }
        control="button"
      />
    </RowsSection>
  );
};
