import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";
import { stellaToast } from "@stll/ui/toast";

import { ViewerOverlayBarCorner } from "@/components/inspector/viewer-overlay-bar";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { apiUrl } from "@/lib/api-url";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { fetchAuthenticatedDownload } from "@/lib/files/storage-fetch";
import { ENTITY_VERSION_UPLOAD_RESULT } from "@/lib/files/upload-entity-version";
import { useSendEntityVersion } from "@/lib/files/use-entity-version-upload";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { downloadFile } from "@/lib/utils";
import { invalidateCreatedEntities } from "@/lib/workspaces/mutations/create-file-upload-payload.logic";
import {
  uploadFileEntitiesBatched,
  useBatchUploadLabels,
} from "@/lib/workspaces/mutations/use-create-file-entities";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import {
  unsavedCopiesKeys,
  unsavedCopiesOptions,
} from "@/lib/workspaces/queries/unsaved-copies";
import type { UnsavedCopy } from "@/lib/workspaces/queries/unsaved-copies";

import { docxFromEditorState } from "./unsaved-copy-file";
import type { RestoredCopy } from "./unsaved-copy-file";

class UnsavedCopyActionError extends TaggedError("UnsavedCopyActionError")<{
  message: string;
  cause?: unknown;
}> {}

type DocumentTarget = { workspaceId: string; entityId: string };

/** A copy as a Word file, whichever form the server has it in. */
const fetchCopy = async (
  { workspaceId, entityId }: DocumentTarget,
  copy: UnsavedCopy,
): Promise<Result<RestoredCopy, unknown>> => {
  const fetched = await fetchAuthenticatedDownload({
    url: apiUrl(
      `/entities/${encodeURIComponent(workspaceId)}/entity/${encodeURIComponent(entityId)}/unsaved-copies/${encodeURIComponent(copy.id)}`,
    ),
  });
  if (Result.isError(fetched)) {
    return Result.err(fetched.error);
  }
  const { blob } = fetched.value;
  switch (copy.format) {
    case "docx":
      return Result.ok({
        file: new File([blob], copy.fileName, { type: blob.type }),
        holds: "document",
      });
    case "editor-state":
      return await docxFromEditorState(await blob.text(), copy.fileName);
    default:
      copy.format satisfies never;
      return panic("Unhandled copy format");
  }
};

type UnsavedCopiesNoticeProps = DocumentTarget & {
  canEdit: boolean;
  /** The copy whose text the open editor shows already. */
  copyInHand: UnsavedCopy["id"] | null;
  /** Ends the open edit, so that a new version has nothing to collide with. */
  finishEditing: (() => Promise<boolean>) | null;
};

/**
 * Above a document whose author has text of it that was never saved into it.
 * Only they are told, and only they decide: the document stays as it is until
 * they choose.
 */
export const UnsavedCopiesNotice = ({
  copyInHand,
  ...target
}: UnsavedCopiesNoticeProps) => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const view = queryView(
    useQuery(
      unsavedCopiesOptions({
        workspaceId: target.workspaceId,
        entityId: target.entityId,
        organizationId: activeOrganizationId,
        userId: id,
      }),
    ),
  );
  useQueryViewError(view, "UnsavedCopiesNotice:list");
  // A refusal after a change of access also hides what was loaded before.
  if (view.type !== "items" || queryViewError(view) !== undefined) {
    return null;
  }
  return view.items
    .filter((copy) => copy.id !== copyInHand)
    .map((copy) => <CopyNotice key={copy.id} copy={copy} {...target} />);
};

type CopyNoticeProps = Omit<UnsavedCopiesNoticeProps, "copyInHand"> & {
  copy: UnsavedCopy;
};

