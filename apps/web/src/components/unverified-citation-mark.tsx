import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";

/** The word beside a quotation no source was found for, and why it is there. */
export const UnverifiedCitationMark = () => {
  const t = useTranslations();
  return (
    <DottedDetail
      data-slot="unverified-citation"
      detail={t("common.unverifiedCitationHint")}
      title={t("common.unverified")}
    >
      {t("common.unverified")}
    </DottedDetail>
  );
};
