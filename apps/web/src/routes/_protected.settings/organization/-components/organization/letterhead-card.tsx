import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { MAX_ORGANIZATION_LETTERHEAD_BYTES } from "@stll/api-contract/organization-letterhead";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import { openFilePicker } from "@stll/ui/file-picker";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

import { useLetterheadStatus } from "@/components/letterhead/use-letterhead-status";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { isDocxFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { uploadFileTooLargeMessage } from "@/lib/files/upload-file-validation";
import { resourceMutation } from "@/lib/workspace-realtime";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

type ChangeLetterhead =
  | { type: "upload"; file: File; revision: string }
  | { type: "remove"; revision: string };

export const OrganizationLetterheadCard = () => {
  const t = useTranslations();
  const { canRead, failed, pending, fetching, retry, status, queryKey } =
    useLetterheadStatus();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const queryClient = useQueryClient();
  const [removeRevision, setRemoveRevision] = useState<string | null>(null);
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "OrganizationLetterheadCard.save",
    },
    mutationFn: resourceMutation({
      mutation: "updateOrganizationSettings",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (change: ChangeLetterhead) => {
        const { revision } = change;
        switch (change.type) {
          case "upload":
            return invokeCapability(
              "organization-settings.letterhead.update",
              async (request) =>
                unwrapApiResponse(
                  await api["organization-settings"].letterhead.post(
                    { file: change.file, revision },
                    request,
                  ),
                ),
            );
          case "remove":
            return invokeCapability(
              "organization-settings.letterhead.delete",
              async (request) =>
                unwrapApiResponse(
                  await api["organization-settings"].letterhead.delete(
                    { revision },
                    request,
                  ),
                ),
            );
          default:
            change satisfies never;
            return panic("Unhandled letterhead action");
        }
      },
    }),
    invalidate: queryKey,
    invalidateOn: "settled",
    errorToast: {
      title: t("errors.actionFailed"),
      description: t("common.letterhead.description"),
    },
  });

  if (!canRead && !failed && !pending) {
    return null;
  }

  const busy = mutation.isPending || fetching;
  const title = t("common.letterhead.title");
  const upload = (file: File, revision: string) => {
    if (!isDocxFile(file)) {
      notifyUserProblem("expected", t("templates.invalidFileType"));
      return;
    }
    if (file.size > MAX_ORGANIZATION_LETTERHEAD_BYTES) {
      notifyUserProblem(
        "expected",
        uploadFileTooLargeMessage(MAX_ORGANIZATION_LETTERHEAD_BYTES),
      );
      return;
    }
    mutation.mutate({ type: "upload", file, revision });
  };

  return (
    <>
      <SettingsSection
        title={title}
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
                      onPick: ([file]) => upload(file, status.revision),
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
                    onClick={() => setRemoveRevision(status.revision)}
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
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={title}
        confirmLabel={t("common.remove")}
        description={t("common.letterhead.remove")}
        inputLabel={t("admin.deleteTypeToConfirm", { name: title })}
        loading={mutation.isPending}
        onConfirm={() => {
          if (removeRevision !== null) {
            mutation.mutate({ type: "remove", revision: removeRevision });
          }
        }}
        onOpenChange={(open) => {
          if (!open) {
            setRemoveRevision(null);
          }
        }}
        open={removeRevision !== null && canEdit}
        title={t("common.confirmAction")}
      />
    </>
  );
};