const useCopyActions = ({
  copy,
  finishEditing,
  workspaceId,
  entityId,
}: CopyNoticeProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const sendVersion = useSendEntityVersion();
  const labels = useBatchUploadLabels();
  const target = { workspaceId, entityId };

  const listAgain = async () =>
    await queryClient.invalidateQueries({
      queryKey: unsavedCopiesKeys.all(target),
    });

  /** Deletes exactly the text the person saw; a newer one stays. */
  const remove = async () => {
    const document = api
      .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
      .entity({ entityId: toSafeId<"entity">(entityId) });
    const response = await document["unsaved-copies"]({
      copyId: copy.id,
    }).delete({ revision: copy.revision });
    await listAgain();
    unwrapApiResponse(response);
  };

  /** The text has a place of its own now, so its copy may go. */
  const settle = async (restored: RestoredCopy) => {
    if (restored.holds === "words") {
      // The copy still has more than what was saved: only the person ends it.
      noteWordsOnly(restored);
      return;
    }
    const removed = await Result.tryPromise(remove);
    if (Result.isError(removed)) {
      notifyUserError(removed.error, t("folio.unsavedCopyNotDeleted"));
    }
  };

  const withFile = async (use: (restored: RestoredCopy) => Promise<void>) => {
    const done = await Result.tryPromise(async () => {
      const restored = (await fetchCopy(target, copy)).unwrap();
      await use(restored);
    });
    if (Result.isError(done)) {
      notifyUserError(done.error, t("folio.unsavedCopyActionFailedTitle"), {
        description: t("folio.unsavedCopyActionFailedDescription"),
      });
    }
  };

  const noteWordsOnly = ({ holds }: RestoredCopy) => {
    if (holds === "words") {
      stellaToast.add({
        title: t("folio.unsavedCopyWordsOnly"),
        type: "warning",
      });
    }
  };

  return {
    remove,
    download: async () =>
      await withFile(async (restored) => {
        downloadFile(restored.file, restored.file.name);
        noteWordsOnly(restored);
        await Promise.resolve();
      }),
    saveAsVersion: async () =>
      await withFile(async (restored) => {
        if (finishEditing !== null && !(await finishEditing())) {
          return;
        }
        const sent = await sendVersion({ ...target, file: restored.file });
        switch (sent.type) {
          case ENTITY_VERSION_UPLOAD_RESULT.cancelled:
            return;
          case ENTITY_VERSION_UPLOAD_RESULT.failed:
            throw new UnsavedCopyActionError({
              message: "The copy did not become a version",
              cause: sent.error,
            });
          case ENTITY_VERSION_UPLOAD_RESULT.uploaded:
            stellaToast.add({
              title: t("workspaces.files.versionUploaded"),
              type: "success",
            });
            await settle(restored);
            return;
          default:
            sent satisfies never;
            panic("Unhandled version upload");
        }
      }),
    saveSeparately: async () =>
      await withFile(async (restored) => {
        const properties = await queryClient.fetchQuery(
          propertiesOptions(workspaceId),
        );
        const propertyId = properties.find(
          ({ content }) => content.type === "file",
        )?.id;
        if (propertyId === undefined) {
          throw new UnsavedCopyActionError({
            message: "The matter has no column for files",
          });
        }
        // The upload tells of its own progress, failure and retry.
        const uploaded = await uploadFileEntitiesBatched({
          files: [restored.file],
          workspaceId,
          propertyId,
          parentId: copy.parentId,
          labels,
        });
        await invalidateCreatedEntities(queryClient, workspaceId);
        if (uploaded.length > 0) {
          await settle(restored);
        }
      }),
  };
};

const CopyNotice = (props: CopyNoticeProps) => {
  const { canEdit, copy } = props;
  const t = useTranslations();
  const format = useFormatter();
  const flight = useSingleFlight();
  const actions = useCopyActions(props);
  const run = (action: () => Promise<void>) =>
    detached(flight.run(action), "unsaved-copies-notice.action");
  const secondary = { disabled: flight.pending, size: "xs" } as const;
  return (
    <div aria-live="polite" className="shrink-0 px-3 pt-3" role="status">
      <ReviewOutOfDateNotice
        reasons={[
          {
            id: "kept",
            label: (
              <>
                <ViewerOverlayBarCorner />
                {t("folio.unsavedCopyNotice", {
                  time: format.dateTime(
                    new Date(copy.keptAt),
                    MEDIUM_DATE_SHORT_TIME_FORMAT,
                  ),
                })}
              </>
            ),
          },
          { id: "check", label: t("folio.unsavedCopyMayDiffer") },
        ]}
        secondaryAction={
          <>
            {canEdit && (
              <>
                <Button
                  loading={flight.pending}
                  onClick={() => run(actions.saveAsVersion)}
                  size="xs"
                  variant="outline"
                >
                  {t("clauses.saveAsVersion")}
                </Button>
                <Button
                  {...secondary}
                  onClick={() => run(actions.saveSeparately)}
                  variant="outline"
                >
                  {t("folio.unsavedCopySaveSeparately")}
                </Button>
              </>
            )}
            <Button
              {...secondary}
              onClick={() => run(actions.download)}
              variant="outline"
            >
              {t("common.downloadCopy")}
            </Button>
            <DestructiveConfirm
              cancelLabel={t("common.cancel")}
              confirmLabel={t("folio.unsavedCopyDelete")}
              describeFailure={(error) =>
                describeUserError(error, t("folio.unsavedCopyNotDeleted"))
              }
              description={t("folio.unsavedCopyDeleteDescription")}
              onConfirm={async () => {
                await actions.remove();
                return "done";
              }}
              title={t("folio.unsavedCopyDeleteTitle")}
              trigger={
                <Button {...secondary} variant="ghost">
                  {t("folio.unsavedCopyDelete")}
                </Button>
              }
            />
          </>
        }
      />
    </div>
  );
};
