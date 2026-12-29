import { useTranslations } from "use-intl";

import { EditConflict } from "@/components/edit-conflict";

import type { useTextFieldSave } from "./use-text-field-save";

export const FieldSaveConflict = ({
  choice,
  title,
}: {
  choice: ReturnType<typeof useTextFieldSave>["choice"];
  title: string;
}) => {
  const t = useTranslations();
  return (
    choice && (
      <EditConflict
        key={choice.updatedAt}
        title={title}
        text={choice.value || t("common.empty")}
        busy={choice.busy}
        onKeep={choice.keep}
        onTake={choice.take}
      />
    )
  );
};
