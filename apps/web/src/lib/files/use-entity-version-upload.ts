import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import { create } from "zustand";

import { stellaToast } from "@stll/ui/toast";

import { useAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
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

type UploadingEntitiesState = {
  /** One entry per running upload. */
  entityIds: readonly string[];
};

const useUploadingEntitiesStore = create<UploadingEntitiesState>(() => ({
  entityIds: [],
}));

const retainEntityUpload = (entityId: string) => {
  useUploadingEntitiesStore.setState(({ entityIds }) => ({
    entityIds: [...entityIds, entityId],
  }));
  return () => {
    useUploadingEntitiesStore.setState(({ entityIds }) => ({
      entityIds: entityIds.toSpliced(entityIds.indexOf(entityId), 1),
    }));
  };
};

/**
 * Rereads a document's versions and files. An upload replaces the current
 * file's bytes, so open viewers must not keep the previous version's cached
 * buffer.
 */
export const refreshEntityVersions = async (
  queryClient: QueryClient,
  { workspaceId, entityId }: EntityVersionUploadTarget,
) => {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: entityVersionsKeys.all({ workspaceId, entityId }),
    }),
    queryClient.invalidateQueries({ queryKey: filesKeys.all() }),
  ]);
};

type SendEntityVersionOptions = EntityVersionUploadTarget & {
  file: File;
  expectedPropertyId?: string | undefined;
  expectedCurrentVersionId?: string | undefined;
  /** Aborts the upload together with the surface that needs its answer. */
  signal?: AbortSignal | undefined;
};

/**
 * Owns a version upload while it runs. Its toast shows the progress and
 * offers Cancel wherever the person goes, so closing the surface that started
 * the upload neither hides it nor drops the file. The caller reports the
 * answer.
 */
export const useSendEntityVersion = () => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  return async ({
    workspaceId,
    entityId,
    expectedPropertyId,
    expectedCurrentVersionId,
    file,
    signal,
  }: SendEntityVersionOptions): Promise<EntityVersionUploadResult> => {
    const cancellation = new AbortController();
    const release = retainEntityUpload(entityId);
    const toastId = stellaToast.loading(t("common.uploading"), {
      description: file.name,
      action: {
        label: t("common.cancel"),
        onClick: () => cancellation.abort(),
      },
    });
    const result = await uploadEntityVersion({
      workspaceId,
      entityId,
      expectedPropertyId,
      expectedCurrentVersionId,
      file,
      signal:
        signal === undefined
          ? cancellation.signal
          : AbortSignal.any([signal, cancellation.signal]),
    });
    stellaToast.close(toastId);
    release();
    const refreshed = refreshEntityVersions(queryClient, {
      workspaceId,
      entityId,
    });
    if (result.type === ENTITY_VERSION_UPLOAD_RESULT.uploaded) {
      await refreshed;
    } else {
      // A lost or cancelled answer does not prove that the version was not
      // saved, and the person need not wait for the reread.
      detached(refreshed, "entity-version-upload.refresh");
    }
    return result;
  };
};

/** Adds a chosen or dropped file as a document's next version and tells the
 * person when that did not happen. */
export const useEntityVersionUpload = ({
  workspaceId,
  entityId,
}: EntityVersionUploadTarget) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const send = useSendEntityVersion();
  const isUploading = useUploadingEntitiesStore(({ entityIds }) =>
    entityIds.includes(entityId),
  );

  const upload = async (file: File) => {
    const result = await send({ workspaceId, entityId, file });
    switch (result.type) {
      case ENTITY_VERSION_UPLOAD_RESULT.cancelled:
      case ENTITY_VERSION_UPLOAD_RESULT.uploaded:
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
        return;
      default:
        result satisfies never;
        panic(`Unhandled entity version upload: ${String(result)}`);
    }
  };

  return { isUploading, upload };
};
