import { RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";

export const TwoFactorCardPending = () => {
  const t = useRowsLabel();
  return (
    <RowsSkeleton
      media
      title={t("settings.account.twoFactor.authenticatorApp")}
      description={t("settings.account.twoFactor.description")}
      control="button"
    />
  );
};
