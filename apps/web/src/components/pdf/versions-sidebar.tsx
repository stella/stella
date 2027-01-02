import { useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { DOCUMENT_VERSION_ANNOTATION_LIMITS } from "@stll/api-contract/limits";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPanel,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { openFilePicker } from "@stll/ui/file-picker";
import { Form } from "@stll/ui/form";
import {
  CheckIcon,
  DownloadIcon,
  FileDiffIcon,
  GitCommitHorizontalIcon,
  HistoryIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Menu, MenuItem, MenuPopup, MenuSeparator } from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { downloadTabFile } from "@/components/inspector/file-download-service";
import { RecoveryDrafts } from "@/components/inspector/recovery-drafts";
import { isMenuNavigationKey } from "@/components/menu-input-keys";
import Tooltip from "@/components/tooltip";
import { UnresolvedTrackedChanges } from "@/components/versions/unresolved-tracked-changes";
import { countUnresolvedTrackedChanges } from "@/components/versions/unresolved-tracked-changes.logic";
import { versionDisplayLabel } from "@/components/versions/version-label";
import { VersionList, VersionRow } from "@/components/versions/version-list";
import type { VersionDiffSegment } from "@/components/versions/version-list";
import {
  EndingTextQuestion,
  useEndingText,
} from "@/components/workspaces/ending-text-question";
import { ConfirmDeletion } from "@/components/workspaces/row-delete-dialog";
import { useTextSubmission } from "@/hooks/use-text-submission";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { filesKeys } from "@/lib/files/queries";
import { useEntityVersionUpload } from "@/lib/files/use-entity-version-upload";
import { toSafeId } from "@/lib/safe-id";
import { isUnsavedTextRefusal } from "@/lib/workspaces/mutations/entities.logic";
import {
  type EntityVersion as Version,
  entityVersionsKeys,
} from "@/lib/workspaces/queries/entity-versions";

const ERROR_CAPTURE = {
  handleDeleteVersion: {
    fingerprintKey: "VersionsSidebar.handleDeleteVersion:failure",
    scope: {
      type: "handler",
      handlerId: "VersionsSidebar.handleDeleteVersion:failure",
    },
  },
  handleSetLabel: {
    fingerprintKey: "VersionsSidebar.handleSetLabel:failure",
    scope: {
      type: "handler",
      handlerId: "VersionsSidebar.handleSetLabel:failure",
    },
  },
  handleRestore: {
    fingerprintKey: "VersionsSidebar.handleRestore:failure",
    scope: {
      type: "handler",
      handlerId: "VersionsSidebar.handleRestore:failure",
    },
  },
} as const;

export type { EntityVersion as Version } from "@/lib/workspaces/queries/entity-versions";

type VersionsSidebarProps = {
  workspaceId: string;
  entityId: string;
  currentFieldId: string;
  versions: Version[];
  currentVersionId: string | null;
  onSwitchVersion: (fieldId: string, versionId: string) => Promise<void> | void;
  /** Whether an older page exists to load above the current top. */
  hasOlderVersions?: boolean | undefined;
  /** True while an older page is being fetched + prepended. */
  isLoadingOlder?: boolean | undefined;
  /** True after an older-page fetch failed; pauses the auto-trigger so the
   *  sentinel cannot loop the request (the manual button still retries). */
  loadOlderError?: boolean | undefined;
  /** Fetch + prepend the page immediately older than the current top. */
  onLoadOlder?: (() => void | PromiseLike<void>) | undefined;
  /** Open document comparison within the version-history facet. */
  onCompareVersions?: (() => void) | undefined;
  /** Two or more versions exist, but not two DOCX files to compare. */
  compareNeedsDocx?: boolean | undefined;
};

/** `asks-again`: nothing was deleted, somebody saved text since the question. */
type VersionDeletionOutcome = "settled" | "asks-again";

type LabelPreset = {
  key: "draft" | "counterpartyReview" | "final" | "signed";
  color: string;
};

const LABEL_PRESETS: LabelPreset[] = [
  { key: "draft", color: "bg-foreground-disabled" },
  {
    key: "counterpartyReview",
    color: "bg-foreground-strong-muted dark:bg-foreground-strong-muted",
  },
  { key: "final", color: "bg-success dark:bg-success" },
  { key: "signed", color: "bg-warning" },
];

export const VersionsSidebar = ({
  workspaceId,
  entityId,
  currentFieldId,
  versions,
  currentVersionId,
  onSwitchVersion,
  hasOlderVersions = false,
  isLoadingOlder = false,
  loadOlderError = false,
  onLoadOlder,
  onCompareVersions,
  compareNeedsDocx = false,
}: VersionsSidebarProps) => {
  const t = useTranslations();

  const queryClient = useQueryClient();
  const { isUploading, upload } = useEntityVersionUpload({
    workspaceId,
    entityId,
  });

  // The viewport is the scrollable element of the Base UI ScrollArea
  // (forwarded via `viewportRef`), which is the IntersectionObserver root.
  const viewportRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const canLoadOlder = hasOlderVersions && onLoadOlder !== undefined;
  const triggerLoadOlder = useLatestCallback(() => {
    detached(onLoadOlder?.(), "versions-sidebar.load-older");
  });

  // Drive the trigger from an end-of-list sentinel: when it scrolls into view
  // (with a buffer) and an older page exists, fetch it. The observer
  // re-arms each render so it tracks the latest `canLoadOlder` /
  // `isLoadingOlder` without firing while a fetch is in flight.
  // `loadOlderError` keeps the observer detached after a failure so it
  // cannot loop the request; the manual button is the only retry path.
  useExternalSyncEffect(() => {
    const root = viewportRef.current;
    const target = sentinelRef.current;
    if (!root || !target || !canLoadOlder || isLoadingOlder || loadOlderError) {
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry?.isIntersecting) {
          return;
        }
        triggerLoadOlder();
      },
      { root, rootMargin: "0px 0px 240px 0px" },
    );

    observer.observe(target);
    return () => observer.disconnect();
    // Re-arm on paging state AND when the bound load callback changes:
    // its identity changes on entity switch, so this stops the observer
    // from fetching the previous entity's older page into the current
    // list.
  }, [canLoadOlder, isLoadingOlder, loadOlderError, triggerLoadOlder]);

  const invalidateVersions = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: entityVersionsKeys.all({ workspaceId, entityId }),
      }),
      // Restore and delete rewrite the entity's current file bytes;
      // without this, open viewers keep the previous version's cached
      // buffer for the rest of the client-wide staleTime window.
      queryClient.invalidateQueries({ queryKey: filesKeys.all() }),
    ]);
  };

  const handleDeleteVersion = async (
    versionId: string,
    confirmedUnsavedText: string | undefined,
  ): Promise<VersionDeletionOutcome> => {
    const deletedVersion = versions.find((v) => v.id === versionId);
    const remaining = versions.filter((v) => v.id !== versionId);
    const switchTarget =
      remaining.find((v) => v.id === currentVersionId) ?? remaining.at(0);

    const requested = await Result.tryPromise(async () =>
      unwrapApiResponse(
        await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .delete(
            confirmedUnsavedText === undefined ? {} : { confirmedUnsavedText },
          ),
      ),
    );
    if (Result.isError(requested)) {
      if (isUnsavedTextRefusal(requested.error.cause)) {
        return "asks-again";
      }
      getAnalytics().captureError(
        requested.error,
        ERROR_CAPTURE.handleDeleteVersion,
      );
      notifyUserError(requested.error, t("errors.actionFailed"));
      await invalidateVersions();
      return "settled";
    }

    await invalidateVersions();

    if (
      deletedVersion?.file?.fieldId === currentFieldId &&
      switchTarget?.file
    ) {
      await onSwitchVersion(switchTarget.file.fieldId, switchTarget.id);
    }
    return "settled";
  };

  /** Whether the label was saved; a refusal has already been reported. */
  const handleSetLabel = async (
    versionId: string,
    label: string | null,
  ): Promise<boolean> => {
    const requested = await Result.tryPromise(async () =>
      unwrapApiResponse(
        await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .label.patch({
            label,
          }),
      ),
    );
    if (Result.isError(requested)) {
      getAnalytics().captureError(
        requested.error,
        ERROR_CAPTURE.handleSetLabel,
      );
      notifyUserError(requested.error, t("errors.actionFailed"));
    }

    await invalidateVersions();
    return Result.isOk(requested);
  };

  const handleRestore = async (versionId: string) => {
    const requested = await Result.tryPromise(async () =>
      unwrapApiResponse(
        await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .restore.post({}),
      ),
    );
    if (Result.isError(requested)) {
      getAnalytics().captureError(requested.error, ERROR_CAPTURE.handleRestore);
      notifyUserError(requested.error, t("errors.actionFailed"));
    }

    await invalidateVersions();
  };

  const handleDownload = async (fieldId: string, fileName: string) => {
    await downloadTabFile({
      content: "version",
      workspaceId,
      fieldId,
      fileName,
      variant: "original",
      onError: (message, error) => {
        notifyUserError(error, message);
      },
    });
  };

  // Diff + AI summary loaders for the shared VersionRow. Only DOCX
  // versions can be diffed; non-DOCX rows get neither control.
  const buildLoadDiff =
    (versionId: string) => async (): Promise<VersionDiffSegment[]> => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .entity({ entityId: toSafeId<"entity">(entityId) })
        .versions({ versionId: toSafeId<"entityVersion">(versionId) })
        .diff.get();
      return unwrapApiResponse(response).segments;
    };

  const buildSummarize =
    (versionId: string) => async (): Promise<string | null> => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .entity({ entityId: toSafeId<"entity">(entityId) })
        .versions({ versionId: toSafeId<"entityVersion">(versionId) })
        .summarize.post({});
      return unwrapApiResponse(response).summary;
    };

  // Newest first, so the current version opens at the top and older pages
  // extend the list downward. The upload sits in the same bottom-row slot as
  // "Extract entity type" on the metadata facet so the two facets share the
  // same footer pattern.
  const orderedVersions = [...versions].toSorted(
    (a, b) => b.versionNumber - a.versionNumber,
  );

  return (
    <div className="flex h-full flex-col">
      {/* Version list */}
      <ScrollArea className="flex-1" viewportRef={viewportRef}>
        <RecoveryDrafts entityId={entityId} workspaceId={workspaceId} />
        <VersionList>
          {orderedVersions.map((version, idx) => {
            const isDocx = version.file?.mimeType === DOCX_MIME_TYPE;
            return (
              <VersionItem
                key={version.id}
                canDelete={versions.length > 1}
                currentFieldId={currentFieldId}
                currentVersionId={currentVersionId}
                loadDiff={isDocx ? buildLoadDiff(version.id) : null}
                showPhaseDivider={
                  idx > 0 &&
                  version.label !== orderedVersions[idx - 1]?.label &&
                  (version.label !== null ||
                    (orderedVersions[idx - 1]?.label ?? null) !== null)
                }
                summarize={isDocx ? buildSummarize(version.id) : null}
                version={version}
                workspaceId={workspaceId}
                onDelete={handleDeleteVersion}
                onDownload={(fid) => {
                  const file = version.file;
                  if (!file) {
                    return;
                  }
                  detached(
                    handleDownload(fid, file.uploadedFileName ?? file.fileName),
                    "versions-sidebar.download",
                  );
                }}
                onRestore={(vid) => {
                  detached(handleRestore(vid), "versions-sidebar.restore");
                }}
                onSetLabel={handleSetLabel}
                onSwitchVersion={onSwitchVersion}
              />
            );
          })}
          {canLoadOlder && (
            <LoadOlderVersions
              isLoadingOlder={isLoadingOlder}
              loadOlderError={loadOlderError}
              onLoadOlder={triggerLoadOlder}
              ref={sentinelRef}
            />
          )}
        </VersionList>
      </ScrollArea>

      {/* Footer row — version operations stay in the history facet.
       *  Each action uses the same quiet toolbar pattern: ghost button,
       *  leading icon, label.
       *  `flex-1` is mandatory; without it the Button base's
       *  `inline-flex shrink-0` keeps the click target at content
       *  width, so hovering the empty right portion of the row
       *  doesn't register. */}
      <div className={cn("flex shrink-0 border-t", TOOLBAR_ROW_HEIGHT)}>
        {(onCompareVersions !== undefined || compareNeedsDocx) && (
          <Button
            className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-full min-w-0 flex-1 justify-start gap-2 rounded-none border-0 border-e px-3 font-normal before:rounded-none"
            disabled={onCompareVersions === undefined}
            disabledReason={t("fileDetail.compareDocxOnly")}
            onClick={onCompareVersions}
            type="button"
            variant="ghost"
          >
            <FileDiffIcon className="size-4 shrink-0" />
            <TruncatedText>
              {t(
                onCompareVersions === undefined
                  ? "fileDetail.compareDocxOnly"
                  : "fileDetail.compare",
              )}
            </TruncatedText>
          </Button>
        )}
        <Button
          className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-full min-w-0 flex-1 justify-start gap-2 rounded-none border-0 px-3 font-normal before:rounded-none"
          disabled={isUploading}
          disabledReason={t("workspaces.files.uploading")}
          onClick={() => {
            openFilePicker({
              accept: ".docx,.pdf,.doc",
              onPick: ([file]) => {
                detached(upload(file), "versions-sidebar.upload-version");
              },
            });
          }}
          type="button"
          variant="ghost"
        >
          <GitCommitHorizontalIcon className="size-4" />
          <TruncatedText>{t("fileDetail.uploadNewVersion")}</TruncatedText>
        </Button>
      </div>
    </div>
  );
};

