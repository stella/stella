import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { useAnalytics } from "@/lib/analytics/provider";
import { notifyUserError } from "@/lib/errors/user-toast";
import { filesKeys } from "@/lib/files/queries";
import {
  ENTITY_VERSION_UPLOAD_RESULT,
  type EntityVersionUploadResult,
  uploadEntityVersion,
} from "@/lib/files/upload-entity-version";
import { entityVersionsKeys } from "@/lib/workspaces/queries/entity-versions";

type EntityVersionUploadTarget = {
  workspaceId: string;
  entityId: string;
};

/** Adds a chosen or dropped file as a document's next version and tells the
 * person when that did not happen. */
export const useEntityVersionUpload = ({
  workspaceId,
  entityId,
}: EntityVersionUploadTarget) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const [isUploading, setIsUploading] = useState(false);

  // The upload replaces the entity's current file bytes; open viewers must not
  // keep the previous version's cached buffer.
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: entityVersionsKeys.all({ workspaceId, entityId }),
      }),
      queryClient.invalidateQueries({ queryKey: filesKeys.all() }),
    ]);
  };

  const settle = async (result: EntityVersionUploadResult) => {
    switch (result.type) {
      case ENTITY_VERSION_UPLOAD_RESULT.cancelled:
        return;
      case ENTITY_VERSION_UPLOAD_RESULT.failed:
        analytics.captureError(result.error, {
          fingerprintKey: "useEntityVersionUpload:failure",
          scope: {
            type: "handler",
            handlerId: "useEntityVersionUpload:failure",
          },
        });
        notifyUserError(
          result.error,
          t("workspaces.files.versionUploadFailed"),
        );
        // A failed reply does not prove that the version was not saved.
        await refresh();
        return;
      case ENTITY_VERSION_UPLOAD_RESULT.uploaded:
        await refresh();
        return;
      default:
        result satisfies never;
        panic(`Unhandled entity version upload: ${String(result)}`);
    }
  };

  const upload = async (file: File) => {
    setIsUploading(true);
    await settle(await uploadEntityVersion({ workspaceId, entityId, file }));
    setIsUploading(false);
  };

  return { isUploading, upload };
};
