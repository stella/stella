import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

type DraftConflictNoticeProps = {
  conflicts: readonly { label: string; release: () => void }[];
};

/** Says that what is being edited changed elsewhere, and offers to take the
 *  newer version. Shown in place of the way to save. */
export const DraftConflictNotice = ({
  conflicts,
}: DraftConflictNoticeProps) => {
  const t = useTranslations();
  if (conflicts.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-2">
      <p role="alert">
        {conflicts.map(({ label }) => label).join(", ")}.{" "}
        {t("errors.apiCodes.versionConflict")}{" "}
        {t("common.reloadDiscardChanges")}
      </p>
      <Button
        className="self-start"
        onClick={() => {
          for (const { release } of conflicts) {
            release();
          }
        }}
        type="button"
      >
        {t("common.reload")}
      </Button>
    </div>
  );
};
