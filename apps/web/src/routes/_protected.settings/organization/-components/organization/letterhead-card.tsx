import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { MAX_ORGANIZATION_LETTERHEAD_BYTES } from "@stll/api-contract/organization-letterhead";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";

import { LetterheadSettingsSection } from "@/components/letterhead/letterhead-settings-section";
import { useLetterheadStatus } from "@/components/letterhead/use-letterhead-status";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { isDocxFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import {
  APIError,
  isUnconfirmedWriteError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import {
  describeUserError,
  notifyUserError,
  notifyUserProblem,
} from "@/lib/errors/user-toast";
import { uploadFileTooLargeMessage } from "@/lib/files/upload-file-validation";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

type ChangeLetterhead =
  | { type: "upload"; file: File; revision: string }
  | { type: "remove"; revision: string };

export const OrganizationLetterheadCard = () => {
  const t = useTranslations();
  const { canRead, failed, organizationId, pending, fetching, retry, status } =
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
      mutation: "updateOrganizationLetterhead",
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
    saveOrder: SETTINGS_SAVE_ORDER.letterhead(organizationId),
    onError: (error, change: ChangeLetterhead) => {
      // The next attempt needs the stored revision, which a refusal can mean
      // is newer than the one shown.
      if (!isUnconfirmedWriteError(error)) {
        detached(retry(), "organization-letterhead.reread-after-refusal");
      }
      if (change.type === "remove") {
        return;
      }
      notifyUserError(error, t("errors.actionFailed"), {
        description: t("common.letterhead.description"),
      });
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
      <LetterheadSettingsSection
        status={status}
        failed={failed}
        canEdit={canEdit}
        busy={busy}
        retry={retry}
        onUpload={upload}
        onRemove={setRemoveRevision}
      />
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={title}
        confirmLabel={t("common.remove")}
        description={t("common.letterhead.remove")}
        describeFailure={(error) =>
          APIError.is(error) &&
          error.status === 409 &&
          error.code === "conflict"
            ? t("styleSets.compose.inUse")
            : describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("admin.deleteTypeToConfirm", { name: title })}
        loading={mutation.isPending}
        onConfirm={async () => {
          if (removeRevision !== null) {
            await mutation.mutateAsync({
              type: "remove",
              revision: removeRevision,
            });
          }
          return "done";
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
