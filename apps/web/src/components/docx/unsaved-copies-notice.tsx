import { useId, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { CircleCheckIcon, MoreHorizontalIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";
import { ScrollArea } from "@stll/ui/scroll-area";
import { stellaToast } from "@stll/ui/toast";

import { DocumentIcon } from "@/components/document-icon";
import { useIsPageHeld } from "@/hooks/use-is-page-held";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { reportActionFailure } from "@/lib/analytics/action-failure";
import { api } from "@/lib/api";
import { apiUrl } from "@/lib/api-url";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { fetchAuthenticatedDownload } from "@/lib/files/storage-fetch";
import { ENTITY_VERSION_UPLOAD_RESULT } from "@/lib/files/upload-entity-version";
import { useSendEntityVersion } from "@/lib/files/use-entity-version-upload";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { downloadFile } from "@/lib/utils";
import { invalidateCreatedEntities } from "@/lib/workspaces/mutations/create-file-upload-payload.logic";
import {
  uploadFileEntitiesBatched,
  useBatchUploadLabels,
} from "@/lib/workspaces/mutations/use-create-file-entities";
import { entitiesKeys, entityOptions } from "@/lib/workspaces/queries/entities";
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

type TextDownload = { holds: "text"; file: File };

/** A stored copy remains downloadable even if it cannot become a Word file. */
const fetchCopy = async (
  { workspaceId, entityId }: DocumentTarget,
  copy: UnsavedCopy,
): Promise<Result<RestoredCopy | TextDownload, unknown>> => {
  const fetched = await fetchAuthenticatedDownload({
    url: apiUrl(
      `/entities/${encodeURIComponent(workspaceId)}/entity/${encodeURIComponent(entityId)}/unsaved-copies/${encodeURIComponent(copy.id)}?revision=${copy.revision}`,
    ),
  });
  if (Result.isError(fetched)) {
    return Result.err(fetched.error);
  }
  const { blob } = fetched.value;
  if (blob.size === 0) {
    return Result.err(
      new UnsavedCopyActionError({ message: "Empty recovery file" }),
    );
  }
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
  opened?:
    | {
        revision: number;
        leave: () => Promise<void>;
        retry: (() => Promise<void>) | null;
      }
    | undefined;
  /** Ends the open edit, so that a new version has nothing to collide with. */
  finishEditing: (() => Promise<boolean>) | null;
};

const CopyCheckFailed = ({ retry }: { retry: () => Promise<unknown> }) => {
  const failureId = useId();
  const t = useTranslations();
  if (useIsPageHeld()) {
    return null;
  }
  return (
    <div
      role="status"
      className="text-muted-foreground flex items-center gap-2 px-3 pt-3 text-sm"
    >
      <span id={failureId}>{t("folio.unsavedCopyCheckFailed")}</span>
      <Button
        aria-describedby={failureId}
        variant="ghost"
        size="sm"
        onClick={() => detached(retry(), "unsaved-copies-notice.retry")}
      >
        {t("common.retry")}
      </Button>
    </div>
  );
};

/**
 * Above a document whose author has text of it that was never saved into it.
 * Only they are told, and only they decide: the document stays as it is until
 * they choose.
 */
export const UnsavedCopiesNotice = (props: UnsavedCopiesNoticeProps) => {
  const document = useQuery({
    ...entityOptions(props.workspaceId, props.entityId),
    refetchOnWindowFocus: "always",
  });
  const view = queryView(document);
  useQueryViewError(view, "UnsavedCopiesNotice:document");
  if (queryViewError(view) !== undefined) {
    return <CopyCheckFailed retry={document.refetch} />;
  }
  if (
    view.type !== "items" ||
    (!props.opened &&
      Object.hasOwn(view.items, "hasUnsavedCopies") &&
      !view.items.hasUnsavedCopies)
  ) {
    return null;
  }
  // An older server may omit the hint. Only an explicit negative skips the list.
  return (
    <ScrollArea axis="vertical" className="h-auto max-h-1/2 flex-none">
      <KeptCopies {...props} />
    </ScrollArea>
  );
};

type CopyPageProps = UnsavedCopiesNoticeProps & { before?: string };

const KeptCopies = ({
  before,
  copyInHand,
  opened,
  ...target
}: CopyPageProps) => {
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const [showNext, setShowNext] = useState(false);
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const query = useQuery(
    unsavedCopiesOptions({
      before,
      workspaceId: target.workspaceId,
      entityId: target.entityId,
      organizationId: activeOrganizationId,
      userId: id,
    }),
  );
  const view = queryView(query);
  useQueryViewError(view, "UnsavedCopiesNotice:list");
  // A refusal after a change of access also hides what was loaded before.
  if (queryViewError(view) !== undefined) {
    return <CopyCheckFailed retry={query.refetch} />;
  }
  if (view.type !== "items") {
    return null;
  }
  const { copies, nextCursor } = view.items;
  if (opened && !before) {
    const active = copies.find(
      (copy) => copy.id === copyInHand && copy.revision === opened.revision,
    );
    if (active) {
      return (
        <OpenCopy
          {...target}
          copy={active}
          retry={opened.retry}
          leave={opened.leave}
          earlier={false}
        />
      );
    }
    return query.isFetching ? null : <CopyCheckFailed retry={query.refetch} />;
  }
  const visible = copies.filter((copy) => copy.id !== copyInHand);
  const first = visible.at(0);
  if (!first) {
    return null;
  }
  const showAll = before !== undefined || expanded;
  const toggle =
    before === undefined && (visible.length > 1 || nextCursor)
      ? () => setExpanded(!expanded)
      : undefined;
  return (
    <>
      <CopyNotice
        key={first.id}
        copy={first}
        earlier={before !== undefined || first.id !== copies.at(0)?.id}
        {...target}
        toggle={toggle}
        expanded={expanded}
      />
      {showAll &&
        visible
          .slice(1)
          .map((copy) => (
            <CopyNotice key={copy.id} copy={copy} earlier {...target} />
          ))}
      {showAll &&
        nextCursor &&
        (showNext ? (
          <KeptCopies
            key={nextCursor}
            before={nextCursor}
            copyInHand={copyInHand}
            {...target}
          />
        ) : (
          <Button variant="ghost" onClick={() => setShowNext(true)}>
            {t("common.loadMore")}
          </Button>
        ))}
    </>
  );
};

type CopyNoticeProps = Omit<UnsavedCopiesNoticeProps, "copyInHand"> & {
  copy: UnsavedCopy;
  toggle?: (() => void) | undefined;
  expanded?: boolean;
  earlier: boolean;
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
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: entitiesKeys.detail(workspaceId, entityId),
        exact: true,
      }),
      queryClient.invalidateQueries({
        queryKey: unsavedCopiesKeys.all(target),
      }),
    ]);

  /** Deletes exactly the text the person saw; a newer one stays. */
  const remove = async () => {
    await invokeAppOnlyWrite("documents.unsaved-copies.delete", async () => {
      const document = api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .entity({ entityId: toSafeId<"entity">(entityId) });
      const response = await document["unsaved-copies"]({
        copyId: copy.id,
      }).delete({ revision: copy.revision });
      await listAgain();
      unwrapApiResponse(response);
    });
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

  const actionFailed = (error: unknown) =>
    notifyUserError(error, t("folio.unsavedCopyActionFailedTitle"), {
      description: t("folio.unsavedCopyActionFailedDescription"),
    });

  const withFile = async (
    use: (restored: RestoredCopy) => Promise<void>,
    downloadText?: (file: File) => void,
  ) => {
    const done = await Result.tryPromise(async () => {
      const restored = await fetchCopy(target, copy);
      if (Result.isError(restored)) {
        actionFailed(restored.error);
        return;
      }
      if (restored.value.holds !== "document") {
        reportActionFailure("docx-editor");
      }
      if (restored.value.holds === "text") {
        if (downloadText) {
          downloadText(restored.value.file);
        } else {
          actionFailed(
            new UnsavedCopyActionError({ message: "Word file unavailable" }),
          );
        }
        return;
      }
      await use(restored.value);
    });
    if (Result.isError(done)) {
      actionFailed(done.error);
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
    download: async () => {
      const downloadText = (file: File) => {
        downloadFile(file, file.name, "recovery");
        stellaToast.add({
          title: t("folio.unsavedCopyDownloadText"),
          type: "warning",
        });
      };
      await withFile(async (restored) => {
        if (restored.holds === "words") {
          downloadText(restored.file);
        } else {
          downloadFile(restored.file, restored.file.name, "recovery");
        }
        await Promise.resolve();
      }, downloadText);
    },
    saveAsVersion: async () =>
      await withFile(async (restored) => {
        if (finishEditing !== null && !(await finishEditing())) {
          return;
        }
        const sent = await sendVersion({
          ...target,
          expectedPropertyId: copy.propertyId,
          file: restored.file,
        });
        switch (sent.type) {
          case ENTITY_VERSION_UPLOAD_RESULT.cancelled:
            return;
          case ENTITY_VERSION_UPLOAD_RESULT.failed:
            actionFailed(sent.error);
            return;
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
        const properties = await queryClient.query(
          propertiesOptions(workspaceId),
        );
        const propertyId = properties.find(
          ({ content }) => content.type === "file",
        )?.id;
        if (propertyId === undefined) {
          actionFailed(
            new UnsavedCopyActionError({
              message: "The matter has no column for files",
            }),
          );
          return;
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

/** The editor already shows this text. Only a retry can update its document here. */
const OpenCopy = ({
  retry,
  leave,
  ...props
}: CopyNoticeProps & {
  leave: () => Promise<void>;
  retry: (() => Promise<void>) | null;
}) => {
  const t = useTranslations();
  const flight = useSingleFlight();
  const actions = useCopyActions(props);
  return (
    <div className="@container/notice shrink-0 px-3 pt-3">
      <ReviewOutOfDateNotice
        tone="muted"
        reasons={[
          {
            id: "private",
            label: (
              <>
                {t("folio.unsavedCopyPrivate")}
                {props.copy.isMainFile && props.canEdit && (
                  <> {t("folio.unsavedCopyReopen")}</>
                )}
              </>
            ),
          },
        ]}
        secondaryAction={
          <>
            <Button
              size="xs"
              variant="outline"
              loading={flight.pending}
              onClick={() =>
                detached(flight.run(actions.download), "unsaved-copy.download")
              }
            >
              {t("common.downloadCopy")}
            </Button>
            <Button
              size="xs"
              variant="outline"
              onClick={() => detached(leave(), "unsaved-copy.leave")}
            >
              {t("folio.unsavedCopyLeave")}
            </Button>
            {retry && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => detached(retry(), "unsaved-copy.retry")}
              >
                {t("common.tryAgain")}
              </Button>
            )}
          </>
        }
      />
    </div>
  );
};

const CopyNotice = (props: CopyNoticeProps) => {
  const { canEdit, copy, earlier } = props;
  const t = useTranslations();
  const format = useFormatter();
  const flight = useSingleFlight();
  const actions = useCopyActions(props);
  const run = (action: () => Promise<void>) =>
    detached(flight.run(action), "unsaved-copies-notice.action");
  const confirmDelete = async () => {
    await actions.remove();
    return "done" as const;
  };
  const [deleting, setDeleting] = useState<number | null>(null);
  const downloadVariant = canEdit ? "outline" : "default";
  const primary = copy.isMainFile
    ? actions.saveAsVersion
    : actions.saveSeparately;
  const time = format.dateTime(new Date(copy.keptAt), {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
  return (
    <div
      aria-live="polite"
      className="@container/notice shrink-0 px-3 pt-3"
      role="status"
    >
      <ReviewOutOfDateNotice
        tone="muted"
        reasons={
          earlier
            ? [
                {
                  id: "earlier",
                  label: (
                    <div className="text-foreground text-sm font-medium wrap-anywhere">
                      {t("folio.unsavedCopyEarlier", { time })}
                      {!copy.isMainFile && (
                        <span className="text-muted-foreground flex items-center gap-1 text-xs font-normal">
                          <DocumentIcon
                            className="size-4"
                            fileName={copy.fileName}
                          />
                          <BidiText>{copy.fileName}</BidiText>
                        </span>
                      )}
                    </div>
                  ),
                },
              ]
            : [
                {
                  id: "kept",
                  label: (
                    <div className="text-foreground flex items-center gap-1.5 text-sm font-medium">
                      <CircleCheckIcon
                        aria-hidden
                        className="text-success size-4 shrink-0"
                      />
                      {t("folio.unsavedCopySafe")}
                    </div>
                  ),
                },
                {
                  id: "details",
                  label: (
                    <span className="wrap-anywhere">
                      {t("folio.unsavedCopyDetails", {
                        target: copy.isMainFile ? "main" : "other",
                        file: isolatedText(copy.fileName),
                        time,
                      })}
                    </span>
                  ),
                },
              ]
        }
        secondaryAction={
          <>
            {canEdit && !earlier && (
              <Button
                className="@3xl/notice:order-last"
                loading={flight.pending}
                onClick={() => run(primary)}
                size="xs"
              >
                {copy.isMainFile
                  ? t("clauses.saveAsVersion")
                  : t("folio.unsavedCopySaveSeparately")}
              </Button>
            )}
            <Button
              disabled={flight.pending}
              disabledReason={t("common.loading")}
              onClick={() => run(actions.download)}
              size="xs"
              variant={earlier ? "ghost" : downloadVariant}
            >
              {t("common.download")}
            </Button>
            {earlier && canEdit && (
              <Button
                variant="ghost"
                loading={flight.pending}
                size="xs"
                onClick={() => run(actions.saveSeparately)}
              >
                {t("folio.unsavedCopySaveSeparately")}
              </Button>
            )}
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    disabled={flight.pending}
                    disabledReason={t("common.loading")}
                    aria-label={t("common.actions")}
                    size="icon-xs"
                    variant="ghost"
                  />
                }
              >
                <MoreHorizontalIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                {props.toggle && (
                  <MenuItem onClick={props.toggle}>
                    {props.expanded
                      ? t("common.showLess")
                      : t("folio.unsavedCopyShowEarlier")}
                  </MenuItem>
                )}
                {canEdit && copy.isMainFile && (
                  <>
                    <MenuItem
                      onClick={() =>
                        run(
                          earlier
                            ? actions.saveAsVersion
                            : actions.saveSeparately,
                        )
                      }
                    >
                      {earlier
                        ? t("clauses.saveAsVersion")
                        : t("folio.unsavedCopySaveSeparately")}
                    </MenuItem>
                    <MenuSeparator />
                  </>
                )}
                <MenuItem
                  onClick={() => setDeleting(copy.revision)}
                  variant="destructive"
                >
                  {t("folio.unsavedCopyDelete")}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </>
        }
      />
      <DestructiveConfirm
        cancelLabel={t("common.cancel")}
        confirmLabel={t("folio.unsavedCopyDelete")}
        describeFailure={(error) =>
          describeUserError(error, t("folio.unsavedCopyNotDeleted"))
        }
        description={t("folio.unsavedCopyDeleteDescription")}
        onConfirm={confirmDelete}
        open={deleting === copy.revision}
        onOpenChange={(open) => setDeleting(open ? copy.revision : null)}
        title={t("folio.unsavedCopyDeleteTitle")}
      />
    </div>
  );
};