// -- Load-older paging affordance --

type LoadOlderVersionsProps = {
  isLoadingOlder: boolean;
  loadOlderError: boolean;
  onLoadOlder: () => void;
  ref: React.Ref<HTMLDivElement>;
};

/**
 * End-of-list paging affordance. The `div` is the IntersectionObserver
 * target that auto-loads when scrolled near; the button is the manual,
 * keyboard-accessible fallback. While a page is in flight it shows a
 * spinner instead so the observer (re-armed only when idle) cannot
 * stack requests; after a failure it surfaces the error and the button
 * stays the only retry path.
 */
const LoadOlderVersions = ({
  isLoadingOlder,
  loadOlderError,
  onLoadOlder,
  ref,
}: LoadOlderVersionsProps) => {
  const t = useTranslations();

  if (isLoadingOlder) {
    return (
      <div className="flex justify-center py-1" ref={ref}>
        <span
          aria-busy="true"
          className="text-muted-foreground flex items-center gap-2 text-xs"
          role="status"
        >
          <Loader className="size-3.5" size="sm" variant="decorative" />
          {t("common.loading")}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-1 py-1" ref={ref}>
      {loadOlderError && (
        <span className="text-destructive text-xs">
          {t("common.somethingWentWrong")}
        </span>
      )}
      <Button onClick={onLoadOlder} size="sm" variant="ghost">
        {t("common.loadMore")}
      </Button>
    </div>
  );
};

// -- Version item with context menu --

type VersionItemProps = {
  version: Version;
  currentFieldId: string;
  currentVersionId: string | null;
  showPhaseDivider: boolean;
  canDelete: boolean;
  loadDiff: (() => Promise<VersionDiffSegment[]>) | null;
  summarize: (() => Promise<string | null>) | null;
  onSwitchVersion: (fieldId: string, versionId: string) => Promise<void> | void;
  onDelete: (
    versionId: string,
    confirmedUnsavedText: string | undefined,
  ) => Promise<VersionDeletionOutcome>;
  workspaceId: string;
  onSetLabel: (versionId: string, label: string | null) => Promise<boolean>;
  onRestore: (versionId: string) => void;
  onDownload: (fieldId: string) => void;
};

const VersionItem = ({
  version,
  showPhaseDivider,
  currentFieldId,
  currentVersionId,
  canDelete,
  loadDiff,
  summarize,
  onSwitchVersion,
  onDelete,
  onSetLabel,
  onRestore,
  onDownload,
  workspaceId,
}: VersionItemProps) => {
  const t = useTranslations();
  const isSelected = version.file?.fieldId === currentFieldId;
  const isCurrent = version.id === currentVersionId;
  const uploadedFileName = version.file?.uploadedFileName ?? null;
  const [deletion, setDeletion] = useState<VersionDeletion>({
    status: "closed",
  });
  const deleteVersion = async (confirmedUnsavedText: string | undefined) => {
    const outcome = await onDelete(version.id, confirmedUnsavedText);
    if (outcome === "asks-again") {
      setDeletion((asked) => ({
        status: "open",
        question: asked.status === "closed" ? 2 : asked.question + 1,
      }));
    }
  };
  const [contextAnchor, setContextAnchor] = useState<{
    getBoundingClientRect: () => DOMRect;
  } | null>(null);
  const isContextOpen = contextAnchor !== null;

  // Build translated label → color map for this render
  const labelColorMap = new Map(
    LABEL_PRESETS.map((p) => [t(`fileDetail.labelPresets.${p.key}`), p.color]),
  );
  const labelDotColor =
    version.label !== null
      ? (labelColorMap.get(version.label) ?? DEFAULT_LABEL_COLOR)
      : DEFAULT_LABEL_COLOR;

  const stats =
    version.diffWordsAdded !== null &&
    version.diffWordsRemoved !== null &&
    (version.diffWordsAdded > 0 || version.diffWordsRemoved > 0)
      ? { added: version.diffWordsAdded, removed: version.diffWordsRemoved }
      : null;

  const saveLabel = async (label: string) =>
    await onSetLabel(version.id, label);

  return (
    <div key={version.id}>
      {showPhaseDivider && <div className="border-border my-1 border-t" />}
      <VersionRow
        author={version.author}
        diffLabel={
          version.versionNumber === 1 ? t("fileDetail.showText") : undefined
        }
        createdAt={version.createdAt}
        isCurrent={isCurrent}
        isSelected={isSelected}
        isViewing={isSelected && !isCurrent}
        loadDiff={loadDiff}
        meta={
          (version.stamp !== null ||
            version.label !== null ||
            uploadedFileName !== null ||
            countUnresolvedTrackedChanges(version.unresolvedTrackedChanges) >
              0) && (
            <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5">
              {version.stamp !== null && (
                <Tooltip
                  content={t("common.documentReference")}
                  render={
                    <span className="text-muted-foreground text-3xs min-w-0 font-mono" />
                  }
                >
                  <TruncatedText render={<BidiText direction="ltr" />}>
                    {version.stamp}
                  </TruncatedText>
                </Tooltip>
              )}
              {version.label !== null && (
                <span className="text-accent-foreground text-3xs inline-flex w-fit min-w-0 items-center gap-1.5 font-medium">
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      labelDotColor,
                    )}
                  />
                  <TruncatedText>
                    {versionDisplayLabel(version, t)}
                  </TruncatedText>
                </span>
              )}
              {uploadedFileName !== null && (
                <span className="text-muted-foreground text-3xs w-full wrap-anywhere">
                  {t("fileDetail.uploadedAs", { name: uploadedFileName })}
                </span>
              )}
              <UnresolvedTrackedChanges
                className="text-warning-foreground w-full text-xs text-pretty"
                counts={version.unresolvedTrackedChanges}
              />
            </div>
          )
        }
        stats={stats}
        summarize={summarize}
        title={`v${version.versionNumber}`}
        onActivate={() => {
          if (version.file) {
            detached(
              onSwitchVersion(version.file.fieldId, version.id),
              "versions-sidebar.switch-version",
            );
          }
        }}
        onOpenContextMenu={({ anchor }) => setContextAnchor(anchor)}
      />

      <Menu
        open={isContextOpen}
        onOpenChange={(o) => {
          if (!o) {
            setContextAnchor(null);
          }
        }}
      >
        <MenuPopup anchor={contextAnchor ?? undefined}>
          {/* Label presets with color dots */}
          {LABEL_PRESETS.map((preset) => {
            const label = t(`fileDetail.labelPresets.${preset.key}`);
            const isActive = version.label === label;
            return (
              <MenuItem
                key={preset.key}
                onClick={() => {
                  detached(
                    onSetLabel(version.id, isActive ? null : label),
                    "versions-sidebar.set-label",
                  );
                }}
              >
                <span
                  className={cn("size-2.5 shrink-0 rounded-full", preset.color)}
                />
                {label}
                {isActive && <CheckIcon className="ms-auto size-3" />}
              </MenuItem>
            );
          })}

          <div className="px-2 py-1.5">
            <VersionLabelForm
              onSaved={() => setContextAnchor(null)}
              onSubmit={saveLabel}
            />
          </div>

          <MenuSeparator />

          {/* Download */}
          {version.file !== null && (
            <MenuItem
              onClick={() => {
                // SAFETY: guarded by version.file !== null above
                onDownload(version.file?.fieldId ?? "");
              }}
            >
              <DownloadIcon />
              {t("common.download")}
            </MenuItem>
          )}

          {/* Restore */}
          {!isCurrent && (
            <MenuItem onClick={() => onRestore(version.id)}>
              <HistoryIcon />
              {t("fileDetail.makeCurrent")}
            </MenuItem>
          )}

          {/* Delete */}
          {canDelete && (
            <>
              <MenuSeparator />
              <MenuItem
                onClick={() => setDeletion({ status: "open", question: 1 })}
                variant="destructive"
              >
                <Trash2Icon />
                {t("fileDetail.deleteVersion")}
              </MenuItem>
            </>
          )}
        </MenuPopup>
      </Menu>
      {/* Outside the menu so the menu can close under the confirmation. */}
      {deletion.status !== "closed" && (
        <VersionDeleteDialog
          onClose={() =>
            setDeletion({ status: "closing", question: deletion.question })
          }
          onClosed={() =>
            setDeletion((asked) =>
              asked.status === "closing" ? { status: "closed" } : asked,
            )
          }
          onConfirm={(confirmedUnsavedText) =>
            detached(
              deleteVersion(confirmedUnsavedText),
              "versions-sidebar.delete",
            )
          }
          open={deletion.status === "open"}
          question={deletion.question}
          versionId={version.id}
          versionNumber={version.versionNumber}
          workspaceId={workspaceId}
        />
      )}
    </div>
  );
};

