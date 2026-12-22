import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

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

export const LetterheadSettingsSection = ({
  status,
  failed,
  canEdit,
  busy,
  retry,
  onUpload,
  onRemove,
}: Props) => {
  const t = useTranslations();
  return (
    <SettingsSection
      title={t("common.letterhead.title")}
      description={t("common.letterhead.description")}
    >
      {failed && (
        <SettingsRow
          title={<span role="alert">{t("common.somethingWentWrong")}</span>}
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => detached(retry(), "letterhead.refetch")}
          >
            {t("common.retry")}
          </Button>
        </SettingsRow>
      )}
      {!failed && status === null && (
        <SettingsRow title={t("common.loading")} />
      )}
      {!failed && status !== null && (
        <SettingsRow
          title={
            <span role="status">
              {status.configured ? t("common.active") : t("common.none")}
            </span>
          }
        >
          {canEdit && (
            <div className="flex flex-wrap gap-2">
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
                variant="outline"
              >
                {status.configured
                  ? t("common.letterhead.replace")
                  : t("common.chooseFile")}
              </Button>
              {status.configured && (
                <Button
                  disabled={busy}
                  disabledReason={t("common.loading")}
                  onClick={() => onRemove(status.revision)}
                  size="sm"
                  type="button"
                  variant="destructive"
                >
                  {t("common.remove")}
                </Button>
              )}
            </div>
          )}
        </SettingsRow>
      )}
    </SettingsSection>
  );
};
