import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import { SettingsRow } from "@stll/ui/settings";

import type { WebApiRoutes } from "@/lib/api-contract";
import { detached } from "@/lib/detached";

type Props = {
  status:
    | WebApiRoutes["organization-settings"]["letterhead"]["get"]["response"][200]
    | null;
  failed: boolean;
  canEdit: boolean;
  busy: boolean;
  retry: () => Promise<void>;
  onUpload: (file: File, revision: string) => void;
  onRemove: (revision: string) => void;
};

/** The organization's letterhead as one row: whether one is stored, and its
 *  actions. */
export const LetterheadSettingsRow = ({
  status,
  failed,
  canEdit,
  busy,
  retry,
  onUpload,
  onRemove,
}: Props) => {
  const t = useTranslations();
  const statusLabel = (() => {
    if (status === null) {
      return t("common.loading");
    }
    return status.configured ? t("common.active") : t("common.none");
  })();
  return (
    <SettingsRow
      control="fill"
      description={t("settings.organization.letterheadHint")}
      title={t("common.letterhead.name")}
    >
      {failed ? (
        <>
          <span className="text-destructive text-sm" role="alert">
            {t("common.somethingWentWrong")}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => detached(retry(), "letterhead.refetch")}
          >
            {t("common.retry")}
          </Button>
        </>
      ) : (
        <span className="text-muted-foreground text-sm" role="status">
          {statusLabel}
        </span>
      )}
      {!failed && status !== null && canEdit && (
        <>
          {status.configured && (
            <Button
              disabled={busy}
              disabledReason={t("common.loading")}
              onClick={() => onRemove(status.revision)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("common.remove")}
            </Button>
          )}
          <Button
            disabled={busy}
            disabledReason={t("common.loading")}
            onClick={() =>
              openFilePicker({
                accept: ".docx",
                onPick: ([file]) => onUpload(file, status.revision),
              })
            }
            size="sm"
            type="button"
            variant="ghost"
          >
            {status.configured
              ? t("common.letterhead.replace")
              : t("common.chooseFile")}
          </Button>
        </>
      )}
    </SettingsRow>
  );
};