type VersionDeletion =
  | { status: "closed" }
  /** `question` counts how often it was asked; a refusal asks once more. */
  | { status: "open" | "closing"; question: number };

type VersionDeleteDialogProps = {
  onClose: () => void;
  /** After the closing motion. */
  onClosed: () => void;
  onConfirm: (confirmedUnsavedText: string | undefined) => void;
  open: boolean;
  question: number;
  versionId: string;
  versionNumber: number;
  workspaceId: string;
};

const VersionDeleteDialog = ({
  onClose,
  onClosed,
  onConfirm,
  open: isOpen,
  question,
  versionId,
  versionNumber,
  workspaceId,
}: VersionDeleteDialogProps) => {
  const t = useTranslations();
  const endingText = useEndingText({
    workspaceId,
    target: { type: "version", versionId },
    question,
  });
  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          onClosed();
        }
      }}
      open={isOpen}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("fileDetail.deleteVersion")}</AlertDialogTitle>
          <AlertDialogDescription>
            {question > 1 && (
              <>
                {t("workspaces.endingText.nothingDeletedYet")}
                <br />
              </>
            )}
            {t("fileDetail.confirmDeleteVersion", {
              version: `v${versionNumber}`,
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {endingText.type !== "empty" && (
          <AlertDialogPanel>
            <EndingTextQuestion view={endingText} />
          </AlertDialogPanel>
        )}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("common.cancel")}
          </AlertDialogClose>
          <ConfirmDeletion endingText={endingText} onConfirm={onConfirm} />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

const DEFAULT_LABEL_COLOR = "bg-foreground-disabled";

type VersionLabelFormProps = {
  /** Resolves to whether the label was saved. */
  onSubmit: (label: string) => Promise<boolean>;
  onSaved: () => void;
};

/** A custom label. The typed text stays until it is saved. It is free text in
 * any language; `Input` resolves its direction from the typed content. */
const VersionLabelForm = ({ onSubmit, onSaved }: VersionLabelFormProps) => {
  const t = useTranslations();
  const draft = useTextSubmission({ onSubmit, onAcknowledged: onSaved });

  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        if (draft.text.trim() !== "") {
          draft.save();
        }
      }}
    >
      <Input
        aria-label={t("fileDetail.label")}
        autoComplete="off"
        maxLength={DOCUMENT_VERSION_ANNOTATION_LIMITS.labelMaxLength}
        name="customLabel"
        onChange={(event) => draft.edit(event.target.value)}
        onKeyDown={(event) => {
          if (!isMenuNavigationKey(event.key, "field")) {
            event.stopPropagation();
          }
        }}
        placeholder={t("fileDetail.label")}
        size="sm"
        value={draft.text}
      />
    </Form>
  );
};
