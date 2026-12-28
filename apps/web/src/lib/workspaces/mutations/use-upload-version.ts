import { useMutation } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { useAnalytics } from "@/lib/analytics/provider";
import {
  ClientOperationError,
  USER_SAFE_CLIENT_OPERATIONS,
} from "@/lib/errors/client";
import { notifyUserError } from "@/lib/errors/user-toast";
import { extensionMatches } from "@/lib/files/file-extension";
import { ENTITY_VERSION_UPLOAD_RESULT } from "@/lib/files/upload-entity-version";
import { useSendEntityVersion } from "@/lib/files/use-entity-version-upload";

type UploadVersionVars = {
  workspaceId: string;
  entityId: string;
  /** The existing entity's filename, used for extension validation */
  entityFileName: string | null | undefined;
  file: File;
};

const UPLOAD_VERSION_CANCELLED_ACTION = "upload-version-cancelled";

export const useUploadVersion = () => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const sendEntityVersion = useSendEntityVersion();

  return useMutation({
    mutationFn: async ({
      workspaceId,
      entityId,
      entityFileName,
      file,
    }: UploadVersionVars) => {
      // Validate extension match before upload
      if (
        !extensionMatches({
          entityFileName,
          uploadFileName: file.name,
        })
      ) {
        return Result.err(
          new ClientOperationError({
            action: USER_SAFE_CLIENT_OPERATIONS.uploadVersion,
            message: t(
              "workspaces.files.versionOrNewFile.extensionMismatchError",
            ),
          }),
        );
      }

      const uploaded = await sendEntityVersion({
        workspaceId,
        entityId,
        file,
      });
      switch (uploaded.type) {
        case ENTITY_VERSION_UPLOAD_RESULT.cancelled:
          return Result.err(
            new ClientOperationError({
              action: UPLOAD_VERSION_CANCELLED_ACTION,
              message: "Version upload cancelled",
            }),
          );
        case ENTITY_VERSION_UPLOAD_RESULT.failed:
          return Result.err(uploaded.error);
        case ENTITY_VERSION_UPLOAD_RESULT.uploaded:
          return Result.ok(uploaded);
        default:
          uploaded satisfies never;
          return panic(`Unhandled version upload: ${String(uploaded)}`);
      }
    },
    onSuccess: (result) => {
      if (Result.isError(result)) {
        if (
          ClientOperationError.is(result.error) &&
          result.error.action === UPLOAD_VERSION_CANCELLED_ACTION
        ) {
          return;
        }
        analytics.captureError(result.error, {
          fingerprintKey: "useUploadVersion:failure",
          scope: { type: "handler", handlerId: "useUploadVersion:failure" },
        });
        notifyUserError(
          result.error,
          t("workspaces.files.versionUploadFailed"),
        );
        return;
      }

      stellaToast.add({
        title: t("workspaces.files.versionUploaded"),
        type: "success",
      });
    },
  });
};
