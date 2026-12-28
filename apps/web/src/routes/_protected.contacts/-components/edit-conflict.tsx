import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";

type EditConflictProps = {
  surface: "contact-field" | "contact-notes";
  /** What stands in the record now. */
  theirs: string;
  isSaving: boolean;
  /** Why the typed text cannot be saved as it is. */
  keepMineProblem?: string | null | undefined;
  onKeepMine: () => void;
  onTakeTheirs: () => void;
};

/**
 * The record changed under an open edit: both texts show until one is chosen,
 * and the page asks before it is left. Nothing is saved without the choice.
 */
export const EditConflict = ({
  surface,
  theirs,
  isSaving,
  keepMineProblem = null,
  onKeepMine,
  onTakeTheirs,
}: EditConflictProps) => {
  const t = useTranslations();
  const blocker = useUnsavedWork({
    surface,
    guard: "confirm-navigation",
    isDirty: true,
  });
  return (
    <>
      <UnsavedWorkDialog blocker={blocker} />
      <div className="grid w-full gap-2 text-sm" role="alert">
        <p>{t("clauses.saveConflictDescription")}</p>
        <p className="wrap-break-word whitespace-pre-wrap" dir="auto">
          {theirs || "—"}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={isSaving || keepMineProblem !== null}
            disabledReason={keepMineProblem ?? t("common.saving")}
            onClick={onKeepMine}
            type="button"
          >
            {t("clauses.keepMyText")}
          </Button>
          <Button
            disabled={isSaving}
            disabledReason={t("common.saving")}
            onClick={onTakeTheirs}
            type="button"
            variant="outline"
          >
            {t("clauses.takeTheirText")}
          </Button>
        </div>
      </div>
    </>
  );
};
