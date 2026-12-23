import { useTranslations } from "use-intl";

import { ToggleRow } from "@stll/ui/rows";

import { useCheckCitationsWhileWriting } from "@/features/case-law/citation-check/use-check-citations-while-writing";

/** The account's "Check citations while I write": off, the document editor
 *  checks a citation only when asked. */
export const CheckCitationsWhileWritingRow = () => {
  const t = useTranslations();
  const { checked, isSaving, save } = useCheckCitationsWhileWriting();

  return (
    <ToggleRow
      checked={checked}
      description={t("settings.account.checkCitationsWhileWritingDescription")}
      onChange={save}
      state={isSaving ? { type: "pending" } : undefined}
      title={t("settings.account.checkCitationsWhileWriting")}
    />
  );
};
