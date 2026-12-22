import { useTranslations } from "use-intl";

/** Somebody else changed the skill, so what was typed here is not saved. */
export const SkillTextConflict = () => {
  const t = useTranslations();
  return (
    <p className="text-destructive px-6 py-2 text-sm" role="alert">
      {t("errors.apiCodes.versionConflict")}{" "}
      {t("folio.editSessionReleasedUnsaved")}
    </p>
  );
};
