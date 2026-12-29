import { useTranslations } from "use-intl";

import { EditConflict } from "@/components/edit-conflict";

import type { useTextFieldSave } from "./use-text-field-save";

export const UnsavedFieldText = ({ text }: { text: string | null }) => {
  const t = useTranslations();
  return text === null ? null : (
    <div className="grid gap-1">
      <span className="text-warning text-xs font-medium">
        {t("common.notSaved")}
      </span>
      <p
        className="text-sm wrap-anywhere whitespace-pre-wrap select-text"
        dir="auto"
      >
        {text || t("common.empty")}
      </p>
    </div>
  );
};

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
